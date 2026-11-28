import fs from 'node:fs';
import net from 'node:net';
import type { Command, PushEvent, Response } from './protocol';
import type { LogLine } from './LogStore';

/**
 * Local control API over a Unix domain socket (0600, no TCP).
 * Wire format: newline-delimited JSON.
 *   -> { "id": 1, "cmd": { "type": "list" } }
 *   <- { "id": 1, "res": { "ok": true, "data": [...] } }
 * Log following (CLI `dl logs -f`):
 *   -> { "id": 2, "follow": "myapp" }
 *   <- { "id": 2, "log": { ...LogLine } }
 * Event subscription (the Electron UI in supervisor mode):
 *   -> { "subscribe": true }
 *   <- { "event": "state" | "log" | "stats" | "notify", ... }
 */
export interface ConnContext {
  connId: number;
}

export interface ControlHandlers {
  dispatch: (cmd: Command, ctx: ConnContext) => Promise<Response>;
  onLog: (fn: (appId: string, line: LogLine) => void) => () => void;
  onDisconnect?: (ctx: ConnContext) => void;
}

export class ControlServer {
  private server: net.Server | null = null;
  private subscribers = new Set<net.Socket>();
  private nextConn = 1;

  constructor(
    readonly socketPath: string,
    private readonly h: ControlHandlers,
  ) {}

  get subscriberCount(): number {
    return this.subscribers.size;
  }

  async start(): Promise<void> {
    // macOS limits Unix socket paths to 104 bytes (sun_path); fail with a readable message instead of EINVAL.
    if (Buffer.byteLength(this.socketPath) > 103) throw new Error(`Socket path too long for macOS (${Buffer.byteLength(this.socketPath)} > 103 bytes): ${this.socketPath}`);
    await this.clearStale();
    const server = net.createServer((sock) => this.onConnection(sock));
    const prevUmask = process.umask(0o177); // socket created as 0600
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(this.socketPath, () => resolve());
      });
    } finally {
      process.umask(prevUmask);
    }
    fs.chmodSync(this.socketPath, 0o600);
    this.server = server;
  }

  stop(): void {
    for (const s of this.subscribers) s.destroy();
    this.subscribers.clear();
    this.server?.close();
    this.server = null;
    try {
      fs.unlinkSync(this.socketPath);
    } catch {
      /* gone */
    }
  }

  broadcast(ev: PushEvent): void {
    if (!this.subscribers.size) return;
    const line = JSON.stringify(ev) + '\n';
    for (const s of this.subscribers) if (!s.destroyed) s.write(line);
  }

  /** Remove a leftover socket file, but never steal one that another live instance is serving. */
  private async clearStale(): Promise<void> {
    if (!fs.existsSync(this.socketPath)) return;
    const alive = await new Promise<boolean>((resolve) => {
      const c = net.connect(this.socketPath);
      c.once('connect', () => {
        c.destroy();
        resolve(true);
      });
      c.once('error', () => resolve(false));
    });
    if (alive) throw new Error(`Another Dev Launcher is already serving ${this.socketPath}`);
    fs.unlinkSync(this.socketPath);
  }

  private onConnection(sock: net.Socket): void {
    sock.setEncoding('utf8');
    const ctx: ConnContext = { connId: this.nextConn++ };
    let buf = '';
    const unsubs: (() => void)[] = [];
    const send = (obj: unknown) => {
      if (!sock.destroyed) sock.write(JSON.stringify(obj) + '\n');
    };
    sock.on('data', (chunk: string) => {
      buf += chunk;
      if (buf.length > 4_000_000) return sock.destroy();
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg: { id?: unknown; cmd?: Command; follow?: string; subscribe?: boolean };
        try {
          msg = JSON.parse(line);
        } catch {
          send({ id: null, res: { ok: false, error: 'Invalid JSON' } });
          continue;
        }
        if (msg.subscribe) {
          this.subscribers.add(sock);
          continue;
        }
        if (typeof msg.follow === 'string') {
          const appId = msg.follow;
          unsubs.push(this.h.onLog((id, l) => id === appId && send({ id: msg.id, log: l })));
          continue;
        }
        if (!msg.cmd || typeof msg.cmd.type !== 'string') {
          send({ id: msg.id, res: { ok: false, error: 'Missing cmd' } });
          continue;
        }
        void this.h.dispatch(msg.cmd, ctx).then((res) => send({ id: msg.id, res }));
      }
    });
    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      this.subscribers.delete(sock);
      unsubs.splice(0).forEach((u) => u());
      this.h.onDisconnect?.(ctx);
    };
    sock.on('close', cleanup);
    sock.on('error', cleanup);
  }
}
