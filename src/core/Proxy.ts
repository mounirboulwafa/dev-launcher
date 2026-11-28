import http from 'node:http';
import net from 'node:net';
import type { AppStatus } from './types';

/**
 * Reverse proxy on 127.0.0.1 that maps <name>.localhost[:port] to an app's current port.
 * - Host/Origin/Referer are rewritten to localhost:<appPort> so apps with loopback host checks (e.g. Studio) accept them.
 * - Redirects pointing at the app's own port are rewritten back to the proxy host.
 * - WebSocket upgrades are tunneled (HMR).
 * - Only *.localhost / localhost / 127.0.0.1 Host headers are served (DNS-rebinding guard).
 */
export interface ProxyRoute {
  appId: string;
  name: string;
  hostname: string; // e.g. myapp.localhost
  port: number | null; // null when the app isn't running
  status: AppStatus;
  message?: string | null;
}

export interface ProxyHooks {
  routes: () => ProxyRoute[];
  /** Called for every proxied request (idle tracking, Phase 4). */
  onRequest?: (appId: string) => void;
  /**
   * Called when a request hits a stopped app. Return true if the app is being started
   * (lazy start, Phase 4); the proxy then shows a "Starting…" page.
   */
  onMiss?: (appId: string) => boolean;
}

const MARK = 'x-dev-launcher-proxy';

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

export function splitHost(host: string | undefined): { hostname: string; port: string | null } {
  const h = (host ?? '').toLowerCase().trim();
  const m = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(h);
  return m ? { hostname: m[1], port: m[2] ?? null } : { hostname: '', port: null };
}

export function isLocalHostname(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname.endsWith('.localhost');
}

export function findRoute(routes: ProxyRoute[], hostname: string): ProxyRoute | undefined {
  const h = hostname.replace(/\.$/, '');
  return routes.find((r) => r.hostname === h) ?? routes.find((r) => `${r.appId}.localhost` === h);
}

