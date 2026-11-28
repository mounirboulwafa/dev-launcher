import net from 'node:net';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { Launcher } from '../core/Launcher';
import { ControlServer } from '../core/ControlServer';
import type { Command, PushEvent, Response } from '../core/protocol';

/**
 * Where the core runs.
 *  - embedded: inside this Electron process (apps stop when it quits, unless "stop on quit" is off).
 *  - supervisor: in the LaunchAgent; this UI is a socket client and apps survive it.
 * Events: 'state' (apps, groups), 'log' (appId, line), 'stats' (stats), 'notify' (kind, title, body, appId),
 *         'connection' (connected: boolean) [remote only]
 */
export interface Backend extends EventEmitter {
  readonly mode: 'embedded' | 'supervisor';
  handle(cmd: Command): Promise<Response>;
  close(opts: { stopApps: boolean }): Promise<void>;
}

export class EmbeddedBackend extends EventEmitter implements Backend {
  readonly mode = 'embedded' as const;
  readonly launcher: Launcher;
  private control: ControlServer;

  constructor(opts: { dataDir: string; seedFile?: string; version: string }) {
    super();
    this.launcher = new Launcher({ dataDir: opts.dataDir, seedFile: opts.seedFile, mode: 'embedded', version: opts.version });
    this.control = new ControlServer(path.join(opts.dataDir, 'dl.sock'), {
      dispatch: (cmd, ctx) => this.launcher.handle(cmd, ctx),
      onLog: (fn) => {
        this.launcher.on('log', fn);
        return () => this.launcher.off('log', fn);
      },
      onDisconnect: (ctx) => this.launcher.setSamplingVote(`conn:${ctx.connId}`, false),
    });
    for (const ev of ['state', 'log', 'stats', 'notify']) this.launcher.on(ev, (...a: unknown[]) => this.emit(ev, ...a));
  }

  async start(): Promise<void> {
    try {
      await this.control.start();
    } catch (e) {
      console.error('[control]', (e as Error).message); // CLI won't work, the UI still does
    }
    await this.launcher.init();
  }

  handle(cmd: Command): Promise<Response> {
    return this.launcher.handle(cmd, { connId: 0 });
  }

  async close({ stopApps }: { stopApps: boolean }): Promise<void> {
    this.control.stop();
    this.launcher.dispose();
    if (stopApps) await Promise.race([this.launcher.stopSpawned(), new Promise((r) => setTimeout(r, 8000))]);
    this.launcher.removeAllListeners();
  }
}

export class RemoteBackend extends EventEmitter implements Backend {
  readonly mode = 'supervisor' as const;
  private sock: net.Socket | null = null;
  private nextId = 1;
  private pending = new Map<number, (r: Response) => void>();
  private closed = false;
  private retry: NodeJS.Timeout | null = null;
  connected = false;

  constructor(private readonly socketPath: string) {
    super();
  }

  /** Resolves once connected the first time (rejects if that fails). */
  start(): Promise<void> {
    return new Promise((resolve, reject) => this.connect(resolve, reject));
  }

  private connect(onFirst?: () => void, onFail?: (e: Error) => void): void {
    const sock = net.connect(this.socketPath);
    sock.setEncoding('utf8');
    let buf = '';
    sock.once('connect', () => {
      this.sock = sock;
      this.connected = true;
      sock.write(JSON.stringify({ subscribe: true }) + '\n');
      this.emit('connection', true);
      onFirst?.();
    });
    sock.on('data', (chunk: string) => {
      buf += chunk;
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        let msg: { id?: number; res?: Response } & Partial<PushEvent>;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.res && typeof msg.id === 'number') {
          this.pending.get(msg.id)?.(msg.res);
          this.pending.delete(msg.id);
        } else if (msg.event === 'state') this.emit('state', msg.apps, msg.groups);
        else if (msg.event === 'log') this.emit('log', msg.appId, msg.line);
        else if (msg.event === 'stats') this.emit('stats', msg.stats);
        else if (msg.event === 'notify') this.emit('notify', msg.kind, msg.title, msg.body, msg.appId);
      }
    });
    const onDown = (err?: Error) => {
      if (this.sock === sock) this.sock = null;
      const wasConnected = this.connected;
      this.connected = false;
      for (const [, cb] of this.pending) cb({ ok: false, error: 'Lost connection to the supervisor' });
      this.pending.clear();
      if (onFirst && !wasConnected && onFail) {
        onFail(err ?? new Error('Could not connect to the supervisor'));
        return;
      }
      if (wasConnected) this.emit('connection', false);
      if (!this.closed && !this.retry) {
        // launchd restarts a crashed supervisor; keep trying.
        this.retry = setTimeout(() => {
          this.retry = null;
          this.connect();
        }, 1000);
      }
    };
    sock.once('error', (e) => onDown(e));
    sock.once('close', () => onDown());
  }

  handle(cmd: Command): Promise<Response> {
    if (!this.sock || !this.connected) return Promise.resolve({ ok: false, error: 'Supervisor not reachable (reconnecting…)' });
    const id = this.nextId++;
    return new Promise((resolve) => {
      this.pending.set(id, resolve);
      this.sock!.write(JSON.stringify({ id, cmd }) + '\n');
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.retry) clearTimeout(this.retry);
    this.sock?.destroy();
    this.sock = null;
  }
}
