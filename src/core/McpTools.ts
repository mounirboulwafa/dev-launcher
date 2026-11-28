import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AppConfig, McpConfig } from './types';
import { buildChildEnv, expandTemplate } from './template';
import { writeJsonAtomic } from './RegistryStore';

// ---------- expected entries & snippets ----------

export interface McpEntry {
  type?: 'stdio' | 'http' | 'sse';
  command?: string;
  args?: string[];
  url?: string;
  env?: Record<string, string>;
}

/** The MCP endpoint as it should be right now (with the app's current port). */
export function resolvedMcp(app: AppConfig, port: number): McpConfig | null {
  if (!app.mcp) return null;
  return {
    ...app.mcp,
    url: app.mcp.url ? expandTemplate(app.mcp.url, { port }) : app.mcp.url,
    args: app.mcp.args?.map((a) => expandTemplate(a, { port })),
  };
}

/** Entry for Claude Desktop (stdio only; HTTP servers go through the mcp-remote bridge). */
export function desktopEntry(mcp: McpConfig): McpEntry {
  if (mcp.transport === 'stdio') return { command: mcp.command!, args: mcp.args ?? [] };
  return { command: 'npx', args: ['-y', 'mcp-remote', mcp.url!] };
}

/** Entry for Claude Code (~/.claude.json, .mcp.json). */
export function codeEntry(mcp: McpConfig): McpEntry {
  if (mcp.transport === 'stdio') return { type: 'stdio', command: mcp.command!, args: mcp.args ?? [] };
  return { type: 'http', url: mcp.url! };
}

