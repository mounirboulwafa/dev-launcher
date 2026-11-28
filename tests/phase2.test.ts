import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { afterAll, describe, expect, it } from 'vitest';
import { backoffDelay, RestartTracker, STABLE_AFTER_MS } from '../src/core/RestartPolicy';
import { applyConfigEdit, isWorkingVariant, checkDrift, compareEntry, configSnippets, lineDiff, planConfigEdit, type ConfigSource } from '../src/core/McpTools';
import { normalizeApp } from '../src/core/RegistryStore';
import { SecretsStore, quoteForSecurity, keychainBackend, type SecretBackend } from '../src/core/SecretsStore';
import { parsePs, treeUsage } from '../src/core/ResourceSampler';
import { detectProject, runCommand } from '../src/core/ProjectDetector';
import { ControlServer } from '../src/core/ControlServer';
import { Launcher } from '../src/core/Launcher';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dl-p2-')));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('backoff / restart tracking', () => {
  it('walks the backoff list and caps at the last value', () => {
    const b = [1000, 2000, 5000, 15000];
    expect([0, 1, 2, 3, 4, 9].map((i) => backoffDelay(i, b))).toEqual([1000, 2000, 5000, 15000, 15000, 15000]);
  });
  it('restarts up to maxRetries, then gives up', () => {
    const t = new RestartTracker();
    const policy = { enabled: true, maxRetries: 2, backoff: [1000, 2000] };
    t.noteStarted(0);
    expect(t.onCrash(policy, 10)).toEqual({ action: 'restart', delay: 1000, attempt: 1 });
    expect(t.onCrash(policy, 20)).toEqual({ action: 'restart', delay: 2000, attempt: 2 });
    expect(t.onCrash(policy, 30)).toEqual({ action: 'give-up', attempts: 2 });
  });
  it('resets the count after a stable run, and on manual action', () => {
    const t = new RestartTracker();
    const policy = { enabled: true, maxRetries: 1, backoff: [1000] };
    t.noteStarted(0);
    t.onCrash(policy, 1);
    t.noteStarted(2);
    expect(t.onCrash(policy, 2 + STABLE_AFTER_MS + 1).action).toBe('restart');
    t.reset();
    expect(t.count).toBe(0);
  });
  it('does nothing when disabled', () => {
    expect(new RestartTracker().onCrash({ enabled: false, maxRetries: 3, backoff: [1] }).action).toBe('none');
  });
});

