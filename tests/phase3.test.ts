import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { afterAll, describe, expect, it } from 'vitest';
import { RotatingLog } from '../src/core/RotatingLog';
import { parseAnsi, stripAnsi, isErrorLine } from '../src/core/ansi';
import { satisfies, nvmrcToRange } from '../src/core/semver';
import { installState, gitInfo, requiredNode } from '../src/core/ProjectStatus';
import { HostProxy, upstreamHeaders, rewriteLocation, splitHost, findRoute, probeProxy, type ProxyRoute } from '../src/core/Proxy';
import { enableScript, disableScript, osascriptAdmin, pfRule } from '../src/core/Port80';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dl-p3-')));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
const line = (text: string, stream: 'stdout' | 'stderr' | 'system' = 'stdout') => ({ seq: 1, ts: Date.UTC(2026, 10, 27, 12), stream, text });

describe('rotating log', () => {
  it('rotates by size, keeps N files, and reads the tail across files', () => {
    const dir = path.join(tmp, 'logs');
    const log = new RotatingLog(dir, 'app', 64 * 1024, 3, 10_000);
    log.configure(64 * 1024, 3);
    const payload = 'x'.repeat(1000);
    for (let i = 0; i < 300; i++) {
      log.write(line(`${i} ${payload}`));
      if (i % 10 === 9) log.flush();
    }
    log.flush();
    const files = log.files();
    expect(files.length).toBe(3); // app.log, .1, .2 (older ones deleted)
    for (const f of files) expect(fs.statSync(f).size).toBeLessThanOrEqual(64 * 1024 + 11 * 1100);
    const tail = log.readTail(5);
    expect(tail.map((t) => t.text.split(' ')[0])).toEqual(['295', '296', '297', '298', '299']);
    expect(fs.statSync(files[0]).mode & 0o777).toBe(0o600);
  });
  it('round-trips the line format and filters', () => {
    const log = new RotatingLog(path.join(tmp, 'logs2'), 'a', 1e6, 2, 10_000);
    log.write(line('hello'));
    log.write(line('Error: boom', 'stderr'));
    log.write(line('started', 'system'));
    expect(log.readTail(10).map((l) => l.stream)).toEqual(['stdout', 'stderr', 'system']);
    expect(log.readTail(10, (t, s) => isErrorLine(t, s)).map((l) => l.text)).toEqual(['Error: boom']);
  });
});

describe('ansi', () => {
  it('parses colors, bold, reset, and drops cursor codes', () => {
    const segs = parseAnsi('\x1b[32mok\x1b[0m plain \x1b[1;91mERR\x1b[0m\x1b[2K');
    expect(segs).toEqual([{ text: 'ok', fg: 'green' }, { text: ' plain ' }, { text: 'ERR', bold: true, fg: 'bright-red' }]);
    expect(stripAnsi('\x1b[36mhi\x1b[39m')).toBe('hi');
  });
  it('linkifies URLs without trailing punctuation', () => {
    const segs = parseAnsi('Local: \x1b[36mhttp://localhost:5173/\x1b[0m, see https://x.dev/a?b=1.');
    expect(segs.filter((s) => s.url).map((s) => s.url)).toEqual(['http://localhost:5173/', 'https://x.dev/a?b=1']);
  });
  it('flags error lines', () => {
    expect(isErrorLine('Error: listen EADDRINUSE', 'stdout')).toBe(true);
    expect(isErrorLine('    at foo (/a/b.js:1:2)', 'stdout')).toBe(true);
    expect(isErrorLine('ready in 300ms', 'stdout')).toBe(false);
    expect(isErrorLine('warning: deprecated', 'stderr')).toBe(false);
    expect(isErrorLine('something bad', 'stderr')).toBe(true);
  });
});

describe('semver', () => {
  it.each([
    ['v24.7.0', '>=22', true],
    ['v20.11.0', '>=22', false],
    ['22.3.0', '^22.1', true],
    ['23.0.0', '^22.1', false],
    ['18.19.1', '~18.19', true],
    ['18.20.0', '~18.19', false],
    ['20.0.0', '18 || 20', true],
    ['19.0.0', '18 || 20', false],
    ['20.5.0', '>=18 <21', true],
    ['21.0.0', '>=18 <21', false],
    ['20.0.0', '18 - 20', true],
    ['20.9.0', '20.x', true],
    ['22.12.0', '22.12.0', true],
    ['22.12.1', '22.12.0', false],
    ['20.1.0', '>= 18', true],
  ])('%s satisfies %s -> %s', (v, r, ok) => expect(satisfies(v, r)).toBe(ok));
  it('reads .nvmrc', () => {
    expect(nvmrcToRange('v22.12.0\n')).toBe('22.12.0');
    expect(nvmrcToRange('22')).toBe('22');
    expect(nvmrcToRange('lts/*')).toBeNull();
  });
});

