import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { afterAll, describe, expect, it } from 'vitest';
import { buildPlist, plistProgramArgs, LABEL } from '../src/core/LaunchAgent';
import { Launcher } from '../src/core/Launcher';
import { SecretsStore } from '../src/core/SecretsStore';
import { ControlServer } from '../src/core/ControlServer';
import { RemoteBackend } from '../src/main/backend';
import { portListeners, isAlive } from '../src/core/PortUtils';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dl-p4-')));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const noSecrets = new SecretsStore({ get: async () => null, set: async () => {}, remove: async () => {} });

const appDir = path.join(tmp, 'app');
fs.mkdirSync(appDir);
fs.writeFileSync(path.join(appDir, 'server.js'), `require('http').createServer((q,r)=>r.end('up '+q.url)).listen(+process.env.PORT,'127.0.0.1')`);

async function freePort(): Promise<number> {
  return new Promise((r) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => r(p));
    });
  });
}

function get(port: number, host: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) =>
    http
      .get({ host: '127.0.0.1', port, path: '/hello', headers: { host } }, (res) => {
        let body = '';
        res.on('data', (d) => (body += d));
        res.on('end', () => resolve({ status: res.statusCode!, body }));
      })
      .on('error', reject),
  );
}

async function makeData(apps: object[], proxyPort: number): Promise<string> {
  const data = fs.mkdtempSync(path.join(tmp, 'data-'));
  fs.writeFileSync(path.join(data, 'apps.json'), JSON.stringify({ apps, groups: [] }));
  fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify({ proxy: { enabled: true, port: proxyPort, port80: false } }));
  return data;
}

describe('LaunchAgent plist', () => {
  it('builds a plist with escaped paths and reads the program args back', () => {
    const plist = buildPlist({
      executable: '/Apps/Dev & Launcher.app/Contents/MacOS/Electron',
      script: '/x/supervisor/index.js',
      dataDir: '/Users/me/Library/Application Support/Dev Launcher',
      logFile: '/tmp/s.log',
      pathEnv: '/opt/homebrew/bin:/usr/bin',
      home: '/Users/me',
    });
    expect(plist).toContain(`<string>${LABEL}</string>`);
    expect(plist).toContain('Dev &amp; Launcher.app');
    expect(plist).toContain('<key>ELECTRON_RUN_AS_NODE</key>');
    expect(plist).toMatch(/<key>SuccessfulExit<\/key>\s*<false\/>/);
    expect(plistProgramArgs(plist)).toEqual([
      '/Apps/Dev & Launcher.app/Contents/MacOS/Electron',
      '/x/supervisor/index.js',
      '--data-dir',
      '/Users/me/Library/Application Support/Dev Launcher',
    ]);
    // Valid property list according to macOS itself.
    const f = path.join(tmp, 'p.plist');
    fs.writeFileSync(f, plist);
    expect(() => execFileSync('/usr/bin/plutil', ['-lint', f])).not.toThrow();
  });
});

describe('lazy start and idle shutdown', () => {
  it('starts on the first proxied request, shows Starting…, then serves; idle-stops later', async () => {
    const proxyPort = await freePort();
    const appPort = await freePort();
    const data = await makeData(
      [
        { id: 'lazy', name: 'Lazy', cwd: appDir, command: 'node server.js', port: appPort, lazyStart: true, idleShutdownMinutes: 5 },
        { id: 'manual', name: 'Manual', cwd: appDir, command: 'node server.js', port: appPort + 1, idleShutdownMinutes: 5 },
      ],
      proxyPort,
    );
    const L = new Launcher({ dataDir: data, secrets: noSecrets });
    await L.init();
    expect(L.proxyStatus().running).toBe(true);

    const first = await get(proxyPort, `lazy.localhost:${proxyPort}`);
    expect(first.status).toBe(503);
    expect(first.body).toContain('Starting Lazy');
    let ok = first;
    for (let i = 0; i < 40 && ok.status !== 200; i++) {
      await sleep(250);
      ok = await get(proxyPort, `lazy.localhost:${proxyPort}`);
    }
    expect(ok).toEqual({ status: 200, body: 'up /hello' });
    expect(L.snapshot().find((a) => a.id === 'lazy')?.idleStopIn).toBeGreaterThan(290);

    // Without the toggle, a request does not start the app.
    expect((await get(proxyPort, `manual.localhost:${proxyPort}`)).body).toContain('Manual is not running');
    await L.handle({ type: 'start', id: 'manual' });
    while (L.manager('manual').status !== 'running') await sleep(100);

    // Time passes with no requests: only the lazy app is stopped.
    L.setLastActivity('lazy', Date.now() - 6 * 60_000);
    L.setLastActivity('manual', Date.now() - 6 * 60_000);
    await L.checkIdle();
    expect(L.manager('lazy').status).toBe('stopped');
    expect(L.manager('manual').status).toBe('running');
    expect(L.logs.get('lazy').some((l) => /idle shutdown/.test(l.text))).toBe(true);

    await L.handle({ type: 'stop', id: 'manual' });
    L.dispose();
  }, 30000);
});