describe('MCP drift', () => {
  const app = normalizeApp({
    id: 'studio',
    name: 'Studio',
    cwd: '/proj/studio',
    port: 3002,
    mcp: { name: 'studio', transport: 'stdio', command: '/proj/studio/node_modules/.bin/tsx', args: ['/proj/studio/mcp.ts'] },
  } as never);
  const httpApp = normalizeApp({ id: 'h', name: 'H', cwd: '/proj/h', port: 4100, mcp: { name: 'h', transport: 'http', url: 'http://127.0.0.1:{port}/mcp' } } as never);

  it('compares entries', () => {
    expect(compareEntry({ command: 'a', args: ['b'] }, { command: 'a', args: ['b'], type: 'stdio' })).toEqual([]);
    expect(compareEntry({ command: 'a', args: ['b'] }, { command: 'a', args: ['c'] })[0]).toMatch(/args/);
    expect(compareEntry({ url: 'http://127.0.0.1:4100/mcp' }, { url: 'http://127.0.0.1:4000/mcp' })[0]).toMatch(/URL is .*4000/);
    // mcp-remote bridge: URL found in args
    expect(compareEntry({ url: 'http://x:1/mcp' }, { command: 'npx', args: ['-y', 'mcp-remote', 'http://x:1/mcp'] })).toEqual([]);
  });

  function sources(files: Record<string, unknown | undefined>): ConfigSource[] {
    return Object.entries(files).map(([client, content]) => {
      const file = path.join(tmp, `${client}-${Math.random()}.json`);
      if (content !== undefined) fs.writeFileSync(file, JSON.stringify(content));
      return { client: client as ConfigSource['client'], label: client, file, keyPath: ['mcpServers'] };
    });
  }

  it('detects match, drift (port changed), missing, no-file, and renamed entries', () => {
    const src = sources({
      'claude-desktop': { mcpServers: { h: { command: 'npx', args: ['-y', 'mcp-remote', 'http://127.0.0.1:4100/mcp'] } } },
      'claude-code-user': { mcpServers: { other: { type: 'http', url: 'http://127.0.0.1:4099/mcp' } }, projects: {} },
      'claude-code-project': undefined,
    });
    const r = checkDrift(httpApp, 4100, src);
    expect(r.map((x) => x.state)).toEqual(['match', 'drift', 'no-file']);
    expect(r[1].foundAs).toBe('other');
    expect(r[1].problems.join(' ')).toMatch(/registered as "other"/);
    expect(checkDrift(httpApp, 4200, src)[0].state).toBe('drift'); // app moved to another port
    expect(checkDrift(app, 3002, sources({ 'claude-desktop': { mcpServers: {} } }))[0].state).toBe('missing');
  });

  it('plans an edit with a diff, backs up, writes, and refuses stale writes', () => {
    const src = sources({ 'claude-code-user': { mcpServers: { h: { type: 'http', url: 'http://127.0.0.1:4000/mcp' } }, keep: { me: 1 } } });
    const plan = planConfigEdit(httpApp, 4100, 'claude-code-user', src);
    expect(plan.diff).toContain('- ');
    expect(plan.diff).toContain('+     "url": "http://127.0.0.1:4100/mcp"');
    applyConfigEdit(plan);
    const written = JSON.parse(fs.readFileSync(plan.file, 'utf8'));
    expect(written.keep).toEqual({ me: 1 }); // untouched keys preserved
    expect(written.mcpServers.h.url).toBe('http://127.0.0.1:4100/mcp');
    expect(fs.existsSync(plan.backupFile)).toBe(true);
    expect(checkDrift(httpApp, 4100, src)[0].state).toBe('match');

    const plan2 = planConfigEdit(httpApp, 4200, 'claude-code-user', src);
    fs.writeFileSync(plan2.file, fs.readFileSync(plan2.file, 'utf8') + ' ');
    expect(() => applyConfigEdit(plan2)).toThrow(/changed since/);
  });

  it('edits a nested (project-scoped) entry without touching siblings', () => {
    const file = path.join(tmp, 'claude-nested.json');
    fs.writeFileSync(file, JSON.stringify({ mcpServers: { x: { url: 'keep' } }, projects: { '/p': { mcpServers: { h: { type: 'http', url: 'http://127.0.0.1:1/mcp' } }, other: 1 } } }));
    const src: ConfigSource[] = [{ client: 'claude-code-local:/p', label: 'local', file, keyPath: ['projects', '/p', 'mcpServers'] }];
    expect(checkDrift(httpApp, 4100, src)[0].state).toBe('drift');
    applyConfigEdit(planConfigEdit(httpApp, 4100, 'claude-code-local:/p', src));
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(j.projects['/p'].mcpServers.h.url).toBe('http://127.0.0.1:4100/mcp');
    expect(j.projects['/p'].other).toBe(1);
    expect(j.mcpServers.x.url).toBe('keep');
  });

  it('builds config snippets', () => {
    const s = configSnippets({ name: 'studio', transport: 'stdio', command: '/a b/tsx', args: ['/x.ts'] });
    expect(JSON.parse(s.desktopJson).mcpServers.studio).toEqual({ command: '/a b/tsx', args: ['/x.ts'] });
    expect(s.claudeCodeCommand).toBe(`claude mcp add --transport stdio --scope user studio -- '/a b/tsx' /x.ts`);
    expect(configSnippets({ name: 'h', transport: 'http', url: 'http://127.0.0.1:1/mcp' }).claudeCodeCommand).toBe(
      'claude mcp add --transport http --scope user h http://127.0.0.1:1/mcp',
    );
  });

  it('treats a working alternative stdio launcher as a variant, not drift', () => {
    const entry = { command: 'npm', args: ['--silent', '--prefix', '/proj/studio', 'run', 'mcp'] };
    expect(isWorkingVariant(entry, '/proj/studio', () => true)).toBe(true);
    expect(isWorkingVariant(entry, '/proj/studio', () => false)).toBe(false); // project moved: real drift
    expect(isWorkingVariant({ command: '/elsewhere/tsx', args: [] }, '/proj/studio', () => true)).toBe(false);
  });

  it('line diff', () => {
    expect(lineDiff('a\nb\nc', 'a\nx\nc')).toBe('  a\n- b\n+ x\n  c');
  });
});

