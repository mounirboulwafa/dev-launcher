import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { JsonFile, RegistryStore } from './RegistryStore';
import { LogStore } from './LogStore';
import { ProcessManager, cwdMatches } from './ProcessManager';
import { allListeners, cwdsOf, findFreePort, isPortFree, killTargetsFor, terminate, validatePort } from './PortUtils';
import type { AppConfig, AppSnapshot, AppStatus, GroupConfig, PortHolderOnPort, ProjectSummary, Settings } from './types';
import { DEFAULT_SETTINGS } from './types';
import type { Command, Response, RunAction } from './protocol';
import { SecretsStore, validateSecretKey } from './SecretsStore';
import { RestartTracker } from './RestartPolicy';
import { sampleAll, treeUsage, type ResourceUsage } from './ResourceSampler';
import { checkDrift, configSnippets, planConfigEdit, applyConfigEdit, resolvedMcp, testConnection, type ClientId, type ConfigEditPlan } from './McpTools';
import { detectProject } from './ProjectDetector';
import { RotatingLog } from './RotatingLog';
import { isErrorLine, stripAnsi } from './ansi';
import { projectInfo, type ProjectInfo } from './ProjectStatus';
import { HostProxy, probeProxy, type ProxyRoute } from './Proxy';
import { spawn } from 'node:child_process';
import * as host from './HostActions';
import { iconDataUrl, findIcon } from './icons';
import type { ConnContext } from './ControlServer';
import crypto from 'node:crypto';
import type { LogLine } from './LogStore';
import { parseEnvFile } from './template';

export interface LauncherOptions {
  dataDir: string;
  shell?: string;
  seedFile?: string;
  secrets?: SecretsStore;
  /** 'supervisor' when running inside the LaunchAgent. */
  mode?: 'embedded' | 'supervisor';
  version?: string;
}

const IDLE_CHECK_MS = 15_000;
const WAKE_TICK_MS = 10_000;

const EPHEMERAL_PORT_START = 49152;

interface RuntimeState {
  lastKnown: Record<string, { pid: number; port: number }>;
}

export type NoticeKind = 'crash' | 'restart' | 'giveUp' | 'port' | 'drift';

/**
 * The launcher core: registry + one ProcessManager per app + logs, secrets, restarts, groups, stats, MCP.
 * Electron-free so it can move into the LaunchAgent supervisor unchanged.
 *
 * Events:
 *  'state'  (AppSnapshot[], GroupConfig[])
 *  'log'    (appId, LogLine)
 *  'stats'  (Record<appId, ResourceUsage>)
 *  'notify' (kind: NoticeKind, title, body, appId)
 */
export class Launcher extends EventEmitter {
  readonly registry: RegistryStore;
  readonly logs = new LogStore(5000);
  readonly settings: JsonFile<Settings>;
  readonly secrets: SecretsStore;
  private readonly runtime: JsonFile<RuntimeState>;
  private managers = new Map<string, ProcessManager>();
  private trackers = new Map<string, RestartTracker>();
  private restartTimers = new Map<string, NodeJS.Timeout>();
  private restartInfo = new Map<string, string>();
  private lastStatus = new Map<string, AppStatus>();
  private driftSummary = new Map<string, 'match' | 'drift' | 'missing' | null>();
  private stats: Record<string, ResourceUsage> = {};
  private detectTimer: NodeJS.Timeout | null = null;
  private driftTimer: NodeJS.Timeout | null = null;
  private sampleTimer: NodeJS.Timeout | null = null;
  private stateTimer: NodeJS.Timeout | null = null;
  private diskLogs = new Map<string, RotatingLog>();
  private projects = new Map<string, ProjectSummary>();
  private projectTimer: NodeJS.Timeout | null = null;
  private installing = new Set<string>();
  readonly proxy: HostProxy;
  private proxyError: string | null = null;
  private port80Active = false;
  private lastActivity = new Map<string, number>();
  private lazyStarted = new Set<string>();
  private idleTimer: NodeJS.Timeout | null = null;
  private wakeTimer: NodeJS.Timeout | null = null;
  private samplingVotes = new Set<string>();
  private mcpPlans = new Map<string, { id: string; plan: ConfigEditPlan; at: number }>();
  private iconCache = new Map<string, string | null>();
  readonly startedAt = Date.now();

  constructor(private readonly opts: LauncherOptions) {
    super();
    this.secrets = opts.secrets ?? new SecretsStore();
    this.registry = new RegistryStore(path.join(opts.dataDir, 'apps.json'), opts.seedFile);
    const saved = new JsonFile<Settings>(path.join(opts.dataDir, 'settings.json'), DEFAULT_SETTINGS);
    // Deep-merge nested defaults added in later versions.
    saved.set({
      notifications: { ...DEFAULT_SETTINGS.notifications, ...(saved.get().notifications ?? {}) },
      proxy: { ...DEFAULT_SETTINGS.proxy, ...(saved.get().proxy ?? {}) },
      logs: { ...DEFAULT_SETTINGS.logs, ...(saved.get().logs ?? {}) },
    });
    this.settings = saved;
    this.runtime = new JsonFile<RuntimeState>(path.join(opts.dataDir, 'state.json'), { lastKnown: {} });
    this.logs.on('line', (appId: string, line: LogLine) => {
      this.diskLog(appId).write(line); // already redacted by LogStore
      this.emit('log', appId, line);
    });
    this.proxy = new HostProxy({
      routes: () => this.proxyRoutes(),
      onRequest: (id) => this.lastActivity.set(id, Date.now()),
      onMiss: (id) => this.lazyStartOnRequest(id),
    });
    this.syncManagers();
    this.registry.on('change', () => {
      this.syncManagers();
      void this.refreshDrift();
    });
  }

