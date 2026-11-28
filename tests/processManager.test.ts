// Integration tests: spawn real (tiny) servers through zsh -lc.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { ProcessManager } from '../src/core/ProcessManager';
import { LogStore } from '../src/core/LogStore';
import { normalizeApp } from '../src/core/RegistryStore';
import { findFreePort, groupAlive, portListeners } from '../src/core/PortUtils';
import type { AppStatus } from '../src/core/types';

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dl-test-')));
// Parent spawns a child server (like npm -> node), so killing only the leader would orphan the listener.
fs.writeFileSync(
  path.join(dir, 'server.js'),
  `const { spawn } = require('child_process');
   if (process.argv[2] === 'child') {
     require('http').createServer((q, r) => r.end('ok')).listen(+process.env.PORT, '127.0.0.1', () => console.log('listening ' + process.env.PORT));
   } else {
     spawn(process.execPath, [__filename, 'child'], { stdio: 'inherit' });
     setInterval(() => {}, 1000);
   }`,
);

const managers: ProcessManager[] = [];
afterEach(async () => {
  await Promise.all(managers.map((m) => m.stop()));
  managers.length = 0;
});

function make(overrides: Record<string, unknown> = {}) {
  const logs = new LogStore();
  const m = new ProcessManager(
    normalizeApp({ id: 't', name: 'T', cwd: dir, command: `node server.js`, healthTimeoutSec: 10, ...overrides } as never),
    { logs, reservedPorts: () => new Set() },
  );
  managers.push(m);
  return { m, logs };
}

function waitFor(m: ProcessManager, status: AppStatus, ms = 15000): Promise<void> {
  return new Promise((resolve, reject) => {
    if (m.status === status) return resolve();
    const t = setTimeout(() => reject(new Error(`timeout waiting for ${status}, at ${m.status}: ${m.snapshot().message}`)), ms);
    m.on('change', (s) => {
      if (s.status === status) {
        clearTimeout(t);
        resolve();
      }
    });
  });
}

describe('ProcessManager', () => {
  it('starts, becomes healthy, and stops the whole process group', async () => {
    const port = await findFreePort(43100);
    const { m } = make({ port });
    await m.start();
    expect(m.status).toBe('starting');
    await waitFor(m, 'running');
    const pgid = m.pid!;
    expect((await portListeners(port)).length).toBe(1);
    await m.stop();
    expect(m.status).toBe('stopped');
    expect(groupAlive(pgid)).toBe(false);
    expect((await portListeners(port)).length).toBe(0);
  }, 30000);

  it('ignores rapid double start', async () => {
    const port = await findFreePort(43200);
    const { m } = make({ port });
    await Promise.all([m.start(), m.start(), m.start()]);
    await waitFor(m, 'running');
    expect((await portListeners(port)).length).toBe(1);
  }, 30000);

  it('reports a missing folder', async () => {
    const { m } = make({ cwd: '/nope/does/not/exist' });
    await m.start();
    expect(m.status).toBe('error');
    expect(m.snapshot().message).toMatch(/Folder not found/);
  });

  it('reports command not found', async () => {
    const port = await findFreePort(43300);
    const { m } = make({ port, command: 'definitely-not-a-command-xyz' });
    await m.start();
    await waitFor(m, 'error');
    expect(m.snapshot().message).toMatch(/Command not found/);
  }, 20000);

  it('fixed policy: port held by a foreign process -> port-in-use with holder info', async () => {
    const srv = net.createServer();
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const port = (srv.address() as net.AddressInfo).port;
    const { m } = make({ port, portPolicy: 'fixed' });
    await m.start();
    expect(m.status).toBe('port-in-use');
    expect(m.snapshot().holders[0].pid).toBe(process.pid);
    srv.close();
  });

  it('fallback policy: starts on the next free port and says so', async () => {
    const srv = net.createServer();
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const port = (srv.address() as net.AddressInfo).port;
    const { m } = make({ port });
    await m.start();
    await waitFor(m, 'running');
    const snap = m.snapshot();
    expect(snap.activePort).not.toBe(port);
    expect(snap.notice).toMatch(/started on/);
    srv.close();
  }, 30000);

  it('adopts an instance already running from the same folder and can stop it', async () => {
    const port = await findFreePort(43400);
    const first = make({ port }).m;
    await first.start();
    await waitFor(first, 'running');
    // A second manager (e.g. after a launcher restart) should adopt, not start a second copy.
    const second = make({ port }).m;
    await second.start();
    expect(second.status).toBe('running');
    expect(second.snapshot().adopted).toBe(true);
    await second.stop();
    expect((await portListeners(port)).length).toBe(0);
  }, 30000);

  it('a crash is an error, a requested stop is not', async () => {
    const port = await findFreePort(43500);
    const { m } = make({ port });
    let crashes = 0;
    m.on('crash', () => crashes++);
    await m.start();
    await waitFor(m, 'running');
    process.kill(-m.pid!, 'SIGKILL');
    await waitFor(m, 'error');
    expect(crashes).toBe(1);
    await m.start();
    await waitFor(m, 'running');
    await m.stop();
    expect(crashes).toBe(1);
  }, 30000);
});