/** Headers for the upstream request. Pure; unit-tested. */
export function upstreamHeaders(headers: http.IncomingHttpHeaders, publicHost: string, appPort: number, remote?: string): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = { ...headers };
  const target = `localhost:${appPort}`;
  out.host = target;
  for (const k of ['origin', 'referer'] as const) {
    const v = headers[k];
    if (typeof v === 'string') out[k] = v.replace(new RegExp(`^(https?)://${publicHost.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i'), `http://${target}`);
  }
  out['x-forwarded-host'] = publicHost;
  out['x-forwarded-proto'] = 'http';
  if (remote) out['x-forwarded-for'] = remote;
  return out;
}

/** Rewrite an upstream Location header that points at the app's own port back to the public host. */
export function rewriteLocation(location: string, appPort: number, publicHost: string): string {
  return location.replace(new RegExp(`^https?://(localhost|127\\.0\\.0\\.1):${appPort}(?=/|$|\\?)`, 'i'), `http://${publicHost}`);
}

function page(title: string, body: string, refreshSec?: number): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>${
    refreshSec ? `<meta http-equiv="refresh" content="${refreshSec}">` : ''
  }<style>
  :root{color-scheme:light dark;font:15px -apple-system,BlinkMacSystemFont,sans-serif}
  body{max-width:560px;margin:14vh auto;padding:0 24px;color:CanvasText}
  h1{font-size:20px;margin:0 0 8px} p{color:GrayText;line-height:1.5} a{color:#0a84ff;text-decoration:none}
  ul{padding:0;list-style:none} li{padding:6px 0;border-bottom:1px solid color-mix(in srgb,CanvasText 10%,transparent)}
  .dot{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:8px;background:#8e8e93}
  .running{background:#34c759}.starting{background:#ffcc00}.error,.port-in-use{background:#ff3b30}
  code{font:13px ui-monospace,Menlo,monospace}
  </style></head><body>${body}<p style="margin-top:32px;font-size:12px">Dev Launcher proxy</p></body></html>`;
}

export class HostProxy {
  private server: http.Server | null = null;
  private _port: number | null = null;
  private sockets = new Set<net.Socket>();
  private tunnels = new Map<string, number>();

  constructor(private readonly hooks: ProxyHooks) {}

  get port(): number | null {
    return this._port;
  }

  /** Open WebSocket tunnels (e.g. HMR) per app: an open browser tab counts as activity. */
  activeTunnels(appId: string): number {
    return this.tunnels.get(appId) ?? 0;
  }

  async start(port: number): Promise<void> {
    await this.stop();
    const server = http.createServer((req, res) => this.onRequest(req, res));
    server.on('upgrade', (req, socket, head) => this.onUpgrade(req, socket as net.Socket, head));
    server.on('connection', (s) => {
      this.sockets.add(s);
      s.on('close', () => this.sockets.delete(s));
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => resolve());
    });
    this.server = server;
    this._port = port;
  }

  async stop(): Promise<void> {
    const s = this.server;
    this.server = null;
    this._port = null;
    if (!s) return;
    for (const sock of this.sockets) sock.destroy();
    await new Promise<void>((r) => s.close(() => r()));
  }

  private resolve(req: http.IncomingMessage): { kind: 'reject' | 'index' | 'unknown' | 'down' | 'starting'; route?: ProxyRoute; host: string } | { kind: 'ok'; route: ProxyRoute & { port: number }; host: string } {
    const host = (req.headers.host ?? '').toLowerCase();
    const { hostname } = splitHost(host);
    if (!isLocalHostname(hostname)) return { kind: 'reject', host };
    if (hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]') return { kind: 'index', host };
    const route = findRoute(this.hooks.routes(), hostname);
    if (!route) return { kind: 'unknown', host };
    if (route.status === 'running' && route.port) {
      this.hooks.onRequest?.(route.appId);
      return { kind: 'ok', route: route as ProxyRoute & { port: number }, host };
    }
    if (route.status === 'starting' || (route.status === 'stopped' && this.hooks.onMiss?.(route.appId))) return { kind: 'starting', route, host };
    return { kind: 'down', route, host };
  }

  private onRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    const r = this.resolve(req);
    const send = (status: number, html: string) => {
      res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', [MARK]: '1' });
      res.end(html);
    };
    switch (r.kind) {
      case 'reject':
        return send(421, page('Not served', `<h1>Not served</h1><p>This proxy only answers <code>*.localhost</code> hosts.</p>`));
      case 'index': {
        const items = this.hooks
          .routes()
          .map(
            (x) =>
              `<li><span class="dot ${x.status}"></span><a href="http://${escapeHtml(x.hostname)}:${this._port}/">${escapeHtml(x.name)}</a> <code>${escapeHtml(x.hostname)}</code> → ${x.port ? `:${x.port}` : x.status}</li>`,
          )
          .join('');
        return send(200, page('Dev Launcher', `<h1>Dev Launcher</h1><ul>${items || '<li>No apps</li>'}</ul>`));
      }
      case 'unknown':
        return send(404, page('Unknown app', `<h1>No app at ${escapeHtml(r.host)}</h1><p>See <a href="http://localhost:${this._port}/">all apps</a>.</p>`));
      case 'starting':
        return send(
          503,
          page(`Starting ${r.route!.name}…`, `<h1>Starting ${escapeHtml(r.route!.name)}…</h1><p>This page reloads until it's ready.</p>`, 1),
        );
      case 'down':
        return send(
          503,
          page(
            `${r.route!.name} is not running`,
            `<h1>${escapeHtml(r.route!.name)} is not running</h1><p>${r.route!.message ? escapeHtml(r.route!.message) + '<br>' : ''}Start it from Dev Launcher (menu bar) or <code>dl start ${escapeHtml(r.route!.appId)}</code>. This page reloads every few seconds.</p>`,
            3,
          ),
        );
      case 'ok':
        return this.forward(req, res, r.route, r.host);
    }
  }

  private forward(req: http.IncomingMessage, res: http.ServerResponse, route: ProxyRoute & { port: number }, publicHost: string): void {
    const upstream = http.request(
      { host: '127.0.0.1', port: route.port, method: req.method, path: req.url, headers: upstreamHeaders(req.headers, publicHost, route.port, req.socket.remoteAddress) },
      (up) => {
        const headers = { ...up.headers };
        if (typeof headers.location === 'string') headers.location = rewriteLocation(headers.location, route.port, publicHost);
        res.writeHead(up.statusCode ?? 502, headers);
        up.pipe(res);
      },
    );
    upstream.on('error', (e) => {
      if (res.headersSent) return res.destroy();
      res.writeHead(502, { 'content-type': 'text/html; charset=utf-8', [MARK]: '1' });
      res.end(page('Bad gateway', `<h1>${escapeHtml(route.name)} didn't answer</h1><p>${escapeHtml(e.message)}</p>`, 3));
    });
    req.pipe(upstream);
  }

  private onUpgrade(req: http.IncomingMessage, socket: net.Socket, head: Buffer): void {
    const r = this.resolve(req);
    if (r.kind !== 'ok') {
      socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      return;
    }
    const { route, host } = r;
    this.tunnels.set(route.appId, (this.tunnels.get(route.appId) ?? 0) + 1);
    let counted = true;
    const uncount = () => {
      if (!counted) return;
      counted = false;
      this.tunnels.set(route.appId, Math.max(0, (this.tunnels.get(route.appId) ?? 1) - 1));
    };
    socket.on('close', uncount);
    const up = net.connect(route.port, '127.0.0.1', () => {
      const h = upstreamHeaders(req.headers, host, route.port, req.socket.remoteAddress);
      const lines = [`${req.method} ${req.url} HTTP/1.1`];
      for (const [k, v] of Object.entries(h)) {
        if (v === undefined) continue;
        for (const one of Array.isArray(v) ? v : [v]) lines.push(`${k}: ${one}`);
      }
      up.write(lines.join('\r\n') + '\r\n\r\n');
      if (head?.length) up.write(head);
      up.pipe(socket);
      socket.pipe(up);
    });
    const close = () => {
      up.destroy();
      socket.destroy();
    };
    up.on('error', close);
    socket.on('error', close);
    up.on('close', () => socket.destroy());
    socket.on('close', () => up.destroy());
  }
}

/** True when something answering at http://127.0.0.1:<port> is this proxy (used to verify the port-80 redirect). */
export function probeProxy(port: number, timeoutMs = 1500): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/', headers: { host: 'localhost' }, timeout: timeoutMs }, (res) => {
      res.resume();
      resolve(res.headers[MARK] === '1');
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}