  /** Adopt anything already running, auto-start apps, then keep watching ports and MCP configs. */
  async init(): Promise<void> {
    await this.detect();
    for (const m of this.managers.values()) if (m.app.autoStart && m.status === 'stopped') void m.start();
    this.detectTimer = setInterval(() => void this.detect(), 5000);
    this.detectTimer.unref?.();
    await this.refreshDrift(true);
    this.driftTimer = setInterval(() => void this.refreshDrift(), 60_000);
    this.driftTimer.unref?.();
    await this.applyProxySettings();
    void this.refreshProjects();
    this.projectTimer = setInterval(() => void this.refreshProjects(), 30_000);
    this.projectTimer.unref?.();
    this.idleTimer = setInterval(() => void this.checkIdle(), IDLE_CHECK_MS);
    this.idleTimer.unref?.();
    // Wake-from-sleep detection that works without Electron: timers don't run while asleep,
    // so a tick that arrives much later than scheduled means the Mac slept.
    let lastTick = Date.now();
    this.wakeTimer = setInterval(() => {
      const now = Date.now();
      if (now - lastTick > WAKE_TICK_MS * 4) {
        void this.recheck();
      }
      lastTick = now;
    }, WAKE_TICK_MS);
    this.wakeTimer.unref?.();
  }

  dispose(): void {
    if (this.detectTimer) clearInterval(this.detectTimer);
    if (this.driftTimer) clearInterval(this.driftTimer);
    if (this.projectTimer) clearInterval(this.projectTimer);
    if (this.idleTimer) clearInterval(this.idleTimer);
    if (this.wakeTimer) clearInterval(this.wakeTimer);
    this.setSampling(false);
    for (const t of this.restartTimers.values()) clearTimeout(t);
    for (const l of this.diskLogs.values()) l.flush();
    void this.proxy.stop();
  }

  // ---------- persisted logs ----------

  get logsDir(): string {
    return path.join(this.opts.dataDir, 'logs');
  }

  diskLog(appId: string): RotatingLog {
    let l = this.diskLogs.get(appId);
    if (!l) {
      const { files, sizeMb } = this.settings.get().logs;
      l = new RotatingLog(path.join(this.logsDir, appId), appId, sizeMb * 1024 * 1024, files);
      this.diskLogs.set(appId, l);
    }
    return l;
  }

  private applyLogSettings(): void {
    const { files, sizeMb } = this.settings.get().logs;
    for (const l of this.diskLogs.values()) l.configure(sizeMb * 1024 * 1024, files);
  }

  // ---------- project awareness ----------

  private summarize(info: ProjectInfo): ProjectSummary {
    return {
      branch: info.git?.branch ?? null,
      isGit: !!info.git,
      dirty: info.git?.dirty ?? 0,
      ahead: info.git?.ahead,
      needsInstall: info.needsInstall,
      installReason: info.installReason,
      installCommand: info.installCommand,
      nodeRequired: info.node.required,
      nodeActual: info.node.actual,
      nodeOk: info.node.ok,
      nodeNote: info.node.note,
    };
  }

  async refreshProject(id: string): Promise<ProjectSummary | null> {
    const app = this.registry.get(id);
    if (!app) return null;
    const summary = this.summarize(await projectInfo(app.cwd));
    const prev = this.projects.get(id);
    this.projects.set(id, summary);
    if (JSON.stringify(prev) !== JSON.stringify(summary)) this.scheduleState();
    return summary;
  }

  async refreshProjects(): Promise<void> {
    await Promise.all(this.registry.apps().map((a) => this.refreshProject(a.id)));
  }