function shellQuote(s: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

export function configSnippets(mcp: McpConfig): { desktopJson: string; claudeCodeCommand: string } {
  const desktopJson = JSON.stringify({ mcpServers: { [mcp.name]: desktopEntry(mcp) } }, null, 2);
  const claudeCodeCommand =
    mcp.transport === 'stdio'
      ? `claude mcp add --transport stdio --scope user ${shellQuote(mcp.name)} -- ${[mcp.command!, ...(mcp.args ?? [])].map(shellQuote).join(' ')}`
      : `claude mcp add --transport http --scope user ${shellQuote(mcp.name)} ${shellQuote(mcp.url!)}`;
  return { desktopJson, claudeCodeCommand };
}

// ---------- drift detection ----------

/** 'claude-desktop' | 'claude-code-user' | 'claude-code-project' | `claude-code-local:<project path>` */
export type ClientId = string;

export interface ConfigSource {
  client: ClientId;
  label: string;
  file: string;
  /** JSON path to the mcpServers object inside the file. */
  keyPath: string[];
}

export function configSources(app: AppConfig, home = os.homedir()): ConfigSource[] {
  const claudeJson = path.join(home, '.claude.json');
  const sources: ConfigSource[] = [
    {
      client: 'claude-desktop',
      label: 'Claude Desktop',
      file: path.join(home, 'Library/Application Support/Claude/claude_desktop_config.json'),
      keyPath: ['mcpServers'],
    },
    { client: 'claude-code-user', label: 'Claude Code (user)', file: claudeJson, keyPath: ['mcpServers'] },
    { client: 'claude-code-project', label: 'Claude Code (project .mcp.json)', file: path.join(app.cwd, '.mcp.json'), keyPath: ['mcpServers'] },
  ];
  // Claude Code "local" scope: per-project entries inside ~/.claude.json. Only list projects that already have this server.
  if (app.mcp) {
    try {
      const projects = (JSON.parse(fs.readFileSync(claudeJson, 'utf8')).projects ?? {}) as Record<string, { mcpServers?: Record<string, McpEntry> }>;
      for (const [proj, v] of Object.entries(projects)) {
        const servers = v?.mcpServers ?? {};
        const hit = Object.entries(servers).some(
          ([n, e]) => n === app.mcp!.name || [e.command, ...(e.args ?? []), e.url].filter(Boolean).join(' ').includes(app.cwd),
        );
        if (hit) {
          sources.push({
            client: `claude-code-local:${proj}`,
            label: `Claude Code (local: ${proj.replace(home, '~')})`,
            file: claudeJson,
            keyPath: ['projects', proj, 'mcpServers'],
          });
        }
      }
    } catch {
      /* no ~/.claude.json */
    }
  }
  return sources;
}

function setPath(obj: Record<string, unknown>, keys: string[], value: unknown): Record<string, unknown> {
  const root = structuredClone(obj);
  let cur: Record<string, unknown> = root;
  keys.slice(0, -1).forEach((k) => {
    if (!cur[k] || typeof cur[k] !== 'object') cur[k] = {};
    cur = cur[k] as Record<string, unknown>;
  });
  cur[keys[keys.length - 1]] = value;
  return root;
}

/** 'variant' = a stdio entry that launches this project differently but whose paths all exist (works, not drift). */
export type DriftState = 'match' | 'variant' | 'drift' | 'missing' | 'no-file';

export interface DriftResult {
  client: ClientId;
  label: string;
  file: string;
  state: DriftState;
  /** Name the entry was found under (could differ from the registry name if matched by path/URL). */
  foundAs?: string;
  problems: string[];
}

function getPath(obj: unknown, keys: string[]): unknown {
  let cur = obj;
  for (const k of keys) cur = cur && typeof cur === 'object' ? (cur as Record<string, unknown>)[k] : undefined;
  return cur;
}

/** Compare an entry found in a client config with what we expect. Pure; unit-tested. */
export function compareEntry(expected: McpEntry, actual: McpEntry): string[] {
  const problems: string[] = [];
  if (expected.url !== undefined) {
    const url = actual.url ?? (actual.args?.find((a) => /^https?:\/\//.test(a)) as string | undefined);
    if (url !== expected.url) problems.push(`URL is ${url ?? '(none)'}, expected ${expected.url}`);
  } else {
    if (actual.command !== expected.command) problems.push(`command is ${actual.command ?? '(none)'}, expected ${expected.command}`);
    const a = JSON.stringify(actual.args ?? []);
    const e = JSON.stringify(expected.args ?? []);
    if (a !== e) problems.push(`args are ${a}, expected ${e}`);
  }
  return problems;
}

/** Heuristic: an entry that points at the same server under another name. */
function looksLikeSame(expected: McpEntry, actual: McpEntry, app: AppConfig): boolean {
  const hay = [actual.command, ...(actual.args ?? []), actual.url].filter(Boolean).join(' ');
  if (expected.url) {
    try {
      const u = new URL(expected.url);
      return hay.includes(`${u.hostname}:`) && hay.includes(u.pathname);
    } catch {
      return false;
    }
  }
  return hay.includes(app.cwd);
}

/** A stdio entry that references the project folder and whose absolute paths all exist still works. */
export function isWorkingVariant(entry: McpEntry, appCwd: string, exists: (p: string) => boolean = fs.existsSync): boolean {
  const tokens = [entry.command ?? '', ...(entry.args ?? [])];
  if (!tokens.some((t) => t === appCwd || t.startsWith(appCwd + '/'))) return false;
  const paths = tokens.filter((t) => t.startsWith('/'));
  return paths.every((p) => exists(p));
}

export function checkDrift(app: AppConfig, port: number, sources = configSources(app)): DriftResult[] {
  const mcp = resolvedMcp(app, port);
  if (!mcp) return [];
  return sources.map((src) => {
    const base = { client: src.client, label: src.label, file: src.file };
    let json: unknown;
    try {
      json = JSON.parse(fs.readFileSync(src.file, 'utf8'));
    } catch {
      return { ...base, state: 'no-file' as const, problems: [] };
    }
    const servers = (getPath(json, src.keyPath) ?? {}) as Record<string, McpEntry>;
    const expected = src.client === 'claude-desktop' ? desktopEntry(mcp) : codeEntry(mcp);
    let name: string | undefined = servers[mcp.name] ? mcp.name : undefined;
    if (!name) name = Object.keys(servers).find((n) => looksLikeSame(expected, servers[n], app));
    if (!name) return { ...base, state: 'missing' as const, problems: [] };
    const problems = compareEntry(expected, servers[name]);
    const renamed = name !== mcp.name;
    if (renamed) problems.unshift(`registered as "${name}" (expected "${mcp.name}")`);
    if (!problems.length) return { ...base, state: 'match' as const, foundAs: name, problems };
    if (!renamed && mcp.transport === 'stdio' && isWorkingVariant(servers[name], app.cwd)) {
      return { ...base, state: 'variant' as const, foundAs: name, problems: [`launches differently: ${[servers[name].command, ...(servers[name].args ?? [])].join(' ')}`] };
    }
    return { ...base, state: 'drift' as const, foundAs: name, problems };
  });
}

// ---------- safe fix / add (diff, backup, write) ----------

export interface ConfigEditPlan {
  file: string;
  label: string;
  before: string; // JSON of the entry (or "(not present)")
  after: string;
  diff: string;
  /** Full new file text, written only after confirmation. */
  newText: string;
  /** File content when the plan was made (null = file did not exist); used to refuse stale writes. */
  originalText: string | null;
  backupFile: string;
}

/** Minimal line diff (LCS) with +/- prefixes. */
export function lineDiff(a: string, b: string): string {
  const x = a.split('\n');
  const y = b.split('\n');
  const dp = Array.from({ length: x.length + 1 }, () => new Array<number>(y.length + 1).fill(0));
  for (let i = x.length - 1; i >= 0; i--)
    for (let j = y.length - 1; j >= 0; j--) dp[i][j] = x[i] === y[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (i < x.length && j < y.length) {
    if (x[i] === y[j]) {
      out.push(`  ${x[i]}`);
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) out.push(`- ${x[i++]}`);
    else out.push(`+ ${y[j++]}`);
  }
  while (i < x.length) out.push(`- ${x[i++]}`);
  while (j < y.length) out.push(`+ ${y[j++]}`);
  return out.join('\n');
}

export function timestamp(d = new Date()): string {
  return d.toISOString().replace(/[:.]/g, '-');
}

/** Build (but do not apply) the change that adds or fixes this app's MCP entry in one client config. */
export function planConfigEdit(app: AppConfig, port: number, client: ClientId, sources = configSources(app)): ConfigEditPlan {
  const mcp = resolvedMcp(app, port);
  if (!mcp) throw new Error(`${app.name} has no MCP server configured`);
  const src = sources.find((s) => s.client === client);
  if (!src) throw new Error(`Unknown client ${client}`);
  let text = '';
  let json: Record<string, unknown> = {};
  if (fs.existsSync(src.file)) {
    text = fs.readFileSync(src.file, 'utf8');
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error(`${src.file} is not valid JSON; not touching it`);
    }
  }
  const servers = { ...((getPath(json, src.keyPath) as Record<string, McpEntry>) ?? {}) };
  const drift = checkDrift(app, port, [src])[0];
  const oldName = drift?.foundAs;
  const before = oldName ? JSON.stringify({ [oldName]: servers[oldName] }, null, 2) : '(not present)';
  if (oldName && oldName !== mcp.name) delete servers[oldName];
  servers[mcp.name] = client === 'claude-desktop' ? desktopEntry(mcp) : codeEntry(mcp);
  const after = JSON.stringify({ [mcp.name]: servers[mcp.name] }, null, 2);
  const newText = JSON.stringify(setPath(json, src.keyPath, servers), null, 2) + '\n';
  return {
    file: src.file,
    label: src.label,
    before,
    after,
    diff: lineDiff(before === '(not present)' ? '' : before, after),
    newText,
    originalText: fs.existsSync(src.file) ? text : null,
    backupFile: `${src.file}.dev-launcher-backup-${timestamp()}`,
  };
}

/** Apply a confirmed plan: backup first, then atomic write. Refuses if the file changed since planning. */
export function applyConfigEdit(plan: ConfigEditPlan): void {
  const exists = fs.existsSync(plan.file);
  if (exists !== (plan.originalText !== null)) throw new Error(`${plan.file} appeared or vanished since the diff was shown; try again`);
  if (exists) {
    const current = fs.readFileSync(plan.file, 'utf8');
    if (current !== plan.originalText) {
      throw new Error(`${plan.file} changed since the diff was shown; try again`);
    }
    fs.copyFileSync(plan.file, plan.backupFile);
    const mode = fs.statSync(plan.file).mode & 0o777;
    writeJsonAtomic(plan.file, JSON.parse(plan.newText));
    fs.chmodSync(plan.file, mode);
  } else {
    writeJsonAtomic(plan.file, JSON.parse(plan.newText));
  }
}

// ---------- test connection ----------

export interface McpTestResult {
  ok: boolean;
  transport: string;
  serverName?: string;
  serverVersion?: string;
  tools: { name: string; description?: string }[];
  error?: string;
  ms: number;
}

/**
 * Connect with the official SDK client and list tools. For stdio the server is spawned just for the test and
 * closed afterwards (closing the transport kills it).
 */
export async function testConnection(app: AppConfig, port: number, secretEnv: Record<string, string> = {}, timeoutMs = 45_000): Promise<McpTestResult> {
  const mcp = resolvedMcp(app, port);
  const t0 = Date.now();
  if (!mcp) return { ok: false, transport: 'none', tools: [], error: 'No MCP configured', ms: 0 };
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const client = new Client({ name: 'dev-launcher', version: '0.1.0' });
  const withTimeout = <T,>(p: Promise<T>, what: string) =>
    Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`${what} timed out after ${timeoutMs / 1000}s`)), timeoutMs))]);
  let transportName: string = mcp.transport;
  try {
    if (mcp.transport === 'stdio') {
      const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
      const env = buildChildEnv(process.env, app, port, secretEnv);
      await withTimeout(
        client.connect(new StdioClientTransport({ command: mcp.command!, args: mcp.args ?? [], cwd: app.cwd, env, stderr: 'ignore' })),
        'connect',
      );
    } else {
      const url = new URL(mcp.url!);
      try {
        const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
        await withTimeout(client.connect(new StreamableHTTPClientTransport(url)), 'connect');
        transportName = 'streamable-http';
      } catch {
        const { SSEClientTransport } = await import('@modelcontextprotocol/sdk/client/sse.js');
        await withTimeout(client.connect(new SSEClientTransport(url)), 'connect');
        transportName = 'sse';
      }
    }
    const info = client.getServerVersion();
    const { tools } = await withTimeout(client.listTools(), 'listTools');
    return {
      ok: true,
      transport: transportName,
      serverName: info?.name,
      serverVersion: info?.version,
      tools: tools.map((t) => ({ name: t.name, description: t.description?.split('\n')[0] })),
      ms: Date.now() - t0,
    };
  } catch (e) {
    return { ok: false, transport: transportName, tools: [], error: (e as Error).message, ms: Date.now() - t0 };
  } finally {
    await client.close().catch(() => undefined);
  }
}
