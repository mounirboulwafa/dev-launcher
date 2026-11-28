import fs from 'node:fs';
import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import type { AppConfig, AppSnapshot, AppStatus, PortHolder, PortHolderOnPort } from './types';
import { nextState, type LifecycleEvent } from './stateMachine';
import { buildChildEnv, expandTemplate, healthUrlFor, openUrlFor, parseEnvFile } from './template';
import type { LogStore } from './LogStore';
import {
  canBind,
  cwdsOf,
  findFreePort,
  groupAlive,
  isAlive,
  killTargetsFor,
  listenersOfGroup,
  portListeners,
  signalGroup,
  terminate,
} from './PortUtils';

export interface ManagerDeps {
  logs: LogStore;
  /** Ports other registered apps use, so a fallback never steals one. */
  reservedPorts: () => Set<number>;
  /** Secret env vars (from Keychain in Phase 2). Values never leave the core. */
  secretEnv?: (app: AppConfig) => Promise<Record<string, string>>;
  /** Base environment for children (defaults to process.env). */
  baseEnv?: NodeJS.ProcessEnv;
  shell?: string;
}

const STOP_GRACE_MS = 5000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function httpAnswers(url: string, timeoutMs = 2000): Promise<boolean> {
  try {
    // Any HTTP response (even 404/403) means a server is up and talking.
    await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'manual' });
    return true;
  } catch {
    return false;
  }
}

export function cwdMatches(processCwd: string | undefined, appCwd: string): boolean {
  if (!processCwd || !appCwd) return false;
  const a = appCwd.replace(/\/+$/, '');
  return processCwd === a || processCwd.startsWith(a + '/');
}

export function describeHolders(holders: PortHolder[]): string {
  return holders.map((h) => `${h.command} (pid ${h.pid})`).join(', ') || 'another process';
}

/**
 * Owns one app's process and lifecycle. Emits:
 *  - 'change' (AppSnapshot)       on any state/message change
 *  - 'crash'  (AppSnapshot)       when the app died without being asked to
 *  - 'notice' (string)            for things worth a notification (port fallback)
 */