describe('socket events', () => {
  it('pushes events to subscribers and reports disconnects', async () => {
    const sock = path.join(tmp, 'ev.sock');
    const gone: number[] = [];
    const srv = new ControlServer(sock, {
      dispatch: async (cmd, ctx) => ({ ok: true, data: { t: cmd.type, conn: ctx.connId } }),
      onLog: () => () => {},
      onDisconnect: (ctx) => gone.push(ctx.connId),
    });
    await srv.start();
    const remote = new RemoteBackend(sock);
    const states: unknown[] = [];
    remote.on('state', (apps) => states.push(apps));
    await remote.start();
    const r = await remote.handle({ type: 'list' });
    expect(r).toMatchObject({ ok: true, data: { t: 'list' } });
    await sleep(50);
    srv.broadcast({ event: 'state', apps: [{ id: 'x' } as never], groups: [] });
    await sleep(50);
    expect(states).toEqual([[{ id: 'x' }]]);

    // Supervisor restarts: the client reconnects by itself.
    const conn: boolean[] = [];
    remote.on('connection', (up: boolean) => conn.push(up));
    srv.stop();
    await sleep(200);
    expect((await remote.handle({ type: 'list' })).ok).toBe(false);
    await srv.start();
    for (let i = 0; i < 30 && !remote.connected; i++) await sleep(100);
    expect(conn).toEqual([false, true]);
    expect((await remote.handle({ type: 'ping' })).ok).toBe(true);
    expect(gone.length).toBeGreaterThanOrEqual(1);
    await remote.close();
    srv.stop();
  }, 15000);
});

describe('supervisor process', () => {
  const script = path.resolve('out/supervisor/index.js');
  it.runIf(fs.existsSync(script))('runs the bundled core, answers ping, and stops its apps on SIGTERM', async () => {
    const appPort = await freePort();
    const data = await makeData([{ id: 'svc', name: 'Svc', cwd: appDir, command: 'node server.js', port: appPort }], await freePort());
    const sup = spawn(process.execPath, [script, '--data-dir', data], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    sup.stdout.on('data', (d) => (out += d));
    sup.stderr.on('data', (d) => (out += d));
    const sock = path.join(data, 'dl.sock');
    for (let i = 0; i < 50 && !fs.existsSync(sock); i++) await sleep(100);
    const remote = new RemoteBackend(sock);
    await remote.start();
    const ping = await remote.handle({ type: 'ping' });
    expect(ping).toMatchObject({ ok: true, data: { mode: 'supervisor', pid: sup.pid } });
    await remote.handle({ type: 'start', id: 'svc' });
    for (let i = 0; i < 50 && (await portListeners(appPort)).length === 0; i++) await sleep(100);
    const appPid = (await portListeners(appPort))[0]?.pid;
    expect(appPid).toBeTruthy();
    // The UI disconnecting must not affect the app.
    await remote.close();
    await sleep(300);
    expect(isAlive(appPid)).toBe(true);
    // launchd sends SIGTERM on bootout/logout: apps it started are stopped, clean exit 0.
    const code = await new Promise<number | null>((r) => {
      sup.on('exit', (c) => r(c));
      sup.kill('SIGTERM');
    });
    expect(code).toBe(0);
    expect(isAlive(appPid)).toBe(false);
    expect(fs.existsSync(sock)).toBe(false);
    expect(out).toContain('[supervisor] started');
  }, 30000);
});