describe('project status', () => {
  it('detects missing node_modules and a newer lockfile', () => {
    const dir = path.join(tmp, 'proj');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'package.json'), '{"engines":{"node":">=22"}}');
    fs.writeFileSync(path.join(dir, 'package-lock.json'), '{}');
    expect(installState(dir)).toMatchObject({ needsInstall: true, installReason: 'node_modules is missing', installCommand: 'npm install' });
    fs.mkdirSync(path.join(dir, 'node_modules'));
    fs.writeFileSync(path.join(dir, 'node_modules/.package-lock.json'), '{}');
    const old = (Date.now() - 60_000) / 1000;
    fs.utimesSync(path.join(dir, 'node_modules/.package-lock.json'), old, old);
    expect(installState(dir).installReason).toMatch(/newer than node_modules/);
    fs.utimesSync(path.join(dir, 'node_modules/.package-lock.json'), new Date(), new Date());
    expect(installState(dir).needsInstall).toBe(false);
    expect(requiredNode(dir)).toEqual({ range: '>=22', source: 'engines', note: null });
    fs.writeFileSync(path.join(dir, '.nvmrc'), 'lts/iron');
    expect(requiredNode(dir).note).toMatch(/alias/);
  });
  it('reads git branch and dirty count read-only', async () => {
    const dir = path.join(tmp, 'repo');
    fs.mkdirSync(dir);
    const git = (...a: string[]) => execFileSync('git', a, { cwd: dir, stdio: 'ignore' });
    git('init', '-q', '-b', 'feature/x');
    git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
    fs.writeFileSync(path.join(dir, 'a.txt'), '1');
    fs.writeFileSync(path.join(dir, 'b.txt'), '1');
    expect(await gitInfo(dir)).toMatchObject({ branch: 'feature/x', dirty: 2 });
    expect(await gitInfo(tmp)).toBeNull();
  });
});

describe('proxy helpers', () => {
  it('rewrites host/origin/referer for the upstream', () => {
    const h = upstreamHeaders({ host: 'studio.localhost:7777', origin: 'http://studio.localhost:7777', referer: 'http://studio.localhost:7777/a?b' }, 'studio.localhost:7777', 3002);
    expect(h.host).toBe('localhost:3002');
    expect(h.origin).toBe('http://localhost:3002');
    expect(h.referer).toBe('http://localhost:3002/a?b');
    expect(h['x-forwarded-host']).toBe('studio.localhost:7777');
  });
  it('rewrites redirects back to the public host', () => {
    expect(rewriteLocation('http://localhost:3002/login', 3002, 'studio.localhost:7777')).toBe('http://studio.localhost:7777/login');
    expect(rewriteLocation('http://127.0.0.1:3002', 3002, 'x.localhost')).toBe('http://x.localhost');
    expect(rewriteLocation('http://localhost:30020/x', 3002, 'x.localhost')).toBe('http://localhost:30020/x');
    expect(rewriteLocation('/relative', 3002, 'x.localhost')).toBe('/relative');
  });
  it('parses hosts and finds routes by hostname or id', () => {
    expect(splitHost('Foo.LocalHost:7777')).toEqual({ hostname: 'foo.localhost', port: '7777' });
    const routes = [{ appId: 'a', name: 'A', hostname: 'alpha.localhost', port: 1, status: 'running' }] as ProxyRoute[];
    expect(findRoute(routes, 'alpha.localhost')?.appId).toBe('a');
    expect(findRoute(routes, 'a.localhost')?.appId).toBe('a');
    expect(findRoute(routes, 'b.localhost')).toBeUndefined();
  });
  it('builds pf commands that only touch the dev-launcher anchor', () => {
    expect(pfRule(7777)).toBe('rdr pass on lo0 inet proto tcp from any to 127.0.0.1 port 80 -> 127.0.0.1 port 7777');
    expect(enableScript(7777)).toContain('-a com.apple/dev-launcher -f -');
    expect(disableScript()).toBe('/sbin/pfctl -a com.apple/dev-launcher -F all 2>&1 | tail -1');
    expect(osascriptAdmin('echo "hi"', 'Why')).toBe('do shell script "echo \\"hi\\"" with prompt "Why" with administrator privileges');
    expect(() => pfRule(80)).toThrow();
  });
});