export class ProcessManager extends EventEmitter {
  status: AppStatus = 'stopped';
  private child: ChildProcess | null = null;
  private pgid: number | null = null;
  private adoptedPid: number | null = null;
  private activePort: number | null = null;
  private message: string | null = null;
  private notice: string | null = null;
  private holders: PortHolder[] = [];
  private strays: PortHolderOnPort[] = [];
  private startedAt: number | null = null;
  private generation = 0;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    public app: AppConfig,
    private readonly deps: ManagerDeps,
  ) {
    super();
  }

  // ---------- public API (serialized) ----------

  start(): Promise<void> {
    return this.enqueue(() => this.doStart());
  }

  stop(): Promise<void> {
    return this.enqueue(() => this.doStop());
  }

  restart(): Promise<void> {
    return this.enqueue(async () => {
      await this.doStop();
      await this.doStart();
    });
  }

  /** Clear an error / port-in-use card back to stopped. */
  dismiss(): Promise<void> {
    return this.enqueue(async () => {
      if (!this.hasLiveProcess()) this.transition('DISMISS');
    });
  }

  /** Take control of an already-running instance (found via port + cwd match). */
  adopt(pid: number, port: number): Promise<void> {
    return this.enqueue(async () => {
      if (this.status !== 'stopped' && this.status !== 'port-in-use' && this.status !== 'error') return;
      if (this.hasLiveProcess()) return;
      await this.adoptNow(pid, port);
    });
  }

  /** Info about a foreign process holding our port while we're stopped. */
  setForeignHolders(holders: PortHolder[]): void {
    if (this.status !== 'stopped') return;
    const same =
      holders.length === this.holders.length && holders.every((h, i) => h.pid === this.holders[i]?.pid);
    if (same) return;
    this.holders = holders;
    this.emitChange();
  }

  setStrays(strays: PortHolderOnPort[]): void {
    const key = (l: PortHolderOnPort[]) => l.map((h) => `${h.pid}:${h.port}`).join(',');
    if (key(strays) === key(this.strays)) return;
    this.strays = strays;
    this.emitChange();
  }

  /**
   * Re-verify the real state (after wake from sleep). A process that vanished without an exit event
   * is treated as a crash, so auto-restart applies.
   */
  recheck(): Promise<void> {
    return this.enqueue(async () => {
      if (this.status !== 'running' && this.status !== 'starting') return;
      if (this.hasLiveProcess()) {
        // Liveness is fine; the monitor loop picks up health changes on its next tick.
        return;
      }
      this.generation++;
      if (this.adoptedPid !== null) {
        this.deps.logs.system(this.app.id, `Adopted process ${this.adoptedPid} is gone (checked after wake)`);
        this.adoptedPid = null;
        this.activePort = null;
        this.transition('GONE');
        return;
      }
      this.child = null;
      this.pgid = null;
      this.activePort = null;
      this.message = 'Process disappeared (found after wake from sleep).';
      this.deps.logs.system(this.app.id, this.message);
      this.transition('EXIT');
      this.emit('crash', this.snapshot());
    });
  }

  /** Non-error info line on the card (e.g. pending auto-restart). */
  setNotice(text: string | null): void {
    if (this.notice === text) return;
    this.notice = text;
    this.emitChange();
  }

  updateConfig(app: AppConfig): void {
    this.app = app;
    this.emitChange();
  }

  /** True if this launcher spawned the current process (as opposed to adopting it). */
  get spawnedByUs(): boolean {
    return this.pgid !== null && groupAlive(this.pgid);
  }

  get pid(): number | null {
    return this.pgid ?? this.adoptedPid;
  }

  get port(): number | null {
    return this.activePort;
  }

  get currentHolders(): PortHolder[] {
    return this.holders;
  }

  snapshot(): AppSnapshot {
    const port = this.activePort ?? this.app.port;
    const showLines = this.status === 'error' || this.status === 'port-in-use';
    return {
      id: this.app.id,
      name: this.app.name,
      status: this.status,
      port: this.app.port,
      activePort: this.activePort,
      pid: this.pid,
      adopted: this.adoptedPid !== null,
      message: this.message,
      notice: this.notice,
      holders: this.holders,
      startedAt: this.startedAt,
      strays: this.status === 'stopped' || this.status === 'port-in-use' ? this.strays : [],
      lastLines: showLines ? this.deps.logs.tail(this.app.id, 8).map((l) => l.text) : [],
      url: openUrlFor(this.app, port),
      cwd: this.app.cwd,
      hasMcp: !!this.app.mcp,
    };
  }

  // ---------- internals ----------

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private transition(event: LifecycleEvent): boolean {
    const next = nextState(this.status, event);
    if (!next) return false;
    this.status = next;
    this.emitChange();
    return true;
  }

  private emitChange(): void {
    this.emit('change', this.snapshot());
  }

  private hasLiveProcess(): boolean {
    if (this.pgid !== null && groupAlive(this.pgid)) return true;
    if (this.adoptedPid !== null && isAlive(this.adoptedPid)) return true;
    return false;
  }

  private fail(message: string): void {
    this.message = message;
    this.deps.logs.system(this.app.id, message);
    this.transition('ERROR');
  }

  private async doStart(): Promise<void> {
    if (this.status === 'starting' || this.status === 'running' || this.status === 'stopping') return;
    if (this.hasLiveProcess()) await this.doStop(); // e.g. error state with a hung process

    const app = this.app;
    this.message = null;
    this.notice = null;
    this.holders = [];

    let isDir = false;
    try {
      isDir = fs.statSync(app.cwd).isDirectory();
    } catch {
      /* missing */
    }
    if (!isDir) return this.fail(`Folder not found: ${app.cwd}`);

    // ---- resolve port ----
    let port = app.port;
    let holders = await portListeners(port);
    if (!holders.length && !(await canBind(port))) holders = [{ pid: 0, command: 'unknown process' }];
    if (holders.length) {
      const cwds = await cwdsOf(holders.map((h) => h.pid).filter(Boolean));
      holders = holders.map((h) => ({ ...h, cwd: cwds.get(h.pid) }));
      const mine = holders.find((h) => cwdMatches(h.cwd, app.cwd));
      if (mine) {
        // It's already running (terminal, previous session). Take it over instead of starting a second copy.
        await this.adoptNow(mine.pid, port);
        return;
      }
      if (app.portPolicy === 'fixed') {
        this.holders = holders;
        this.message = `Port ${port} is in use by ${describeHolders(holders)}`;
        this.deps.logs.system(app.id, this.message);
        this.transition('PORT_CONFLICT');
        return;
      }
      const reserved = this.deps.reservedPorts();
      port = await findFreePort(port + 1, reserved);
      this.notice = `Port ${app.port} is taken by ${describeHolders(holders)}; started on ${port} instead.`;
      this.deps.logs.system(app.id, this.notice);
      this.emit('notice', this.notice);
    }

    // ---- build env ----
    let fileEnv: Record<string, string> = {};
    if (app.envFile) {
      try {
        fileEnv = parseEnvFile(fs.readFileSync(app.envFile, 'utf8'));
      } catch {
        return this.fail(`Env file not readable: ${app.envFile}`);
      }
    }
    let secrets: Record<string, string> = {};
    try {
      secrets = (await this.deps.secretEnv?.(app)) ?? {};
    } catch (e) {
      return this.fail(`Could not read secrets: ${(e as Error).message}`);
    }
    this.deps.logs.setSecrets(app.id, Object.values(secrets));
    const env = buildChildEnv(this.deps.baseEnv ?? process.env, { env: { ...fileEnv, ...app.env } }, port, secrets);
    const command = expandTemplate(app.command, { port });

    // ---- spawn ----
    const shell = this.deps.shell ?? '/bin/zsh';
    this.deps.logs.system(app.id, `$ ${command}   (PORT=${port}, cwd ${app.cwd})`);
    let child: ChildProcess;
    try {
      child = spawn(shell, ['-lc', command], {
        cwd: app.cwd,
        env,
        detached: true, // own process group, so we can kill the whole tree
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      return this.fail(`Could not start: ${(e as Error).message}`);
    }
    if (!child.pid) {
      return this.fail(`Could not start ${shell}`);
    }

    const gen = ++this.generation;
    this.child = child;
    this.pgid = child.pid;
    this.adoptedPid = null;
    this.activePort = port;
    this.startedAt = Date.now();
    child.stdout?.setEncoding('utf8').on('data', (d: string) => this.deps.logs.write(app.id, 'stdout', d));
    child.stderr?.setEncoding('utf8').on('data', (d: string) => this.deps.logs.write(app.id, 'stderr', d));
    child.on('error', (err) => this.deps.logs.system(app.id, `Process error: ${err.message}`));
    child.on('exit', (code, signal) => this.onExit(gen, code, signal));

    this.transition('START');
    void this.monitor(gen, Date.now() + (app.healthTimeoutSec ?? 60) * 1000);
  }

  private async adoptNow(pid: number, port: number): Promise<void> {
    this.adoptedPid = pid;
    this.activePort = port;
    this.startedAt = null;
    this.message = null;
    this.notice = port !== this.app.port ? `Running on port ${port} (preferred ${this.app.port} was taken)` : null;
    this.deps.logs.system(this.app.id, `Already running (pid ${pid} on port ${port}); adopted instead of starting a second copy`);
    const gen = ++this.generation;
    this.transition('ADOPT');
    void this.monitor(gen, 0);
  }

  private onExit(gen: number, code: number | null, signal: NodeJS.Signals | null): void {
    const id = this.app.id;
    this.deps.logs.flush(id);
    this.deps.logs.system(id, `Process exited (${signal ? `signal ${signal}` : `code ${code}`})`);
    if (gen !== this.generation) return;
    this.child = null;
    if (this.status === 'stopping') return; // doStop finishes the transition

    // Leader died; kill any orphans in the group so the port is released.
    const pgid = this.pgid;
    if (pgid !== null && groupAlive(pgid)) {
      signalGroup(pgid, 'SIGTERM');
      setTimeout(() => groupAlive(pgid) && signalGroup(pgid, 'SIGKILL'), STOP_GRACE_MS).unref();
    }
    this.pgid = null;
    this.activePort = null;

    const tail = this.deps.logs.tail(id, 20).map((l) => l.text);
    const notFound = tail.find((l) => /command not found|no such file or directory/i.test(l));
    if (code === 127 || notFound) {
      this.message = `Command not found${notFound ? `: ${notFound.replace(/^.*?:\s*/, '')}` : ''}. Check the command and that the tool is on your login-shell PATH.`;
    } else if (this.status === 'starting') {
      this.message = `Crashed during startup (${signal ? signal : `exit code ${code}`}). See the last log lines below.`;
    } else {
      this.message = `Exited unexpectedly (${signal ? signal : `exit code ${code}`}).`;
    }
    const wasRunningish = this.status === 'running' || this.status === 'starting';
    this.transition('EXIT');
    if (wasRunningish) this.emit('crash', this.snapshot());
  }

  /** Health / liveness loop; exits when the generation changes. */
  private async monitor(gen: number, startDeadline: number): Promise<void> {
    let failures = 0;
    while (gen === this.generation) {
      const status = this.status;
      if (status !== 'starting' && status !== 'running' && status !== 'error') return;

      if (this.adoptedPid !== null && !isAlive(this.adoptedPid)) {
        this.deps.logs.system(this.app.id, `Adopted process ${this.adoptedPid} is gone`);
        this.adoptedPid = null;
        this.activePort = null;
        this.message = null;
        this.transition('GONE');
        return;
      }
      if (status === 'error' && !this.hasLiveProcess()) return;

      const port = this.activePort ?? this.app.port;
      const ok = await httpAnswers(healthUrlFor(this.app, port));
      if (gen !== this.generation) return;

      if (ok) {
        failures = 0;
        if (this.status !== 'running') {
          this.message = null;
          this.transition('HEALTHY');
        }
      } else if (this.status === 'starting' && Date.now() > startDeadline) {
        this.message = await this.explainNoHealth(port);
        this.deps.logs.system(this.app.id, this.message);
        this.transition('UNHEALTHY');
      } else if (this.status === 'running' && ++failures >= 3) {
        this.message = `Stopped responding at ${healthUrlFor(this.app, port)}.`;
        this.transition('UNHEALTHY');
      }
      await sleep(this.status === 'starting' ? 500 : 3000);
    }
  }

  private async explainNoHealth(port: number): Promise<string> {
    const url = healthUrlFor(this.app, port);
    const secs = this.app.healthTimeoutSec ?? 60;
    if (this.pgid !== null) {
      const listening = (await listenersOfGroup(this.pgid)).filter((p) => p !== port);
      if (listening.length) {
        return `No response on port ${port} after ${secs}s, but the app is listening on ${listening.join(', ')}. It probably ignores PORT; add the right flag with {port} to the command.`;
      }
    }
    return `No response from ${url} after ${secs}s. The process is still running; check the logs.`;
  }

  private async doStop(): Promise<void> {
    const id = this.app.id;
    if (this.status === 'stopping') return;
    if (!this.hasLiveProcess()) {
      this.pgid = null;
      this.adoptedPid = null;
      this.activePort = null;
      this.child = null;
      this.generation++;
      if (this.status !== 'stopped') {
        // Nothing alive to kill: just settle the card.
        this.message = null;
        this.status = 'stopped';
        this.emitChange();
      }
      return;
    }

    const port = this.activePort;
    this.generation++; // cancel monitors
    this.transition('STOP');
    this.deps.logs.system(id, 'Stopping…');

    if (this.pgid !== null) {
      const pgid = this.pgid;
      const exited = this.child ? new Promise<void>((r) => this.child!.once('exit', () => r())) : Promise.resolve();
      signalGroup(pgid, 'SIGTERM');
      const deadline = Date.now() + STOP_GRACE_MS;
      while (groupAlive(pgid) && Date.now() < deadline) await sleep(100);
      if (groupAlive(pgid)) {
        this.deps.logs.system(id, 'Still alive after 5s; sending SIGKILL');
        signalGroup(pgid, 'SIGKILL');
      }
      await Promise.race([exited, sleep(1000)]);
    } else if (this.adoptedPid !== null) {
      await terminate(await killTargetsFor(this.adoptedPid), STOP_GRACE_MS);
    }

    // Safety net: anything of ours that escaped the group but still holds the port.
    if (port) {
      const left = await portListeners(port);
      if (left.length) {
        const cwds = await cwdsOf(left.map((h) => h.pid));
        const ours = left.filter((h) => cwdMatches(cwds.get(h.pid), this.app.cwd)).map((h) => h.pid);
        if (ours.length) await terminate(ours, 2000);
      }
    }

    this.child = null;
    this.pgid = null;
    this.adoptedPid = null;
    this.activePort = null;
    this.startedAt = null;
    this.message = null;
    this.notice = null;
    this.deps.logs.system(id, 'Stopped');
    this.transition('STOPPED');
  }
}