describe('secrets', () => {
  it('quotes values for security -i', () => {
    expect(quoteForSecurity(`a"b\\c d`)).toBe(`"a\\"b\\\\c d"`);
  });
  it('stores under dev-launcher.<appId> and reports set/not set', async () => {
    const mem = new Map<string, string>();
    const fake: SecretBackend = {
      get: async (s, a) => mem.get(`${s}/${a}`) ?? null,
      set: async (s, a, v) => void mem.set(`${s}/${a}`, v),
      remove: async (s, a) => void mem.delete(`${s}/${a}`),
    };
    const store = new SecretsStore(fake);
    await store.set('app1', 'API_KEY', 'sk-123');
    expect(mem.get('dev-launcher.app1/API_KEY')).toBe('sk-123');
    expect(await store.status('app1', ['API_KEY', 'OTHER'])).toEqual({ API_KEY: true, OTHER: false });
    expect(await store.env('app1', ['API_KEY', 'OTHER'])).toEqual({ API_KEY: 'sk-123' });
    await expect(store.set('app1', 'bad key', 'x')).rejects.toThrow();
  });
  it.runIf(process.env.DL_KEYCHAIN_TEST === '1')('real Keychain round trip', async () => {
    const svc = `dev-launcher.selftest-${process.pid}`;
    const value = `v"al\\ue ${Date.now()}`;
    await keychainBackend.set(svc, 'TEST_KEY', value);
    expect(await keychainBackend.get(svc, 'TEST_KEY')).toBe(value);
    await keychainBackend.remove(svc, 'TEST_KEY');
    expect(await keychainBackend.get(svc, 'TEST_KEY')).toBeNull();
  });
});

describe('resource sampling', () => {
  it('sums a process tree and its group', () => {
    const rows = parsePs(' 10 1 10 5.0 1024\n 11 10 10 2.5 2048\n 12 11 10 0.0 512\n 20 1 20 99 99999\n 13 1 10 1.0 1024\n');
    expect(treeUsage(rows, { pid: 10 })).toEqual({ cpu: 7.5, memMb: 3.5, procs: 3 });
    expect(treeUsage(rows, { pid: 10, pgid: 10 })).toEqual({ cpu: 8.5, memMb: 4.5, procs: 4 });
    expect(treeUsage(rows, { pid: 999 }).procs).toBe(0);
  });
});

describe('project detection', () => {
  function project(name: string, pkg: object, files: Record<string, string> = {}) {
    const dir = path.join(tmp, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, ...pkg }));
    for (const [f, c] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
      fs.writeFileSync(path.join(dir, f), c);
    }
    return dir;
  }
  it('next + pnpm gets -p {port}', () => {
    const d = detectProject(project('my-next', { scripts: { dev: 'next dev' }, dependencies: { next: '15' } }, { 'pnpm-lock.yaml': '' }));
    expect(d.framework).toBe('next');
    expect(d.packageManager).toBe('pnpm');
    expect(d.command).toBe('pnpm run dev -p {port}');
  });
  it('vite + npm gets -- --port {port} --strictPort and default 5173', () => {
    const d = detectProject(project('my-vite', { scripts: { dev: 'vite' }, devDependencies: { vite: '7' } }));
    expect(d.command).toBe('npm run dev -- --port {port} --strictPort');
    expect(d.port).toBe(5173);
  });
  it('express uses PORT env, finds env keys (names only) and likely secrets, avoids taken ids/ports', () => {
    const dir = project(
      'api',
      { scripts: { start: 'node server.js' }, dependencies: { express: '5', '@modelcontextprotocol/sdk': '1' } },
      { '.env': 'PORT=1\nOPENAI_API_KEY=sk-secret\nDEBUG=1\n', 'public/favicon.svg': '<svg/>' },
    );
    const d = detectProject(dir, new Set(['api']), new Set([3000]));
    expect(d.framework).toBe('express');
    expect(d.portVia).toBe('env');
    expect(d.command).toBe('npm run start');
    expect(d.id).toBe('api-2');
    expect(d.port).toBe(3001);
    expect(d.envKeys).toEqual(['OPENAI_API_KEY', 'DEBUG']);
    expect(d.likelySecrets).toEqual(['OPENAI_API_KEY']);
    const d2 = detectProject(project('kw', {}, { '.env': 'ASTRO_TOOL_KEYWORDS=x\nGITHUB_TOKEN=y\nDB_PASSWORD=z\nKEYBOARD=1\n' }));
    expect(d2.likelySecrets).toEqual(['GITHUB_TOKEN', 'DB_PASSWORD']);
    expect(JSON.stringify(d)).not.toContain('sk-secret');
    expect(d.icon).toMatch(/favicon\.svg$/);
  });
  it('reads MCP from .mcp.json', () => {
    const dir = project('withmcp', {}, { '.mcp.json': JSON.stringify({ mcpServers: { s: { type: 'stdio', command: '/x/tsx', args: ['/x/i.ts'] } } }) });
    expect(detectProject(dir).mcp).toEqual({ name: 's', transport: 'stdio', command: '/x/tsx', args: ['/x/i.ts'] });
  });
  it('builds run commands per package manager', () => {
    expect(runCommand('yarn', 'dev', '--port {port}')).toBe('yarn dev --port {port}');
    expect(runCommand('bun', 'dev', null)).toBe('bun run dev');
  });
});