  private runInstall(id: string): void {
    const app = this.manager(id).app;
    const summary = this.projects.get(id);
    const cmd = summary?.installCommand;
    if (!cmd) throw new Error(`No package manager found in ${app.cwd}`);
    if (this.installing.has(id)) throw new Error('Install already running');
    this.installing.add(id);
    this.scheduleState();
    this.logs.system(id, `$ ${cmd}   (cwd ${app.cwd})`);
    const child = spawn(this.opts.shell ?? '/bin/zsh', ['-lc', cmd], { cwd: app.cwd, env: { ...process.env, FORCE_COLOR: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.setEncoding('utf8').on('data', (d: string) => this.logs.write(id, 'stdout', d));
    child.stderr.setEncoding('utf8').on('data', (d: string) => this.logs.write(id, 'stderr', d));
    const done = (msg: string) => {
      this.logs.flush(id);
      this.logs.system(id, msg);
      this.installing.delete(id);
      void this.refreshProject(id);
      this.scheduleState();
    };
    child.on('error', (e) => done(`Install failed to start: ${e.message}`));
    child.on('exit', (code) => done(code === 0 ? 'Install finished' : `Install exited with code ${code}`));
  }

  // ---------- hostname proxy ----------

  private proxyRoutes(): ProxyRoute[] {
    return this.registry.apps().map((a) => {
      const m = this.managers.get(a.id)!;
      return {
        appId: a.id,
        name: a.name,
        hostname: (a.hostname || `${a.id}.localhost`).toLowerCase(),
        port: m.status === 'running' ? (m.port ?? a.port) : null,
        status: m.status,
        message: m.snapshot().message,
      };
    });
  }

  proxyUrlFor(app: AppConfig): string | null {
    if (!this.proxy.port) return null;
    const host = (app.hostname || `${app.id}.localhost`).toLowerCase();
    return `http://${host}${this.port80Active ? '' : `:${this.proxy.port}`}`;
  }

  /** (Re)start or stop the proxy to match settings; verifies the optional port-80 redirect. */
  async applyProxySettings(): Promise<void> {
    const { enabled, port, port80 } = this.settings.get().proxy;
    this.proxyError = null;
    if (!enabled) {
      await this.proxy.stop();
    } else if (this.proxy.port !== port) {
      try {
        await this.proxy.start(port);
      } catch (e) {
        this.proxyError = `Proxy could not listen on 127.0.0.1:${port}: ${(e as Error).message}`;
        this.notify('port', 'Hostname proxy not running', this.proxyError, '');
      }
    }
    this.port80Active = !!(enabled && port80 && this.proxy.port && (await probeProxy(80)));
    this.scheduleState();
  }

  proxyStatus(): { running: boolean; port: number | null; error: string | null; port80Active: boolean } {
    return { running: !!this.proxy.port, port: this.proxy.port, error: this.proxyError, port80Active: this.port80Active };
  }

  snapshot(): AppSnapshot[] {
    return this.registry.apps().map((a) => {
      const m = this.managers.get(a.id)!;
      const snap = m.snapshot();
      const mcp = resolvedMcp(a, m.port ?? a.port);
      return {
        ...snap,
        mcpTransport: mcp?.transport ?? null,
        mcpEndpoint: mcp ? (mcp.transport === 'http' ? (mcp.url ?? null) : [mcp.command, ...(mcp.args ?? [])].join(' ')) : null,
        mcpDrift: this.driftSummary.get(a.id) ?? null,
        restartInfo: this.restartInfo.get(a.id) ?? null,
        directUrl: snap.url,
        proxyUrl: this.proxyUrlFor(a),
        url: this.proxyUrlFor(a) ?? snap.url,
        project: this.projects.get(a.id) ?? null,
        installing: this.installing.has(a.id),
        lazyStart: !!a.lazyStart,
        idleStopIn: this.idleStopIn(a, m.status),
      };
    });
  }

  manager(id: string): ProcessManager {
    const m = this.managers.get(id);
    if (!m) throw new Error(`Unknown app "${id}"`);
    return m;
  }

  private syncManagers(): void {
    const apps = this.registry.apps();
    const ids = new Set(apps.map((a) => a.id));
    for (const [id, m] of this.managers) {
      if (!ids.has(id)) {
        this.cancelRestart(id);
        void m.stop();
        m.removeAllListeners();
        this.managers.delete(id);
      }
    }
    for (const app of apps) {
      const existing = this.managers.get(app.id);
      if (existing) existing.updateConfig(app);
      else this.managers.set(app.id, this.createManager(app));
    }
    this.scheduleState();
  }

  private createManager(app: AppConfig): ProcessManager {
    const id = app.id;
    const tracker = new RestartTracker();
    this.trackers.set(id, tracker);
    const m = new ProcessManager(app, {
      logs: this.logs,
      reservedPorts: () => this.reservedPorts(id),
      secretEnv: (a) => this.secrets.env(a.id, a.secretKeys),
    });
    m.on('change', () => {
      const prev = this.lastStatus.get(id);
      if (m.status === 'running' && prev !== 'running') tracker.noteStarted();
      this.lastStatus.set(id, m.status);
      this.rememberPid(m);
      this.scheduleState();
    });
    m.on('crash', () => this.onCrash(m));
    m.on('notice', (text: string) => this.notify('port', `${m.app.name}: port changed`, text, id));
    return m;
  }

  // ---------- auto-restart ----------

  private onCrash(m: ProcessManager): void {
    const id = m.app.id;
    const tracker = this.trackers.get(id)!;
    const decision = tracker.onCrash(m.app.autoRestart);
    const why = m.snapshot().message ?? 'crashed';
    if (decision.action === 'none') {
      this.notify('crash', `${m.app.name} crashed`, why, id);
    } else if (decision.action === 'give-up') {
      this.restartInfo.delete(id);
      this.logs.system(id, `Auto-restart gave up after ${decision.attempts} attempts`);
      this.notify('giveUp', `${m.app.name} keeps crashing`, `Gave up after ${decision.attempts} restarts. ${why}`, id);
      this.scheduleState();
    } else {
      const secs = Math.round(decision.delay / 100) / 10;
      const info = `Restarting in ${secs}s (attempt ${decision.attempt} of ${m.app.autoRestart.maxRetries})`;
      this.restartInfo.set(id, info);
      this.logs.system(id, info);
      if (decision.attempt === 1) this.notify('crash', `${m.app.name} crashed`, `${why} Restarting…`, id);
      this.scheduleState();
      this.restartTimers.set(
        id,
        setTimeout(async () => {
          this.restartTimers.delete(id);
          this.restartInfo.delete(id);
          if (m.status !== 'error') return; // user did something meanwhile
          await m.start();
          if (decision.attempt > 0) this.notify('restart', `${m.app.name} restarted`, `Attempt ${decision.attempt}`, id);
          this.scheduleState();
        }, decision.delay),
      );
    }
  }

  /** A manual action always cancels a pending auto-restart and resets the crash count. */
  private cancelRestart(id: string): void {
    const t = this.restartTimers.get(id);
    if (t) clearTimeout(t);
    this.restartTimers.delete(id);
    this.restartInfo.delete(id);
    this.trackers.get(id)?.reset();
  }

  private notify(kind: NoticeKind, title: string, body: string, appId: string): void {
    this.emit('notify', kind, title, body, appId);
  }

  // ---------- state ----------

  /** Coalesce bursts of changes into one 'state' event. */
  private scheduleState(): void {
    if (this.stateTimer) return;
    this.stateTimer = setTimeout(() => {
      this.stateTimer = null;
      this.emit('state', this.snapshot(), this.registry.groups());
    }, 30);
  }

  private reservedPorts(exceptId: string): Set<number> {
    const set = new Set<number>();
    for (const m of this.managers.values()) {
      if (m.app.id === exceptId) continue;
      set.add(m.app.port);
      if (m.port) set.add(m.port);
    }
    return set;
  }

  private rememberPid(m: ProcessManager): void {
    const cur = this.runtime.get().lastKnown;
    const entry = m.status === 'running' && m.pid && m.port ? { pid: m.pid, port: m.port } : undefined;
    const prev = cur[m.app.id];
    if (prev?.pid === entry?.pid && prev?.port === entry?.port) return;
    const next = { ...cur };
    if (entry) next[m.app.id] = entry;
    else delete next[m.app.id];
    this.runtime.set({ lastKnown: next });
  }

  // ---------- detection / adoption / wake ----------

  /**
   * Find apps that are already running (started from a terminal or a previous session) and adopt them;
   * note foreign processes sitting on our ports.
   */
  async detect(): Promise<void> {
    const idle = [...this.managers.values()].filter((m) => m.status === 'stopped' || m.status === 'port-in-use');
    if (!idle.length) return;
    const listeners = await allListeners();
    const lastKnown = this.runtime.get().lastKnown;
    const allPids = new Set<number>();
    for (const hs of listeners.values()) for (const h of hs) allPids.add(h.pid);
    const cwds = await cwdsOf([...allPids]);
    const claimed = new Set([...this.managers.values()].filter((m) => m.pid).map((m) => m.pid as number));

    for (const m of idle) {
      // 1) Our configured / last-known port with a process from our folder: adopt automatically.
      const candidates = [m.app.port, lastKnown[m.app.id]?.port].filter((p): p is number => !!p);
      let adopted = false;
      for (const port of candidates) {
        const mine = (listeners.get(port) ?? []).find((h) => cwdMatches(cwds.get(h.pid), m.app.cwd) && !claimed.has(h.pid));
        if (mine) {
          await m.adopt(mine.pid, port);
          claimed.add(mine.pid);
          adopted = true;
          break;
        }
      }
      if (adopted) continue;

      // 2) A process from our folder on some other port: only offer it (could be e.g. an MCP helper server).
      const strays: PortHolderOnPort[] = [];
      for (const [port, hs] of listeners) {
        // Ports >= 49152 are macOS ephemeral ports: helpers that bound port 0 (e.g. an MCP server's
        // private render server), never a dev server someone would browse to.
        if (candidates.includes(port) || port >= EPHEMERAL_PORT_START) continue;
        for (const h of hs) {
          if (!claimed.has(h.pid) && cwdMatches(cwds.get(h.pid), m.app.cwd)) strays.push({ ...h, port, cwd: cwds.get(h.pid) });
        }
      }
      m.setStrays(strays);

      // 3) Foreign process on our port.
      if (m.status === 'stopped') {
        m.setForeignHolders(
          (listeners.get(m.app.port) ?? []).map((h) => {
            const cwd = cwds.get(h.pid);
            const other = [...this.managers.values()].find((o) => o !== m && cwdMatches(cwd, o.app.cwd));
            return { ...h, cwd, appName: other?.app.name };
          }),
        );
      }
    }
  }

  /** After sleep: reconcile every app with reality (crash handling and auto-restart follow from that). */
  async recheck(): Promise<void> {
    await Promise.all([...this.managers.values()].map((m) => m.recheck()));
    await this.detect();
  }

  /** Stop what we spawned (used on quit). Adopted processes are left alone. */
  async stopSpawned(): Promise<void> {
    for (const id of this.restartTimers.keys()) this.cancelRestart(id);
    await Promise.all([...this.managers.values()].filter((m) => m.spawnedByUs).map((m) => m.stop()));
  }

  // ---------- resource sampling ----------

  /** Sample CPU/mem every ~2.5s while someone is looking (window or tray menu visible). */
  /** Sampling runs while at least one client (window, tray, a socket UI) wants it. */
  setSamplingVote(key: string, on: boolean): void {
    if (on) this.samplingVotes.add(key);
    else this.samplingVotes.delete(key);
    this.setSampling(this.samplingVotes.size > 0);
  }

  setSampling(on: boolean): void {
    if (on && !this.sampleTimer) {
      void this.sample();
      this.sampleTimer = setInterval(() => void this.sample(), 2500);
      this.sampleTimer.unref?.();
    } else if (!on && this.sampleTimer) {
      clearInterval(this.sampleTimer);
      this.sampleTimer = null;
    }
  }

  async sample(): Promise<Record<string, ResourceUsage>> {
    const rows = await sampleAll();
    const out: Record<string, ResourceUsage> = {};
    for (const m of this.managers.values()) {
      if (!m.pid || (m.status !== 'running' && m.status !== 'starting' && m.status !== 'error')) continue;
      out[m.app.id] = treeUsage(rows, { pid: m.pid, pgid: m.spawnedByUs ? m.pid : undefined });
    }
    this.stats = out;
    this.emit('stats', out);
    return out;
  }

  // ---------- MCP drift ----------

  async refreshDrift(initial = false): Promise<void> {
    let changed = false;
    for (const a of this.registry.apps()) {
      if (!a.mcp) {
        if (this.driftSummary.has(a.id)) {
          this.driftSummary.delete(a.id);
          changed = true;
        }
        continue;
      }
      const m = this.managers.get(a.id);
      const results = checkDrift(a, m?.port ?? a.port);
      const summary = results.some((r) => r.state === 'drift')
        ? 'drift'
        : results.some((r) => r.state === 'match' || r.state === 'variant')
          ? 'match'
          : 'missing';
      const prev = this.driftSummary.get(a.id);
      if (prev !== summary) {
        changed = true;
        this.driftSummary.set(a.id, summary);
        if (summary === 'drift' && !initial) {
          const lines = results.filter((r) => r.state === 'drift').map((r) => `${r.label}: ${r.problems[0]}`);
          this.notify('drift', `${a.name}: MCP config out of date`, lines.join('\n'), a.id);
        }
      }
    }
    if (changed) this.scheduleState();
  }

  planMcpEdit(id: string, client: ClientId): ConfigEditPlan {
    const m = this.manager(id);
    return planConfigEdit(m.app, m.port ?? m.app.port, client);
  }

  applyMcpEdit(id: string, plan: ConfigEditPlan): void {
    applyConfigEdit(plan);
    this.logs.system(id, `Updated ${plan.file} (backup: ${plan.backupFile})`);
    void this.refreshDrift(true);
  }

  // ---------- targets & groups ----------

  resolveTarget(target: string): { kind: 'app'; app: AppConfig } | { kind: 'group'; group: GroupConfig } | { kind: 'all' } {
    const t = target.trim().toLowerCase();
    if (t === 'all') return { kind: 'all' };
    const apps = this.registry.apps();
    const app = apps.find((a) => a.id === t) ?? apps.find((a) => a.name.toLowerCase() === t);
    if (app) return { kind: 'app', app };
    const groups = this.registry.groups();
    const group = groups.find((g) => g.id === t) ?? groups.find((g) => g.name.toLowerCase() === t);
    if (group) return { kind: 'group', group };
    const partial = apps.filter((a) => a.id.includes(t) || a.name.toLowerCase().includes(t));
    if (partial.length === 1) return { kind: 'app', app: partial[0] };
    throw new Error(`No app or group named "${target}"${partial.length > 1 ? ` (matches: ${partial.map((a) => a.id).join(', ')})` : ''}`);
  }

  private waitForSettled(m: ProcessManager): Promise<AppStatus> {
    const limit = ((m.app.healthTimeoutSec ?? 60) + 10) * 1000;
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        m.off('change', onChange);
        resolve(m.status);
      };
      const onChange = () => {
        if (m.status !== 'starting') done();
      };
      const timer = setTimeout(done, limit);
      if (m.status !== 'starting') return done();
      m.on('change', onChange);
    });
  }

