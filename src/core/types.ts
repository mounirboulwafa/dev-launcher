// Shared data types. No Electron imports anywhere in src/core.

export type PortPolicy = 'fixed' | 'fixed-with-fallback';

export interface McpConfig {
  name: string;
  transport: 'stdio' | 'http';
  command?: string;
  args?: string[];
  url?: string;
}

export interface AutoRestart {
  enabled: boolean;
  maxRetries: number;
  /** Delays in ms between attempts; the last value is the cap. */
  backoff: number[];
}

export interface AppLink {
  label: string;
  url: string;
}

export interface AppConfig {
  id: string;
  name: string;
  icon?: string | null;
  emoji?: string | null;
  notes?: string;
  links: AppLink[];
  cwd: string;
  /** Shell command; `{port}` is replaced with the resolved port. */
  command: string;
  env: Record<string, string>;
  envFile?: string | null;
  secretKeys: string[];
  port: number;
  portPolicy: PortPolicy;
  /** Defaults to http://127.0.0.1:{port} */
  healthUrl?: string;
  /** Seconds to wait for the health URL to answer during start. Default 60. */
  healthTimeoutSec?: number;
  url?: string;
  hostname?: string | null;
  autoStart: boolean;
  autoRestart: AutoRestart;
  idleShutdownMinutes?: number | null;
  /** Start on the first request to its hostname (needs the proxy); with idleShutdownMinutes, stop when idle. */
  lazyStart?: boolean;
  mcp?: McpConfig | null;
}

export interface GroupConfig {
  id: string;
  name: string;
  appIds: string[];
  waitForHealthy: boolean;
}

export interface Registry {
  apps: AppConfig[];
  groups: GroupConfig[];
}

export interface NotificationPrefs {
  crash: boolean;
  restart: boolean;
  giveUp: boolean;
  port: boolean;
  drift: boolean;
}

export interface ProxySettings {
  enabled: boolean;
  port: number;
  /** User turned on the pf port-80 redirect (verified at runtime before URLs drop the port). */
  port80: boolean;
}

export interface LogSettings {
  files: number;
  sizeMb: number;
}

export interface Settings {
  stopAppsOnQuit: boolean;
  proxy: ProxySettings;
  logs: LogSettings;
  /** Electron accelerator; empty string disables it. */
  hotkey: string;
  launchAtLogin: boolean;
  hideDockIcon: boolean;
  notifications: NotificationPrefs;
}

export const DEFAULT_SETTINGS: Settings = {
  stopAppsOnQuit: true,
  proxy: { enabled: true, port: 7777, port80: false },
  logs: { files: 5, sizeMb: 2 },
  hotkey: 'Control+Alt+Space',
  launchAtLogin: false,
  hideDockIcon: false,
  notifications: { crash: true, restart: true, giveUp: true, port: true, drift: true },
};

export type AppStatus = 'stopped' | 'starting' | 'running' | 'stopping' | 'error' | 'port-in-use';

export interface PortHolder {
  pid: number;
  command: string;
  cwd?: string;
  /** Set when the holder is another app in the registry. */
  appName?: string;
}

export interface PortHolderOnPort extends PortHolder {
  port: number;
}

/** What the UI/CLI sees about one app. Never contains secret values. */
export interface AppSnapshot {
  id: string;
  name: string;
  status: AppStatus;
  /** Configured (preferred) port. */
  port: number;
  /** Port actually in use right now (may differ when we fell back). */
  activePort: number | null;
  pid: number | null;
  /** True when we found it already running and took over control. */
  adopted: boolean;
  /** Error or status explanation. */
  message: string | null;
  /** Non-error info, e.g. "fell back to port 3001". */
  notice: string | null;
  /** Who holds the port when status is port-in-use (or a stopped app's port is taken). */
  holders: PortHolder[];
  startedAt: number | null;
  /** Instances of this app found running on other ports (offered for adoption, never auto-adopted). */
  strays: PortHolderOnPort[];
  /** Last log lines, shown on the card when something failed. */
  lastLines: string[];
  url: string;
  cwd: string;
  hasMcp: boolean;
  /** Filled in by the Launcher. */
  mcpTransport?: 'stdio' | 'http' | null;
  mcpEndpoint?: string | null;
  /** 'drift' if any Claude config disagrees, 'missing' if none has it, 'match' otherwise. */
  mcpDrift?: 'match' | 'drift' | 'missing' | null;
  /** Pending auto-restart, e.g. "Restarting in 2s (attempt 1 of 4)". */
  restartInfo?: string | null;
  /** http://localhost:<port> style URL (url is the proxy URL when the proxy is on). */
  directUrl?: string;
  proxyUrl?: string | null;
  project?: ProjectSummary | null;
  installing?: boolean;
  lazyStart?: boolean;
  /** Seconds until idle shutdown (null when not applicable). */
  idleStopIn?: number | null;
}

export interface ProjectSummary {
  branch: string | null;
  isGit: boolean;
  dirty: number;
  ahead?: number;
  needsInstall: boolean;
  installReason: string | null;
  installCommand: string | null;
  nodeRequired: string | null;
  nodeActual: string | null;
  nodeOk: boolean | null;
  nodeNote: string | null;
}