describe('control socket', () => {
  it('answers commands over a 0600 unix socket and streams logs', async () => {
    const sock = path.join(tmp, 'c.sock');
    let push: ((id: string, l: never) => void) | null = null;
    const srv = new ControlServer(sock, {
      dispatch: async (cmd) => ({ ok: true, data: { echo: cmd.type } }),
      onLog: (fn) => {
        push = fn as never;
        return () => (push = null);
      },
    });
    await srv.start();
    expect(fs.statSync(sock).mode & 0o777).toBe(0o600);
    const c = net.connect(sock);
    c.setEncoding('utf8');
    const lines: unknown[] = [];
    let buf = '';
    c.on('data', (d: string) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        lines.push(JSON.parse(buf.slice(0, i)));
        buf = buf.slice(i + 1);
      }
    });
    c.write(JSON.stringify({ id: 1, cmd: { type: 'list' } }) + '\n');
    c.write(JSON.stringify({ id: 2, follow: 'a' }) + '\n');
    await new Promise((r) => setTimeout(r, 100));
    push!('a', { text: 'hello' } as never);
    push!('b', { text: 'other app' } as never);
    await new Promise((r) => setTimeout(r, 100));
    expect(lines).toEqual([{ id: 1, res: { ok: true, data: { echo: 'list' } } }, { id: 2, log: { text: 'hello' } }]);
    c.destroy();
    await new Promise((r) => setTimeout(r, 50));
    expect(push).toBeNull(); // unsubscribed on disconnect
    // A second server must not steal a live socket.
    await expect(new ControlServer(sock, { dispatch: async () => ({ ok: true, data: null }), onLog: () => () => {} }).start()).rejects.toThrow(/already serving/);
    srv.stop();
  });
});