  /** Start apps in order; optionally wait for each to be healthy before starting the next. */
  async startGroup(group: GroupConfig): Promise<void> {
    for (const id of group.appIds) {
      const m = this.managers.get(id);
      if (!m) continue;
      this.cancelRestart(id);
      await m.start();
      if (group.waitForHealthy) {
        const st = await this.waitForSettled(m);
        if (st !== 'running') throw new Error(`${m.app.name} did not become healthy (${st}); stopped starting group "${group.name}"`);
      }
    }
  }

  async stopGroup(group: GroupConfig): Promise<void> {
    // Reverse start order, so dependents stop before what they depend on.
    for (const id of [...group.appIds].reverse()) {
      const m = this.managers.get(id);
      if (!m) continue;
      this.cancelRestart(id);
      await m.stop();
    }
  }

  private async runTarget(action: RunAction, target: string): Promise<unknown> {
    const r = this.resolveTarget(target);
    if (r.kind === 'app') {
      if (action === 'open') return this.exec({ type: 'open', id: r.app.id });
      return this.exec({ type: action, id: r.app.id } as Command);
    }
    const group: GroupConfig =
      r.kind === 'group' ? r.group : { id: 'all', name: 'All apps', appIds: this.registry.apps().map((a) => a.id), waitForHealthy: false };
    if (action === 'start') await this.startGroup(group);
    else if (action === 'stop') await this.stopGroup(group);
    else if (action === 'restart') {
      await this.stopGroup(group);
      await this.startGroup(group);
    } else if (action === 'toggle') {
      const anyUp = group.appIds.some((id) => ['running', 'starting'].includes(this.managers.get(id)?.status ?? ''));
      await (anyUp ? this.stopGroup(group) : this.startGroup(group));
    } else throw new Error('Open works on apps, not groups');
    return null;
  }

