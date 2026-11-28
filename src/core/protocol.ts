// One message protocol for the UI (IPC), the CLI (Unix socket) and the URL scheme.
import type { AppConfig, AppSnapshot, GroupConfig, Settings } from './types';
import type { LogLine } from './LogStore';
import type { ResourceUsage } from './ResourceSampler';
import type { DriftResult, McpTestResult, ClientId } from './McpTools';
import type { SupervisorStatus } from './LaunchAgent';
import type { Detection } from './ProjectDetector';

export type RunAction = 'start' | 'stop' | 'restart' | 'toggle' | 'open';

export type Command =
  | { type: 'list' }
  | { type: 'start'; id: string }
  | { type: 'stop'; id: string }
  | { type: 'restart'; id: string }
  | { type: 'toggle'; id: string }
  | { type: 'startAll' }
  | { type: 'stopAll' }
  /** Resolve `target` as an app (id or name) or a group, then act. Used by the CLI and URL scheme. */
  | { type: 'run'; action: RunAction; target: string }
  /** Name/id -> { kind, id } */
  | { type: 'resolve'; target: string }
  | { type: 'dismiss'; id: string }
  | { type: 'setPort'; id: string; port: number }
  | { type: 'findFreePort'; id: string }
  /** Pick a free port, save it, and start. */
  | { type: 'useAnotherPort'; id: string }
  /** Kill a foreign process holding this app's port. Requires confirmation by the caller. */
  | { type: 'killPortHolder'; id: string; pid: number; confirmed: true }
  /** Adopt an instance of this app found running on another port. */
  | { type: 'adopt'; id: string; pid: number; port: number }
  | { type: 'logs'; id: string; limit?: number }
  | { type: 'clearLogs'; id: string }
  /** Persisted logs from disk (survive restarts), newest `limit` lines, optionally filtered. */
  | { type: 'logHistory'; id: string; limit?: number; errorsOnly?: boolean; query?: string }
  | { type: 'projectInfo'; id: string }
  | { type: 'runInstall'; id: string }
  | { type: 'proxyStatus' }
  /** Who is serving: the Electron app itself or the LaunchAgent supervisor. */
  | { type: 'ping' }
  /** Re-verify all apps (after wake from sleep). */
  | { type: 'recheck' }
  /** Ask for CPU/mem sampling while a UI is visible (per connection; dropped when it disconnects). */
  | { type: 'setSampling'; on: boolean }
  /** Plan an MCP config edit (diff only); the UI confirms, then calls mcpApplyEdit with the planId. */
  | { type: 'mcpPlanEdit'; id: string; client: ClientId }
  | { type: 'mcpApplyEdit'; id: string; planId: string }
  /** Stop apps this process spawned (and remember them), used when handing over to/from the supervisor. */
  | { type: 'handoverStop' }
  | { type: 'logDir'; id: string }
  | { type: 'stats' }
  // registry
  | { type: 'getConfig'; id: string }
  | { type: 'updateApp'; id: string; patch: Partial<AppConfig> }
  | { type: 'addApp'; app: AppConfig }
  | { type: 'removeApp'; id: string }
  | { type: 'detectProject'; dir: string }
  | { type: 'listGroups' }
  | { type: 'saveGroup'; group: GroupConfig }
  | { type: 'deleteGroup'; id: string }
  // secrets (values go in, never come out)
  | { type: 'secretsStatus'; id: string }
  | { type: 'setSecret'; id: string; key: string; value: string }
  | { type: 'deleteSecret'; id: string; key: string }
  /** Copy values for these keys from the app's .env files into the Keychain. Files are not modified. */
  | { type: 'importEnvSecrets'; id: string; keys: string[] }
  // MCP
  | { type: 'mcpSnippets'; id: string }
  | { type: 'mcpTest'; id: string }
  | { type: 'mcpDrift'; id: string }
  // settings
  | { type: 'getSettings' }
  | { type: 'setSettings'; patch: Partial<Settings> }
  // Desktop actions (core, via /usr/bin/open; work in the supervisor too):
  | { type: 'open'; id: string }
  | { type: 'reveal'; id: string }
  | { type: 'openInEditor'; id: string }
  | { type: 'openInTerminal'; id: string }
  | { type: 'icon'; id: string }
  | { type: 'openUrl'; url: string }
  | { type: 'revealLogs'; id: string }
  // Handled by the Electron UI (dialogs, clipboard, admin prompt):
  | { type: 'pickFolder' }
  /** Show diff, confirm, back up, then write the MCP entry into a Claude config. */
  | { type: 'mcpFix'; id: string; client: ClientId }
  | { type: 'copyText'; text: string }
  | { type: 'cliStatus' }
  | { type: 'installCli' }
  | { type: 'setPort80'; enabled: boolean }
  | { type: 'supervisorStatus' }
  | { type: 'installSupervisor' }
  | { type: 'uninstallSupervisor' }
  | { type: 'confirmRemoveApp'; id: string };

export type Response<T = unknown> = { ok: true; data: T } | { ok: false; error: string };

export interface ResultMap {
  list: AppSnapshot[];
  findFreePort: { port: number };
  resolve: { kind: 'app' | 'group' | 'all'; id: string };
  logs: LogLine[];
  stats: Record<string, ResourceUsage>;
  getConfig: AppConfig;
  updateApp: AppConfig;
  detectProject: Detection;
  listGroups: GroupConfig[];
  secretsStatus: Record<string, boolean>;
  importEnvSecrets: { imported: string[]; notFound: string[] };
  mcpSnippets: { desktopJson: string; claudeCodeCommand: string };
  mcpTest: McpTestResult;
  mcpDrift: DriftResult[];
  getSettings: Settings;
  setSettings: Settings;
  icon: string | null;
  pickFolder: string | null;
  logHistory: LogLine[];
  projectInfo: import('./types').ProjectSummary | null;
  proxyStatus: { running: boolean; port: number | null; error: string | null; port80Active: boolean };
  ping: { mode: 'embedded' | 'supervisor'; pid: number; version: string; startedAt: number };
  mcpPlanEdit: { planId: string; label: string; file: string; backupFile: string; diff: string };
  handoverStop: { stopped: string[] };
  logDir: string;
  supervisorStatus: SupervisorStatus;
  cliStatus: { installed: boolean; path: string | null; onPath: boolean; target: string };
}

export interface StateEvent {
  apps: AppSnapshot[];
  groups: GroupConfig[];
}

export interface LogEvent {
  appId: string;
  lines: LogLine[];
}

export type StatsEvent = Record<string, ResourceUsage>;

/** Pushed to socket clients that sent { subscribe: true }. */
export type PushEvent =
  | { event: 'state'; apps: AppSnapshot[]; groups: GroupConfig[] }
  | { event: 'log'; appId: string; line: LogLine }
  | { event: 'stats'; stats: StatsEvent }
  | { event: 'notify'; kind: string; title: string; body: string; appId: string };
