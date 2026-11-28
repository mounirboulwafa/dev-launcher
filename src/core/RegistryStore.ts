import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import type { AppConfig, GroupConfig, Registry } from './types';
import { validatePort } from './PortUtils';

export function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

/** Write via temp file + rename so a crash never leaves half a JSON file. */
export function writeJsonAtomic(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}

const DEFAULT_RESTART = { enabled: true, maxRetries: 4, backoff: [1000, 2000, 5000, 15000] };

export function normalizeApp(raw: Partial<AppConfig> & { id: string }): AppConfig {
  const port = Number(raw.port);
  return {
    id: raw.id,
    name: raw.name || raw.id,
    icon: raw.icon ?? null,
    emoji: raw.emoji ?? null,
    notes: raw.notes ?? '',
    links: Array.isArray(raw.links) ? raw.links : [],
    cwd: raw.cwd ?? '',
    command: raw.command ?? 'npm run dev',
    env: raw.env ?? {},
    envFile: raw.envFile ?? null,
    secretKeys: Array.isArray(raw.secretKeys) ? raw.secretKeys : [],
    port: validatePort(port) ? 3000 : port,
    portPolicy: raw.portPolicy === 'fixed' ? 'fixed' : 'fixed-with-fallback',
    healthUrl: raw.healthUrl || 'http://127.0.0.1:{port}',
    healthTimeoutSec: raw.healthTimeoutSec ?? 60,
    url: raw.url || 'http://localhost:{port}',
    hostname: raw.hostname ?? null,
    autoStart: !!raw.autoStart,
    autoRestart: { ...DEFAULT_RESTART, ...(raw.autoRestart ?? {}) },
    idleShutdownMinutes: raw.idleShutdownMinutes ?? null,
    lazyStart: !!raw.lazyStart,
    mcp: raw.mcp ?? null,
  };
}

export function normalizeRegistry(raw: Partial<Registry> | null | undefined): Registry {
  const apps = (raw?.apps ?? []).filter((a) => a && typeof a.id === 'string').map(normalizeApp);
  const ids = new Set(apps.map((a) => a.id));
  const groups: GroupConfig[] = (raw?.groups ?? []).map((g) => ({
    id: g.id,
    name: g.name || g.id,
    appIds: (g.appIds ?? []).filter((id) => ids.has(id)),
    waitForHealthy: g.waitForHealthy ?? true,
  }));
  return { apps, groups };
}

/** apps.json in userData. Emits 'change' with the new Registry. */
export class RegistryStore extends EventEmitter {
  private data: Registry;

  constructor(
    private readonly file: string,
    seedFile?: string,
  ) {
    super();
    if (!fs.existsSync(file) && seedFile && fs.existsSync(seedFile)) {
      writeJsonAtomic(file, normalizeRegistry(readJson<Registry | null>(seedFile, null)));
    }
    this.data = normalizeRegistry(readJson<Registry | null>(file, null));
  }

  get path(): string {
    return this.file;
  }

  all(): Registry {
    return structuredClone(this.data);
  }

  apps(): AppConfig[] {
    return this.data.apps;
  }

  get(id: string): AppConfig | undefined {
    return this.data.apps.find((a) => a.id === id);
  }

  groups(): GroupConfig[] {
    return this.data.groups;
  }

  upsertApp(app: AppConfig): void {
    const n = normalizeApp(app);
    const i = this.data.apps.findIndex((a) => a.id === n.id);
    if (i >= 0) this.data.apps[i] = n;
    else this.data.apps.push(n);
    this.save();
  }

  updateApp(id: string, patch: Partial<AppConfig>): AppConfig {
    const cur = this.get(id);
    if (!cur) throw new Error(`Unknown app: ${id}`);
    const next = normalizeApp({ ...cur, ...patch, id });
    this.data.apps[this.data.apps.indexOf(cur)] = next;
    this.save();
    return next;
  }

  removeApp(id: string): void {
    this.data.apps = this.data.apps.filter((a) => a.id !== id);
    for (const g of this.data.groups) g.appIds = g.appIds.filter((x) => x !== id);
    this.save();
  }

  addApp(app: AppConfig): AppConfig {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(app.id)) throw new Error('id must be lowercase letters, digits and dashes');
    if (this.get(app.id)) throw new Error(`An app with id "${app.id}" already exists`);
    const n = normalizeApp(app);
    this.data.apps.push(n);
    this.save();
    return n;
  }

  saveGroup(group: GroupConfig): GroupConfig {
    if (!group.id || !/^[a-z0-9][a-z0-9-]*$/.test(group.id)) throw new Error('Group id must be lowercase letters, digits and dashes');
    if (this.get(group.id)) throw new Error(`"${group.id}" is already an app id`);
    const ids = new Set(this.data.apps.map((a) => a.id));
    const g: GroupConfig = {
      id: group.id,
      name: group.name || group.id,
      appIds: group.appIds.filter((id, i, arr) => ids.has(id) && arr.indexOf(id) === i),
      waitForHealthy: !!group.waitForHealthy,
    };
    const i = this.data.groups.findIndex((x) => x.id === g.id);
    if (i >= 0) this.data.groups[i] = g;
    else this.data.groups.push(g);
    this.save();
    return g;
  }

  deleteGroup(id: string): void {
    this.data.groups = this.data.groups.filter((g) => g.id !== id);
    this.save();
  }

  /** Reload from disk (e.g. after hand-editing apps.json). */
  reload(): void {
    this.data = normalizeRegistry(readJson<Registry | null>(this.file, null));
    this.emit('change', this.all());
  }

  private save(): void {
    writeJsonAtomic(this.file, this.data);
    this.emit('change', this.all());
  }
}

/** Small typed JSON file (settings.json, state.json). */
export class JsonFile<T extends object> {
  private data: T;
  constructor(
    private readonly file: string,
    defaults: T,
  ) {
    this.data = { ...defaults, ...readJson<Partial<T>>(file, {}) };
  }
  get(): T {
    return this.data;
  }
  set(patch: Partial<T>): T {
    this.data = { ...this.data, ...patch };
    writeJsonAtomic(this.file, this.data);
    return this.data;
  }
}