  // ---------- command dispatch ----------

  // ---------- lazy start / idle shutdown ----------

  /** Proxy hit a stopped app: start it if it has lazy start on. */
  private lazyStartOnRequest(id: string): boolean {
    const m = this.managers.get(id);
    if (!m || !m.app.lazyStart || m.status !== 'stopped') return false;
    this.lazyStarted.add(id);
    this.lastActivity.set(id, Date.now());
    this.logs.system(id, 'Starting on demand (request to its .localhost address)');
    this.cancelRestart(id);
    void m.start();
    return true;
  }

  private idleMinutes(app: AppConfig): number | null {
    return app.lazyStart && app.idleShutdownMinutes && app.idleShutdownMinutes > 0 ? app.idleShutdownMinutes : null;
  }

  private idleStopIn(app: AppConfig, status: AppStatus): number | null {
    const mins = this.idleMinutes(app);
    if (!mins || status !== 'running') return null;
    if (this.proxy.activeTunnels(app.id) > 0) return mins * 60;
    const last = this.lastActivity.get(app.id) ?? Date.now();
    return Math.max(0, Math.round((last + mins * 60_000 - Date.now()) / 1000));
  }

  /**
   * Stop apps that have lazy start on, an idle limit, and no proxied requests (or open WebSocket tunnels)
   * for that long. Apps without the lazy-start toggle are never idle-stopped, however they were started.
   */
  async checkIdle(now = Date.now()): Promise<void> {
    for (const m of this.managers.values()) {
      const mins = this.idleMinutes(m.app);
      if (!mins || m.status !== 'running') continue;
      if (this.proxy.activeTunnels(m.app.id) > 0) {
        this.lastActivity.set(m.app.id, now);
        continue;
      }
      if (!this.lastActivity.has(m.app.id)) this.lastActivity.set(m.app.id, now); // first seen running: start the clock
      if (now - this.lastActivity.get(m.app.id)! >= mins * 60_000) {
        this.logs.system(m.app.id, `Stopping after ${mins} min without requests (idle shutdown)`);
        this.lastActivity.delete(m.app.id);
        this.lazyStarted.delete(m.app.id);
        this.cancelRestart(m.app.id);
        await m.stop();
      }
    }
    this.scheduleState();
  }

