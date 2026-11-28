import net from 'node:net';
import { describe, expect, it } from 'vitest';
import { nextState } from '../src/core/stateMachine';
import { buildChildEnv, expandTemplate, healthUrlFor, parseEnvFile } from '../src/core/template';
import { findFreePort, parseLsofListeners, validatePort, canBind } from '../src/core/PortUtils';
import { LogStore, RingBuffer, redact } from '../src/core/LogStore';
import { normalizeApp, normalizeRegistry } from '../src/core/RegistryStore';
import { cwdMatches } from '../src/core/ProcessManager';

describe('state machine', () => {
  it('follows the happy path', () => {
    expect(nextState('stopped', 'START')).toBe('starting');
    expect(nextState('starting', 'HEALTHY')).toBe('running');
    expect(nextState('running', 'STOP')).toBe('stopping');
    expect(nextState('stopping', 'STOPPED')).toBe('stopped');
  });
  it('ignores invalid events (rapid clicks)', () => {
    expect(nextState('starting', 'START')).toBeNull();
    expect(nextState('running', 'START')).toBeNull();
    expect(nextState('stopping', 'START')).toBeNull();
    expect(nextState('stopping', 'STOP')).toBeNull();
    expect(nextState('stopped', 'STOP')).toBeNull();
  });
  it('handles crashes and recovery', () => {
    expect(nextState('running', 'EXIT')).toBe('error');
    expect(nextState('starting', 'EXIT')).toBe('error');
    expect(nextState('error', 'START')).toBe('starting');
    expect(nextState('error', 'HEALTHY')).toBe('running'); // late health after timeout
    expect(nextState('stopping', 'EXIT')).toBe('stopped'); // a requested stop is not a crash
  });
  it('handles adoption and port conflicts', () => {
    expect(nextState('stopped', 'ADOPT')).toBe('running');
    expect(nextState('running', 'GONE')).toBe('stopped');
    expect(nextState('stopped', 'PORT_CONFLICT')).toBe('port-in-use');
    expect(nextState('port-in-use', 'DISMISS')).toBe('stopped');
    expect(nextState('port-in-use', 'START')).toBe('starting');
  });
});

describe('command templating', () => {
  it('replaces every {port}', () => {
    expect(expandTemplate('npm run dev -- -p {port} --hmr {port}', { port: 4100 })).toBe('npm run dev -- -p 4100 --hmr 4100');
    expect(expandTemplate('echo {other}', { port: 1 })).toBe('echo {other}');
  });
  it('builds health URL with default', () => {
    expect(healthUrlFor({}, 3000)).toBe('http://127.0.0.1:3000');
    expect(healthUrlFor({ healthUrl: 'http://127.0.0.1:{port}/api/health' }, 3002)).toBe('http://127.0.0.1:3002/api/health');
  });
  it('builds child env: PORT wins, launcher vars stripped', () => {
    const env = buildChildEnv(
      { PATH: '/bin', ELECTRON_RUN_AS_NODE: '1', NODE_ENV: 'development', PORT: '1' },
      { env: { FOO: 'bar', PORT: '9' } },
      4000,
      { SECRET: 's' },
    );
    expect(env).toEqual({ PATH: '/bin', FOO: 'bar', PORT: '4000', SECRET: 's' });
  });
  it('parses env files', () => {
    expect(parseEnvFile('# c\nA=1\nexport B="two words"\nC=x # trailing\nbad line\n')).toEqual({ A: '1', B: 'two words', C: 'x' });
  });
});

describe('ports', () => {
  it('validates range', () => {
    expect(validatePort(3000)).toBeNull();
    expect(validatePort('3000')).toBeNull();
    expect(validatePort(80)).toMatch(/between/);
    expect(validatePort(70000)).toMatch(/between/);
    expect(validatePort(3000.5)).toMatch(/whole/);
    expect(validatePort('abc')).toMatch(/whole/);
  });
  it('scans upward and skips reserved ports', async () => {
    const taken = new Set([5000, 5001]);
    const port = await findFreePort(5000, new Set([5002]), async (p) => !taken.has(p));
    expect(port).toBe(5003);
  });
  it('finds a real free port next to a bound one', async () => {
    const srv = net.createServer();
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const busy = (srv.address() as net.AddressInfo).port;
    expect(await canBind(busy)).toBe(false);
    const free = await findFreePort(busy);
    expect(free).toBeGreaterThan(busy);
    srv.close();
  });
  it('parses lsof -F output', () => {
    const out = 'p123\ncnode\nf21\nn*:3000\nf22\nn[::1]:3000\np456\ncpython3\nf3\nn127.0.0.1:8000\n';
    const map = parseLsofListeners(out);
    expect(map.get(3000)).toEqual([{ pid: 123, command: 'node' }]);
    expect(map.get(8000)).toEqual([{ pid: 456, command: 'python3' }]);
  });
  it('matches cwd for adoption', () => {
    expect(cwdMatches('/a/b', '/a/b')).toBe(true);
    expect(cwdMatches('/a/b/sub', '/a/b/')).toBe(true);
    expect(cwdMatches('/a/bc', '/a/b')).toBe(false);
    expect(cwdMatches(undefined, '/a/b')).toBe(false);
  });
});

describe('logs', () => {
  it('ring buffer keeps the newest items', () => {
    const r = new RingBuffer<number>(3);
    [1, 2, 3, 4, 5].forEach((n) => r.push(n));
    expect(r.toArray()).toEqual([3, 4, 5]);
  });
  it('redacts secrets, ignoring very short values', () => {
    expect(redact('key=sk-abc123 again sk-abc123', ['sk-abc123'])).toBe('key=●●● again ●●●');
    expect(redact('a b c', ['a'])).toBe('a b c');
  });
  it('splits chunks into lines and redacts before storing', () => {
    const logs = new LogStore(10);
    logs.setSecrets('x', ['hunter22']);
    logs.write('x', 'stdout', 'hello wo');
    logs.write('x', 'stdout', 'rld\npass=hunter22\npartial');
    expect(logs.get('x').map((l) => l.text)).toEqual(['hello world', 'pass=●●●']);
    logs.flush('x');
    expect(logs.get('x').at(-1)?.text).toBe('partial');
  });
});

describe('registry normalization', () => {
  it('fills defaults and drops groups pointing at unknown apps', () => {
    const app = normalizeApp({ id: 'a', cwd: '/x', port: 99 } as never);
    expect(app.port).toBe(3000); // invalid port replaced
    expect(app.portPolicy).toBe('fixed-with-fallback');
    expect(app.healthUrl).toBe('http://127.0.0.1:{port}');
    const reg = normalizeRegistry({ apps: [app], groups: [{ id: 'g', name: 'G', appIds: ['a', 'zzz'], waitForHealthy: true }] });
    expect(reg.groups[0].appIds).toEqual(['a']);
  });
});