describe('proxy end to end', () => {
  it('forwards HTTP with loopback host checks, rewrites redirects, tunnels WebSockets, guards hosts', async () => {
    // Upstream that behaves like Studio: rejects non-loopback Host and foreign Origin.
    const upstream = http.createServer((req, res) => {
      const host = req.headers.host ?? '';
      if (!/^(localhost|127\.0\.0\.1):\d+$/.test(host)) return res.writeHead(403).end('HOST_DENIED');
      if (req.headers.origin && req.headers.origin !== `http://${host}`) return res.writeHead(403).end('ORIGIN_DENIED');
      if (req.url === '/redir') return res.writeHead(302, { location: `http://localhost:${port}/after` }).end();
      res.end(`hello ${req.method} ${req.url} fwd=${req.headers['x-forwarded-host']}`);
    });
    upstream.on('upgrade', (req, socket) => {
      const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nX-Seen-Host: ${req.headers.host}\r\n\r\n`);
      socket.on('data', (d) => socket.write(d)); // echo raw bytes
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', () => r()));
    const port = (upstream.address() as net.AddressInfo).port;

    let status: ProxyRoute['status'] = 'running';
    const hits: string[] = [];
    const proxy = new HostProxy({
      routes: () => [{ appId: 'studio', name: 'Studio', hostname: 'studio.localhost', port: status === 'running' ? port : null, status }],
      onRequest: (id) => hits.push(id),
    });
    const free = await new Promise<number>((r) => {
      const s = net.createServer().listen(0, '127.0.0.1', () => {
        const p = (s.address() as net.AddressInfo).port;
        s.close(() => r(p));
      });
    });
    await proxy.start(free);
    const get = (host: string, p = '/', headers: Record<string, string> = {}) =>
      new Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
        http
          .get({ host: '127.0.0.1', port: free, path: p, headers: { host, ...headers } }, (res) => {
            let body = '';
            res.on('data', (d) => (body += d));
            res.on('end', () => resolve({ status: res.statusCode!, body, headers: res.headers }));
          })
          .on('error', reject);
      });

    const pub = `studio.localhost:${free}`;
    const ok = await get(pub, '/x?y=1', { origin: `http://${pub}` });
    expect(ok.status).toBe(200);
    expect(ok.body).toBe(`hello GET /x?y=1 fwd=${pub}`);
    expect((await get(pub, '/redir')).headers.location).toBe(`http://${pub}/after`);
    expect(hits).toContain('studio');

    // WebSocket tunnel
    const ws = await new Promise<string>((resolve, reject) => {
      const sock = net.connect(free, '127.0.0.1', () => {
        sock.write(`GET /hmr HTTP/1.1\r\nHost: ${pub}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`);
      });
      let buf = '';
      sock.on('data', (d) => {
        buf += d.toString();
        if (buf.includes('\r\n\r\n') && !buf.includes('PING')) sock.write('PING');
        if (buf.includes('PING')) {
          sock.destroy();
          resolve(buf);
        }
      });
      sock.on('error', reject);
    });
    expect(ws).toContain('101 Switching Protocols');
    expect(ws).toContain(`X-Seen-Host: localhost:${port}`);
    expect(ws.endsWith('PING')).toBe(true);

    // Guards and pages
    expect((await get('evil.example.com')).status).toBe(421);
    expect((await get(`nope.localhost:${free}`)).status).toBe(404);
    const index = await get(`localhost:${free}`);
    expect(index.body).toContain('studio.localhost');
    status = 'stopped';
    const down = await get(pub);
    expect(down.status).toBe(503);
    expect(down.body).toContain('Studio is not running');
    expect(down.body).toContain('http-equiv="refresh"');
    expect(await probeProxy(free)).toBe(true);
    expect(await probeProxy(port)).toBe(false);

    await proxy.stop();
    upstream.close();
  });
});