  /** Tests: pretend the last request was at `at`. */
  setLastActivity(id: string, at: number): void {
    this.lastActivity.set(id, at);
  }

  async handle(cmd: Command, ctx?: ConnContext): Promise<Response> {
    try {
      return { ok: true, data: (await this.exec(cmd, ctx)) ?? null };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  }

  /** The only way a saved port changes; always leaves a trace in the app's log. */
  private changePort(id: string, port: number, reason: string): void {
    const prev = this.manager(id).app.port;
    this.registry.updateApp(id, { port });
    this.logs.system(id, `Saved port changed ${prev} → ${port} (${reason})`);
  }

  private envFileValues(app: AppConfig): Record<string, string> {
    const files = [app.envFile, ...['.env', '.env.local', '.env.development'].map((f) => path.join(app.cwd, f))].filter(
      (f): f is string => !!f,
    );
    const out: Record<string, string> = {};
    for (const f of files) {
      try {
        Object.assign(out, parseEnvFile(fs.readFileSync(f, 'utf8')));
      } catch {
        /* missing */
      }
    }
    return out;
  }

  private async exec(cmd: Command, ctx?: ConnContext): Promise<unknown> {
    switch (cmd.type) {
      case 'ping':
        return { mode: this.opts.mode ?? 'embedded', pid: process.pid, version: this.opts.version ?? '0', startedAt: this.startedAt };
      case 'recheck':
        await this.recheck();
        return null;
      case 'setSampling':
        this.setSamplingVote(`conn:${ctx?.connId ?? 'local'}`, cmd.on);
        return null;
      case 'handoverStop': {
        const ids = [...this.managers.values()].filter((m) => m.spawnedByUs).map((m) => m.app.id);
        await this.stopSpawned();
        return { stopped: ids };
      }
      case 'logDir':
        this.manager(cmd.id);
        return path.dirname(this.diskLog(cmd.id).file);
      case 'open': {
        this.manager(cmd.id);
        const snap = this.snapshot().find((a) => a.id === cmd.id)!;
        await host.openUrl(snap.url);
        return null;
      }
      case 'openUrl':
        await host.openUrl(cmd.url);
        return null;
      case 'reveal':
        await host.reveal(this.manager(cmd.id).app.cwd);
        return null;
      case 'revealLogs':
        this.diskLog(cmd.id).flush();
        await host.reveal(path.dirname(this.diskLog(cmd.id).file));
        return null;
      case 'openInEditor':
        await host.openInEditor(this.manager(cmd.id).app.cwd);
        return null;
      case 'openInTerminal':
        await host.openInTerminal(this.manager(cmd.id).app.cwd);
        return null;
      case 'icon': {
        const a = this.manager(cmd.id).app;
        const key = `${a.id}:${a.icon ?? ''}`;
        if (!this.iconCache.has(key)) this.iconCache.set(key, iconDataUrl(a.icon || findIcon(a.cwd)));
        return this.iconCache.get(key) ?? null;
      }
      case 'mcpPlanEdit': {
        const plan = this.planMcpEdit(cmd.id, cmd.client);
        const planId = crypto.randomUUID();
        for (const [k, v] of this.mcpPlans) if (Date.now() - v.at > 10 * 60_000) this.mcpPlans.delete(k);
        this.mcpPlans.set(planId, { id: cmd.id, plan, at: Date.now() });
        return { planId, label: plan.label, file: plan.file, backupFile: plan.backupFile, diff: plan.diff };
      }
      case 'mcpApplyEdit': {
        const entry = this.mcpPlans.get(cmd.planId);
        if (!entry || entry.id !== cmd.id) throw new Error('That change expired; open the MCP panel and try again');
        this.mcpPlans.delete(cmd.planId);
        this.applyMcpEdit(cmd.id, entry.plan);
        return { file: entry.plan.file, backup: entry.plan.backupFile };
      }
      case 'list':
        return this.snapshot();
      case 'start':
        this.cancelRestart(cmd.id);
        await this.manager(cmd.id).start();
        return null;
      case 'stop':
        this.cancelRestart(cmd.id);
        await this.manager(cmd.id).stop();
        return null;
      case 'restart':
        this.cancelRestart(cmd.id);
        await this.manager(cmd.id).restart();
        return null;
      case 'toggle': {
        const m = this.manager(cmd.id);
        this.cancelRestart(cmd.id);
        if (m.status === 'running' || m.status === 'starting') await m.stop();
        else if (m.status !== 'stopping') await m.start();
        return null;
      }
      case 'startAll':
        await Promise.all([...this.managers.values()].map((m) => (this.cancelRestart(m.app.id), m.start())));
        return null;
      case 'stopAll':
        await Promise.all([...this.managers.values()].map((m) => (this.cancelRestart(m.app.id), m.stop())));
        return null;
      case 'run':
        return this.runTarget(cmd.action, cmd.target);
      case 'resolve': {
        const r = this.resolveTarget(cmd.target);
        return { kind: r.kind, id: r.kind === 'app' ? r.app.id : r.kind === 'group' ? r.group.id : 'all' };
      }
      case 'dismiss':
        this.cancelRestart(cmd.id);
        await this.manager(cmd.id).dismiss();
        return null;
      case 'setPort': {
        const err = validatePort(cmd.port);
        if (err) throw new Error(err);
        const clash = this.registry.apps().find((a) => a.id !== cmd.id && a.port === cmd.port);
        if (clash) throw new Error(`Port ${cmd.port} is already assigned to ${clash.name}`);
        this.changePort(cmd.id, cmd.port, 'set by user');
        return null;
      }
      case 'findFreePort': {
        const app = this.manager(cmd.id).app;
        const port = await findFreePort(app.port, this.reservedPorts(app.id));
        if (port !== app.port) this.changePort(app.id, port, '"Find free port"');
        return { port };
      }
      case 'useAnotherPort': {
        const app = this.manager(cmd.id).app;
        const port = await findFreePort(app.port + 1, this.reservedPorts(app.id));
        this.changePort(app.id, port, '"Use another port"');
        await this.manager(cmd.id).dismiss();
        await this.manager(cmd.id).start();
        return { port };
      }
      case 'killPortHolder': {
        if (cmd.confirmed !== true) throw new Error('Killing a foreign process needs explicit confirmation');
        const m = this.manager(cmd.id);
        const port = m.app.port;
        const listeners = (await allListeners()).get(port) ?? [];
        // Only pids that actually hold this app's port right now; never an arbitrary pid.
        if (!listeners.some((h) => h.pid === cmd.pid)) throw new Error(`pid ${cmd.pid} is not listening on port ${port}`);
        this.logs.system(m.app.id, `Killing pid ${cmd.pid} holding port ${port} (confirmed by user)`);
        const ok = await terminate(await killTargetsFor(cmd.pid));
        if (!ok) throw new Error(`pid ${cmd.pid} did not exit`);
        if (!(await isPortFree(port))) throw new Error(`Port ${port} is still in use`);
        await m.dismiss();
        m.setForeignHolders([]);
        return null;
      }
      case 'adopt': {
        const m = this.manager(cmd.id);
        const holders = (await allListeners()).get(cmd.port) ?? [];
        if (!holders.some((h) => h.pid === cmd.pid)) throw new Error(`pid ${cmd.pid} is not listening on port ${cmd.port}`);
        const cwd = (await cwdsOf([cmd.pid])).get(cmd.pid);
        if (!cwdMatches(cwd, m.app.cwd)) throw new Error(`pid ${cmd.pid} does not run from ${m.app.cwd}`);
        await m.adopt(cmd.pid, cmd.port);
        m.setStrays([]);
        return null;
      }
      case 'logs':
        this.manager(cmd.id);
        return cmd.limit ? this.logs.tail(cmd.id, cmd.limit) : this.logs.get(cmd.id);
      case 'clearLogs':
        this.logs.clear(cmd.id); // view only; files on disk are kept (retention handles them)
        return null;
      case 'logHistory': {
        this.manager(cmd.id);
        const q = cmd.query?.toLowerCase();
        const lines = this.diskLog(cmd.id).readTail(Math.min(cmd.limit ?? 2000, 20000), (text, stream) =>
          (!cmd.errorsOnly || isErrorLine(text, stream)) && (!q || stripAnsi(text).toLowerCase().includes(q)),
        );
        return lines.map((l, i) => ({ seq: -lines.length + i, ...l }));
      }
      case 'projectInfo':
        return this.refreshProject(cmd.id);
      case 'runInstall':
        this.runInstall(cmd.id);
        return null;
      case 'proxyStatus':
        return this.proxyStatus();
      case 'stats':
        return Object.keys(this.stats).length ? this.stats : this.sample();

      // ---- registry ----
      case 'getConfig':
        return this.manager(cmd.id).app;
      case 'updateApp': {
        const cur = this.manager(cmd.id).app;
        if (cmd.patch.port !== undefined && cmd.patch.port !== cur.port) {
          const err = validatePort(cmd.patch.port);
          if (err) throw new Error(err);
          this.logs.system(cmd.id, `Saved port changed ${cur.port} → ${cmd.patch.port} (edited in app settings)`);
        }
        return this.registry.updateApp(cmd.id, cmd.patch);
      }
      case 'addApp': {
        const err = validatePort(cmd.app.port);
        if (err) throw new Error(err);
        if (!fs.existsSync(cmd.app.cwd)) throw new Error(`Folder not found: ${cmd.app.cwd}`);
        return this.registry.addApp(cmd.app);
      }
      case 'removeApp':
        this.cancelRestart(cmd.id);
        await this.manager(cmd.id).stop();
        this.registry.removeApp(cmd.id);
        return null;
      case 'detectProject':
        return detectProject(
          cmd.dir,
          new Set([...this.registry.apps().map((a) => a.id), ...this.registry.groups().map((g) => g.id)]),
          new Set(this.registry.apps().map((a) => a.port)),
        );
      case 'listGroups':
        return this.registry.groups();
      case 'saveGroup':
        return this.registry.saveGroup(cmd.group);
      case 'deleteGroup':
        this.registry.deleteGroup(cmd.id);
        return null;

      // ---- secrets ----
      case 'secretsStatus': {
        const app = this.manager(cmd.id).app;
        return this.secrets.status(app.id, app.secretKeys);
      }
      case 'setSecret': {
        const app = this.manager(cmd.id).app;
        const err = validateSecretKey(cmd.key);
        if (err) throw new Error(err);
        await this.secrets.set(app.id, cmd.key, cmd.value);
        if (!app.secretKeys.includes(cmd.key)) this.registry.updateApp(app.id, { secretKeys: [...app.secretKeys, cmd.key] });
        this.logs.system(app.id, `Secret ${cmd.key} saved to Keychain (applies on next start)`);
        return null;
      }
      case 'deleteSecret': {
        const app = this.manager(cmd.id).app;
        await this.secrets.remove(app.id, cmd.key);
        this.registry.updateApp(app.id, { secretKeys: app.secretKeys.filter((k) => k !== cmd.key) });
        this.logs.system(app.id, `Secret ${cmd.key} removed from Keychain`);
        return null;
      }
      case 'importEnvSecrets': {
        const app = this.manager(cmd.id).app;
        const values = this.envFileValues(app);
        const imported: string[] = [];
        const notFound: string[] = [];
        for (const key of cmd.keys) {
          if (validateSecretKey(key)) continue;
          if (values[key]) {
            await this.secrets.set(app.id, key, values[key]);
            imported.push(key);
          } else notFound.push(key);
        }
        const keys = [...new Set([...app.secretKeys, ...imported])];
        if (imported.length) this.registry.updateApp(app.id, { secretKeys: keys });
        this.logs.system(app.id, `Imported ${imported.length} secret(s) from .env into Keychain: ${imported.join(', ') || '-'}`);
        return { imported, notFound };
      }

      // ---- MCP ----
      case 'mcpSnippets': {
        const m = this.manager(cmd.id);
        const mcp = resolvedMcp(m.app, m.port ?? m.app.port);
        if (!mcp) throw new Error(`${m.app.name} has no MCP server configured`);
        return configSnippets(mcp);
      }
      case 'mcpTest': {
        const m = this.manager(cmd.id);
        if (m.app.mcp?.transport === 'http' && m.status !== 'running') throw new Error(`Start ${m.app.name} first; its MCP server is served over HTTP`);
        const env = await this.secrets.env(m.app.id, m.app.secretKeys);
        this.logs.setSecrets(m.app.id, Object.values(env));
        const res = await testConnection(m.app, m.port ?? m.app.port, env);
        this.logs.system(m.app.id, res.ok ? `MCP test OK: ${res.tools.length} tools in ${res.ms}ms` : `MCP test failed: ${res.error}`);
        return res;
      }
      case 'mcpDrift': {
        const m = this.manager(cmd.id);
        return checkDrift(m.app, m.port ?? m.app.port);
      }

      // ---- settings ----
      case 'getSettings':
        return this.settings.get();
      case 'setSettings': {
        const prev = this.settings.get();
        const next = this.settings.set(cmd.patch);
        if (JSON.stringify(prev.proxy) !== JSON.stringify(next.proxy)) await this.applyProxySettings();
        if (JSON.stringify(prev.logs) !== JSON.stringify(next.logs)) this.applyLogSettings();
        return next;
      }
      default:
        throw new Error(`"${(cmd as Command).type}" is not handled by the core`);
    }
  }
}