describe('Launcher integration', () => {
  const projDir = path.join(tmp, 'crashy');
  fs.mkdirSync(projDir, { recursive: true });
  // Crashes right away until a marker file exists.
  fs.writeFileSync(
    path.join(projDir, 'server.js'),
    `const fs=require('fs');
     if(!fs.existsSync(__dirname+'/ok')){ console.error('boom'); process.exit(3) }
     require('http').createServer((q,r)=>r.end('ok')).listen(+process.env.PORT,'127.0.0.1')`,
  );
  const fakeSecrets = new SecretsStore({ get: async () => null, set: async () => {}, remove: async () => {} });

  function makeLauncher(apps: object[], groups: object[] = []) {
    const data = fs.mkdtempSync(path.join(tmp, 'data-'));
    fs.writeFileSync(path.join(data, 'apps.json'), JSON.stringify({ apps, groups }));
    return new Launcher({ dataDir: data, secrets: fakeSecrets });
  }

  it('auto-restarts with backoff, then gives up and notifies', async () => {
    const L = makeLauncher([{ id: 'crashy', cwd: projDir, command: 'node server.js', port: 43611, autoRestart: { enabled: true, maxRetries: 2, backoff: [100, 200] } }]);
    const notes: string[] = [];
    L.on('notify', (kind: string) => notes.push(kind));
    await L.handle({ type: 'start', id: 'crashy' });
    const t0 = Date.now();
    while (!notes.includes('giveUp') && Date.now() - t0 < 15000) await new Promise((r) => setTimeout(r, 100));
    expect(notes).toEqual(['crash', 'restart', 'restart', 'giveUp']);
    expect(L.manager('crashy').status).toBe('error');
    L.dispose();
  }, 20000);

  it('a manual stop cancels a pending restart', async () => {
    const L = makeLauncher([{ id: 'crashy', cwd: projDir, command: 'node server.js', port: 43612, autoRestart: { enabled: true, maxRetries: 5, backoff: [1500] } }]);
    await L.handle({ type: 'start', id: 'crashy' });
    while (!L.snapshot()[0].restartInfo) await new Promise((r) => setTimeout(r, 50));
    await L.handle({ type: 'stop', id: 'crashy' });
    await new Promise((r) => setTimeout(r, 2000));
    expect(L.manager('crashy').status).toBe('stopped');
    L.dispose();
  }, 10000);

  it('injects Keychain secrets into the child env and redacts them from logs', async () => {
    fs.writeFileSync(path.join(projDir, 'ok'), '');
    const secrets = new SecretsStore({ get: async (_s, a) => (a === 'MY_TOKEN' ? 'tok-very-secret-123' : null), set: async () => {}, remove: async () => {} });
    const data = fs.mkdtempSync(path.join(tmp, 'data-'));
    fs.writeFileSync(
      path.join(data, 'apps.json'),
      JSON.stringify({ apps: [{ id: 's', cwd: projDir, command: 'echo "token is $MY_TOKEN" && node server.js', port: 43631, secretKeys: ['MY_TOKEN'] }] }),
    );
    const L = new Launcher({ dataDir: data, secrets });
    await L.handle({ type: 'start', id: 's' });
    while (L.manager('s').status === 'starting') await new Promise((r) => setTimeout(r, 100));
    const text = L.logs.get('s').map((l) => l.text).join('\n');
    expect(text).toContain('token is ●●●');
    expect(text).not.toContain('tok-very-secret-123');
    expect(JSON.stringify(L.snapshot())).not.toContain('tok-very-secret-123');
    expect(fs.readFileSync(path.join(data, 'apps.json'), 'utf8')).not.toContain('tok-very-secret-123');
    await L.handle({ type: 'stop', id: 's' });
    fs.unlinkSync(path.join(projDir, 'ok'));
    L.dispose();
  }, 20000);

  it('wake recheck: an adopted process that vanished becomes stopped', async () => {
    fs.writeFileSync(path.join(projDir, 'ok'), '');
    const { spawn } = await import('node:child_process');
    const child = spawn(process.execPath, ['server.js'], { cwd: projDir, env: { ...process.env, PORT: '43641' }, stdio: 'ignore', detached: true });
    await new Promise((r) => setTimeout(r, 600));
    const L = makeLauncher([{ id: 'w', cwd: projDir, command: 'node server.js', port: 43641 }]);
    await L.detect();
    expect(L.manager('w').status).toBe('running');
    expect(L.manager('w').snapshot().adopted).toBe(true);
    process.kill(child.pid!, 'SIGKILL');
    await new Promise((r) => setTimeout(r, 200));
    await L.recheck();
    expect(L.manager('w').status).toBe('stopped');
    fs.unlinkSync(path.join(projDir, 'ok'));
    L.dispose();
  }, 20000);

  it('resolves targets and runs groups in order, waiting for health', async () => {
    fs.writeFileSync(path.join(projDir, 'ok'), '');
    const L = makeLauncher(
      [
        { id: 'one', name: 'One', cwd: projDir, command: 'node server.js', port: 43621 },
        { id: 'two', name: 'Two', cwd: projDir, command: 'node server.js', port: 43622 },
      ],
      [{ id: 'both', name: 'Both', appIds: ['two', 'one'], waitForHealthy: true }],
    );
    const order: string[] = [];
    L.on('state', (apps: { id: string; status: string }[]) => apps.forEach((a) => a.status === 'running' && !order.includes(a.id) && order.push(a.id)));
    expect(L.resolveTarget('ONE')).toMatchObject({ kind: 'app' });
    expect(L.resolveTarget('both')).toMatchObject({ kind: 'group' });
    expect(() => L.resolveTarget('nope')).toThrow(/No app or group/);
    const res = await L.handle({ type: 'run', action: 'start', target: 'Both' });
    expect(res.ok).toBe(true);
    expect(L.manager('one').status).toBe('running');
    await new Promise((r) => setTimeout(r, 100)); // state events are coalesced
    expect(order).toEqual(['two', 'one']);
    await L.handle({ type: 'run', action: 'stop', target: 'both' });
    expect(L.manager('two').status).toBe('stopped');
    fs.unlinkSync(path.join(projDir, 'ok'));
    L.dispose();
  }, 30000);
});
