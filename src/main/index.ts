import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { app, BrowserWindow, clipboard, dialog, globalShortcut, ipcMain, nativeTheme, Notification, powerMonitor, shell, type IpcMainInvokeEvent } from 'electron';
import { JsonFile } from '../core/RegistryStore';
import type { Command, LogEvent, Response } from '../core/protocol';
import type { LogLine } from '../core/LogStore';
import type { AppSnapshot, GroupConfig, Settings } from '../core/types';
import { DEFAULT_SETTINGS } from '../core/types';
import type { ClientId } from '../core/McpTools';
import { PF_ANCHOR, disableScript, enableScript, osascriptAdmin, pfRule } from '../core/Port80';
import * as agent from '../core/LaunchAgent';
import { TrayController } from './TrayController';
import { EmbeddedBackend, RemoteBackend, type Backend } from './backend';

app.setName('Dev Launcher');
// Dev only: a separate data folder (and single-instance lock) for UI automation next to a running copy.
if (!app.isPackaged && process.env.DL_USER_DATA) app.setPath('userData', process.env.DL_USER_DATA);

if (!app.requestSingleInstanceLock()) {
  app.quit();
}

const VERSION = app.getVersion();
const resourcesDir = app.isPackaged ? process.resourcesPath : path.join(__dirname, '../../resources');
// First run: the packaged app starts with an empty list (apps.example.json ships only as a reference);
// development seeds from seed/apps.seed.json if you create one (git-ignored: it holds your own paths).
const seedFile = app.isPackaged ? undefined : path.join(__dirname, '../../seed/apps.seed.json');
const cliScript = app.isPackaged ? path.join(process.resourcesPath, 'cli/dl.js') : path.join(__dirname, '../cli/dl.js');
const supervisorScript = app.isPackaged ? path.join(process.resourcesPath, 'supervisor/index.js') : path.join(__dirname, '../supervisor/index.js');
const dataDir = () => app.getPath('userData');
const socketPath = () => path.join(dataDir(), 'dl.sock');

let win: BrowserWindow | null = null;
let tray: TrayController | null = null;
let backend: Backend;
let quitting = false;
let cleanedUp = false;
let trayMenuOpen = false;
let switching = false;
const pendingUrls: string[] = [];

// Latest state pushed by the backend (the UI never reads the registry files itself).
const cache: { apps: AppSnapshot[]; groups: GroupConfig[]; settings: Settings } = { apps: [], groups: [], settings: DEFAULT_SETTINGS };

interface WindowState {
  width: number;
  height: number;
  x?: number;
  y?: number;
}

// ---------- window ----------

function createWindow(): BrowserWindow {
  const ws = new JsonFile<WindowState>(path.join(dataDir(), 'window.json'), { width: 1080, height: 720 });
  const b = ws.get();
  const w = new BrowserWindow({
    width: b.width,
    height: b.height,
    x: b.x,
    y: b.y,
    minWidth: 760,
    minHeight: 480,
    show: false,
    title: 'Dev Launcher',
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 16, y: 18 },
    vibrancy: 'sidebar',
    visualEffectState: 'followWindow',
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  let saveTimer: NodeJS.Timeout | null = null;
  const saveBounds = () => {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => ws.set(w.getBounds()), 400);
  };
  w.on('resize', saveBounds);
  w.on('move', saveBounds);
  w.on('close', (e) => {
    if (!quitting) {
      e.preventDefault(); // hide to the menu bar instead of quitting
      w.hide();
    }
  });
  for (const ev of ['show', 'hide', 'minimize', 'restore'] as const) w.on(ev as 'show', updateSampling);
  w.once('ready-to-show', () => w.show());
  w.webContents.on('did-finish-load', () => pushStateToWindow());

  if (!app.isPackaged) installDevHooks(w);

  w.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  w.webContents.on('will-navigate', (e) => e.preventDefault());

  if (process.env.ELECTRON_RENDERER_URL) void w.loadURL(process.env.ELECTRON_RENDERER_URL);
  else void w.loadFile(path.join(__dirname, '../renderer/index.html'));
  return w;
}

/**
 * Dev aids (never in a packaged build): renderer errors go to the terminal;
 * DL_SCREENSHOT=<png> runs DL_DEV_COMMANDS then captures the window. Steps:
 * a Command, {"wait":ms}, {"js":"code"}, {"shot":"file.png"}, {"url":"devlauncher://..."}, {"theme":"light"|"dark"|"system"},
 * {"wshot":"file.png"} (the window as macOS draws it: title bar, traffic lights, shadow; needs Screen Recording
 * permission) or {"menu":ms} (opens the menu-bar menu for ms and logs the menu-bar item's bounds).
 */
function installDevHooks(w: BrowserWindow): void {
  w.webContents.on('console-message', (e) => {
    if (e.level === 'error' || e.level === 'warning') console.log(`[renderer:${e.level}] ${e.message}`);
  });
  const shot = process.env.DL_SCREENSHOT;
  if (!shot) return;
  w.webContents.once('did-finish-load', async () => {
    type Step =
      | Command
      | { wait: number }
      | { js: string }
      | { shot: string }
      | { url: string }
      | { theme: 'light' | 'dark' | 'system' }
      | { wshot: string }
      | { menu: number };
    const steps = JSON.parse(process.env.DL_DEV_COMMANDS || '[]') as Step[];
    const capture = async (file: string) => {
      fs.writeFileSync(file, (await w.webContents.capturePage()).toPNG());
      console.log(`[dev] screenshot written to ${file}`);
    };
    await new Promise((r) => setTimeout(r, 1500));
    for (const step of steps) {
      if ('wait' in step) await new Promise((r) => setTimeout(r, step.wait));
      else if ('js' in step) console.log('[dev] js ->', JSON.stringify(await w.webContents.executeJavaScript(step.js).catch((e) => String(e))));
      else if ('shot' in step) await capture(step.shot);
      else if ('theme' in step) nativeTheme.themeSource = step.theme;
      else if ('wshot' in step) {
        const id = w.getMediaSourceId().split(':')[1];
        await new Promise((r) => execFile('/usr/sbin/screencapture', ['-x', `-l${id}`, step.wshot], r));
        console.log(`[dev] window capture written to ${step.wshot}`);
      } else if ('menu' in step) {
        console.log(`[dev] menu bounds ${JSON.stringify(tray?.bounds())}`);
        setTimeout(() => tray?.closeMenu(), step.menu);
        tray?.popUp();
        await new Promise((r) => setTimeout(r, 300));
      }
      else if ('url' in step) await handleUrl(step.url).then(() => console.log(`[dev] url ${step.url} handled`));
      else console.log(`[dev] ${step.type} ->`, JSON.stringify(await dispatch(step)).slice(0, 2000));
    }
    await new Promise((r) => setTimeout(r, 800));
    await capture(shot);
  });
}

function showWindow(focusAppId?: string): void {
  if (!win || win.isDestroyed()) win = createWindow();
  if (app.dock && cache.settings.hideDockIcon) void app.dock.show();
  win.show();
  win.focus();
  if (focusAppId) win.webContents.send('dl:focus', focusAppId);
}

function windowVisible(): boolean {
  return !!win && !win.isDestroyed() && win.isVisible() && !win.isMinimized();
}

let lastSampling: boolean | null = null;
function updateSampling(): void {
  const on = windowVisible() || trayMenuOpen;
  if (backend && on !== lastSampling) {
    lastSampling = on;
    void backend.handle({ type: 'setSampling', on });
  }
  if (!windowVisible() && app.dock && cache.settings.hideDockIcon) app.dock.hide();
}

function pushStateToWindow(): void {
  if (win && !win.isDestroyed()) {
    win.webContents.send('dl:state', { apps: cache.apps, groups: cache.groups });
    win.webContents.send('dl:mode', { mode: backend?.mode ?? 'embedded', connected: backend?.mode === 'embedded' || (backend as RemoteBackend)?.connected });
  }
}

// ---------- UI-side commands ----------

/** Confirmation dialogs always need a real click (no automation bypass). */
async function ask(opts: Electron.MessageBoxOptions): Promise<number> {
  return (await dialog.showMessageBox(win && !win.isDestroyed() ? win : (undefined as never), opts)).response;
}

function run(file: string, args: string[], timeout = 10000): Promise<{ code: number; out: string }> {
  return new Promise((resolve) =>
    execFile(file, args, { timeout }, (err, stdout) => resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, out: stdout })),
  );
}

async function loginShellPath(): Promise<string> {
  const { out } = await run('/bin/zsh', ['-lc', 'echo $PATH']);
  return out.trim().split('\n').pop() || '/usr/bin:/bin:/usr/sbin:/sbin';
}

async function cliStatus(): Promise<{ installed: boolean; path: string | null; onPath: boolean; target: string }> {
  const candidates = [path.join(os.homedir(), '.local/bin/dl'), '/usr/local/bin/dl', '/opt/homebrew/bin/dl'];
  let installed: string | null = null;
  for (const c of candidates) {
    try {
      if (fs.realpathSync(c) === fs.realpathSync(cliScript)) installed = c;
    } catch {
      /* missing */
    }
  }
  const dirs = (await loginShellPath()).split(':');
  return { installed: !!installed, path: installed, onPath: !!installed && dirs.includes(path.dirname(installed)), target: cliScript };
}

async function installCli(): Promise<string> {
  if (!fs.existsSync(cliScript)) throw new Error(`CLI not built (${cliScript}). Run npm run build:cli`);
  // Built executable; don't touch files inside a signed .app bundle unless needed.
  if ((fs.statSync(cliScript).mode & 0o111) === 0) fs.chmodSync(cliScript, 0o755);
  const dir = path.join(os.homedir(), '.local/bin');
  fs.mkdirSync(dir, { recursive: true });
  const link = path.join(dir, 'dl');
  try {
    const st = fs.lstatSync(link);
    if (!st.isSymbolicLink()) throw new Error(`${link} exists and is not a symlink; not replacing it`);
    fs.unlinkSync(link);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  fs.symlinkSync(cliScript, link);
  const st = await cliStatus();
  return st.onPath ? `Installed ${link}` : `Installed ${link}. Add it to your PATH: echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zprofile`;
}

async function mcpFix(id: string, client: ClientId): Promise<Response> {
  const p = await backend.handle({ type: 'mcpPlanEdit', id, client });
  if (!p.ok) return p;
  const plan = p.data as { planId: string; label: string; file: string; backupFile: string; diff: string };
  const { response } = await dialog.showMessageBox(win && windowVisible() ? win : (undefined as never), {
    type: 'question',
    buttons: ['Cancel', 'Back Up and Write'],
    defaultId: 0,
    cancelId: 0,
    message: `Update ${plan.label} config?`,
    detail: `File: ${plan.file}\nBackup: ${path.basename(plan.backupFile)}\n\n${plan.diff}\n\nRestart the client afterwards so it picks up the change.`,
  });
  if (response !== 1) return { ok: false, error: 'Cancelled' };
  return backend.handle({ type: 'mcpApplyEdit', id, planId: plan.planId });
}

/** Optional pf redirect 127.0.0.1:80 -> proxy port. Explains, confirms, then uses the macOS admin prompt. */
async function setPort80(enable: boolean): Promise<Response> {
  const proxyPort = cache.settings.proxy.port;
  if (enable) {
    const { response } = await dialog.showMessageBox(win ?? (undefined as never), {
      type: 'info',
      buttons: ['Cancel', 'Continue…'],
      defaultId: 1,
      cancelId: 0,
      message: 'Use port 80 for app URLs?',
      detail:
        `Ports below 1024 need admin rights, so Dev Launcher won't listen on 80 itself. Instead it adds one packet-filter rule that redirects 127.0.0.1:80 to its proxy on ${proxyPort}:\n\n` +
        `  ${pfRule(proxyPort)}\n\n` +
        `The rule goes into its own anchor (${PF_ANCHOR}); no system files are edited. It lasts until you turn this off or restart the Mac. macOS will ask for your password.`,
    });
    if (response !== 1) return { ok: false, error: 'Cancelled' };
  }
  const script = enable ? enableScript(proxyPort) : disableScript();
  const prompt = enable ? 'Dev Launcher wants to redirect port 80 to its local proxy.' : 'Dev Launcher wants to remove its port 80 redirect.';
  const r = await run('/usr/bin/osascript', ['-e', osascriptAdmin(script, prompt)], 120_000);
  if (r.code !== 0) return { ok: false, error: enable ? 'Port 80 redirect was not installed (cancelled or failed).' : 'Could not remove the port 80 redirect.' };
  await setSettings({ proxy: { ...cache.settings.proxy, port80: enable } });
  const st = await backend.handle({ type: 'proxyStatus' });
  if (enable && st.ok && !(st.data as { port80Active: boolean }).port80Active) {
    return { ok: false, error: 'Rule installed, but port 80 does not reach the proxy yet. Is pf enabled? See Settings.' };
  }
  return st;
}

// ---------- supervisor (LaunchAgent) ----------

async function supervisorStatus(): Promise<agent.SupervisorStatus & { mode: string; version: string | null; uiVersion: string }> {
  const st = await agent.status(socketPath());
  let version: string | null = null;
  if (backend?.mode === 'supervisor') {
    const p = await backend.handle({ type: 'ping' });
    if (p.ok) version = (p.data as { version: string }).version;
  }
  return { ...st, mode: backend?.mode ?? 'embedded', version, uiVersion: VERSION };
}

function handoverIds(r: Response): string[] {
  return r.ok ? (r.data as { stopped: string[] }).stopped : [];
}

/** Restart apps that were stopped for a handover, on the new backend. */
async function restartAfterHandover(ids: string[]): Promise<void> {
  for (const id of ids) await backend.handle({ type: 'start', id });
}

async function installSupervisor(): Promise<Response> {
  if (backend.mode === 'supervisor') return { ok: true, data: await supervisorStatus() };
  const response = await ask({
    type: 'question',
    buttons: ['Cancel', 'Install'],
    defaultId: 1,
    cancelId: 0,
    message: 'Run apps in a background supervisor?',
    detail:
      `Installs a user LaunchAgent (${agent.plistPath().replace(os.homedir(), '~')}) that starts at login and keeps your apps, the proxy and the CLI working even when this window and menu-bar app are closed.\n\n` +
      'Apps Dev Launcher started will restart once under the supervisor (a few seconds). Apps you started in a terminal are left alone. No admin rights needed; Uninstall removes it.',
  });
  if (response !== 1) return { ok: false, error: 'Cancelled' };
  switching = true;
  const prev = backend;
  const stopped = handoverIds(await prev.handle({ type: 'handoverStop' }));
  await prev.close({ stopApps: false });
  try {
    await agent.install(
      { executable: process.execPath, script: supervisorScript, dataDir: dataDir(), logFile: path.join(dataDir(), 'logs', 'supervisor.log'), pathEnv: await loginShellPath() },
      socketPath(),
    );
    await useBackend(await connectRemote());
    await restartAfterHandover(stopped);
    return { ok: true, data: await supervisorStatus() };
  } catch (e) {
    // Roll back to running in-app.
    await agent.uninstall(socketPath()).catch(() => undefined);
    await useBackend(await startEmbedded());
    await restartAfterHandover(stopped);
    return { ok: false, error: `Supervisor install failed, still running in-app: ${(e as Error).message}` };
  } finally {
    switching = false;
  }
}

async function uninstallSupervisor(): Promise<Response> {
  const response = await ask({
    type: 'question',
    buttons: ['Cancel', 'Uninstall'],
    defaultId: 1,
    cancelId: 0,
    message: 'Remove the background supervisor?',
    detail: 'Apps it started will restart inside this app (a few seconds). Afterwards apps stop when Dev Launcher quits (if "Stop apps on quit" is on).',
  });
  if (response !== 1) return { ok: false, error: 'Cancelled' };
  switching = true;
  let stopped: string[] = [];
  try {
    if (backend.mode === 'supervisor') stopped = handoverIds(await backend.handle({ type: 'handoverStop' }));
    await backend.close({ stopApps: false });
    await agent.uninstall(socketPath());
    await useBackend(await startEmbedded());
    await restartAfterHandover(stopped);
    return { ok: true, data: await supervisorStatus() };
  } finally {
    switching = false;
  }
}

// ---------- dispatch ----------

/** UI-only commands are handled here; everything else goes to the backend (in-process or supervisor). */
async function dispatch(cmd: Command, fromRenderer = false): Promise<Response> {
  try {
    switch (cmd.type) {
      case 'pickFolder': {
        const r = await dialog.showOpenDialog(win ?? (undefined as never), { properties: ['openDirectory'], message: 'Choose a project folder' });
        return { ok: true, data: r.canceled ? null : r.filePaths[0] };
      }
      case 'copyText':
        clipboard.writeText(cmd.text);
        return { ok: true, data: null };
      case 'cliStatus':
        return { ok: true, data: await cliStatus() };
      case 'installCli':
        return { ok: true, data: await installCli() };
      case 'mcpFix':
        return await mcpFix(cmd.id, cmd.client);
      case 'setPort80':
        return await setPort80(cmd.enabled);
      case 'supervisorStatus':
        return { ok: true, data: await supervisorStatus() };
      case 'installSupervisor':
        return await installSupervisor();
      case 'uninstallSupervisor':
        return await uninstallSupervisor();
      case 'confirmRemoveApp': {
        const a = cache.apps.find((x) => x.id === cmd.id);
        const { response } = await dialog.showMessageBox(win ?? (undefined as never), {
          type: 'warning',
          buttons: ['Cancel', 'Remove'],
          defaultId: 0,
          cancelId: 0,
          message: `Remove ${a?.name ?? cmd.id} from Dev Launcher?`,
          detail: 'It will be stopped if running. The project folder is not touched. Keychain secrets stay until you delete them.',
        });
        if (response !== 1) return { ok: false, error: 'Cancelled' };
        return backend.handle({ type: 'removeApp', id: cmd.id });
      }
      case 'killPortHolder': {
        // From the UI we always confirm here, whatever the renderer claims. The CLI asks its own y/N.
        if (fromRenderer || cmd.confirmed !== true) {
          const a = cache.apps.find((x) => x.id === cmd.id);
          const holder = a?.holders.find((h) => h.pid === cmd.pid);
          const { response } = await dialog.showMessageBox(win ?? (undefined as never), {
            type: 'warning',
            buttons: ['Cancel', 'Kill Process'],
            defaultId: 0,
            cancelId: 0,
            message: `Kill ${holder?.appName ?? holder?.command ?? 'process'} (pid ${cmd.pid})?`,
            detail: `It is holding port ${a?.port}, which ${a?.name ?? cmd.id} needs.${holder?.cwd ? `\n\nIts folder: ${holder.cwd}` : ''}\n\nDev Launcher did not start this process. Unsaved work in it may be lost.`,
          });
          if (response !== 1) return { ok: false, error: 'Cancelled' };
        }
        return backend.handle({ ...cmd, confirmed: true });
      }
      case 'setSettings':
        return await setSettings(cmd.patch);
      default:
        return backend.handle(cmd);
    }
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

async function setSettings(patch: Partial<Settings>): Promise<Response> {
  const prev = cache.settings;
  const res = await backend.handle({ type: 'setSettings', patch });
  if (res.ok) {
    cache.settings = res.data as Settings;
    applyLocalSettings(cache.settings, prev);
  }
  return res;
}

// ---------- settings side effects (UI process) ----------

function registerHotkey(accel: string): string | null {
  globalShortcut.unregisterAll();
  if (!accel) return null;
  try {
    if (!globalShortcut.register(accel, () => tray?.popUp())) return `Could not register ${accel} (in use by another app?)`;
  } catch {
    return `Invalid shortcut: ${accel}`;
  }
  return null;
}

/**
 * Register/unregister the login item only when it differs from what macOS has, then read it back:
 * macOS can refuse (e.g. for an app that isn't Developer ID signed), and that must not fail silently.
 */
function syncLoginItem(want: boolean, userChanged: boolean): void {
  if (app.getLoginItemSettings().openAtLogin === want) return;
  app.setLoginItemSettings({ openAtLogin: want });
  if (want && !app.getLoginItemSettings().openAtLogin && (userChanged || !cache.settings.hideDockIcon)) {
    new Notification({
      title: 'Dev Launcher',
      body: 'macOS did not let Dev Launcher add itself to Login Items. Add it in System Settings → General → Login Items.',
    }).show();
  }
}

function applyLocalSettings(s: Settings, prev?: Settings): void {
  if (!prev || prev.hotkey !== s.hotkey) {
    const err = registerHotkey(s.hotkey);
    if (err) new Notification({ title: 'Dev Launcher', body: err }).show();
  }
  if (app.isPackaged && (!prev || prev.launchAtLogin !== s.launchAtLogin)) syncLoginItem(s.launchAtLogin, !!prev);
  if (app.dock && (!prev || prev.hideDockIcon !== s.hideDockIcon)) {
    if (s.hideDockIcon && !windowVisible()) app.dock.hide();
    else void app.dock.show();
  }
  tray?.update(cache.apps, cache.groups);
}

// ---------- URL scheme ----------

/** devlauncher://start/<app|group>, stop, restart, toggle, open, show[/<app>] */
async function handleUrl(raw: string): Promise<void> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return;
  }
  if (url.protocol !== 'devlauncher:') return;
  const action = url.hostname;
  const target = decodeURIComponent(url.pathname.replace(/^\/+|\/+$/g, ''));
  if (action === 'show') return showWindow(target || undefined);
  if (!['start', 'stop', 'restart', 'toggle', 'open'].includes(action) || !target) {
    new Notification({ title: 'Dev Launcher', body: `Unknown link: ${raw}` }).show();
    return;
  }
  const res = await dispatch({ type: 'run', action: action as 'start', target });
  if (!res.ok) new Notification({ title: 'Dev Launcher', body: res.error }).show();
}

app.on('open-url', (e, url) => {
  e.preventDefault();
  if (backend) void handleUrl(url);
  else pendingUrls.push(url);
});

// ---------- backend wiring ----------

let logPending = new Map<string, LogLine[]>();
let logTimer: NodeJS.Timeout | null = null;

function wireBackend(b: Backend): void {
  b.on('state', (apps: AppSnapshot[], groups: GroupConfig[]) => {
    cache.apps = apps;
    cache.groups = groups;
    tray?.update(apps, groups);
    if (win && !win.isDestroyed()) win.webContents.send('dl:state', { apps, groups });
  });
  b.on('stats', (stats) => {
    tray?.updateStats(stats);
    if (windowVisible()) win!.webContents.send('dl:stats', stats);
  });
  b.on('notify', (kind: keyof Settings['notifications'], title: string, body: string, appId: string) => {
    if (!cache.settings.notifications[kind] || !Notification.isSupported()) return;
    const n = new Notification({ title, body, silent: kind === 'restart' });
    n.on('click', () => showWindow(appId || undefined));
    n.show();
  });
  // Batch log lines so a chatty dev server doesn't flood IPC.
  b.on('log', (appId: string, line: LogLine) => {
    if (!windowVisible()) return;
    const list = logPending.get(appId) ?? [];
    list.push(line);
    logPending.set(appId, list);
    if (!logTimer) {
      logTimer = setTimeout(() => {
        logTimer = null;
        const batch: LogEvent[] = [...logPending].map(([id, lines]) => ({ appId: id, lines }));
        logPending = new Map();
        if (win && !win.isDestroyed()) win.webContents.send('dl:logs', batch);
      }, 100);
    }
  });
  b.on('connection', async (up: boolean) => {
    pushStateToWindow();
    tray?.setMode(b.mode, up);
    if (up) await refreshAll(); // after a supervisor restart
  });
}

async function refreshAll(): Promise<void> {
  const [list, groups, settings] = await Promise.all([
    backend.handle({ type: 'list' }),
    backend.handle({ type: 'listGroups' }),
    backend.handle({ type: 'getSettings' }),
  ]);
  if (list.ok) cache.apps = list.data as AppSnapshot[];
  if (groups.ok) cache.groups = groups.data as GroupConfig[];
  if (settings.ok) cache.settings = settings.data as Settings;
  tray?.update(cache.apps, cache.groups);
  pushStateToWindow();
}

async function startEmbedded(): Promise<Backend> {
  const b = new EmbeddedBackend({ dataDir: dataDir(), seedFile: seedFile && fs.existsSync(seedFile) ? seedFile : undefined, version: VERSION });
  wireBackend(b);
  await b.start();
  return b;
}

async function connectRemote(): Promise<Backend> {
  const b = new RemoteBackend(socketPath());
  wireBackend(b);
  await b.start();
  return b;
}

async function useBackend(b: Backend): Promise<void> {
  backend = b;
  lastSampling = null;
  tray?.setMode(b.mode, true);
  await refreshAll();
  applyLocalSettings(cache.settings);
  updateSampling();
}

/** Use the supervisor if one is installed (starting it if needed), otherwise run in-process. */
async function chooseBackend(): Promise<Backend> {
  const st = await agent.status(socketPath());
  if (st.reachable) {
    try {
      const b = await connectRemote();
      const p = await b.handle({ type: 'ping' });
      if (p.ok && (p.data as { mode: string }).mode === 'supervisor') return b;
      await b.close({ stopApps: false });
    } catch {
      /* fall through */
    }
  }
  if (st.installed && !st.stale) {
    await agent.restart();
    for (let i = 0; i < 20 && !(await agent.socketReachable(socketPath())); i++) await new Promise((r) => setTimeout(r, 250));
    try {
      return await connectRemote();
    } catch {
      new Notification({ title: 'Dev Launcher', body: 'The background supervisor is installed but not responding. Running apps in-app for now.' }).show();
    }
  } else if (st.installed && st.stale) {
    new Notification({ title: 'Dev Launcher', body: 'The background supervisor points to a missing app. Reinstall it from Settings.' }).show();
  }
  return startEmbedded();
}

async function cleanupAndExit(): Promise<void> {
  if (cleanedUp) return;
  cleanedUp = true;
  quitting = true;
  globalShortcut.unregisterAll();
  // In supervisor mode the apps keep running: that's the point. In-app mode honors "Stop apps on quit".
  await backend?.close({ stopApps: backend.mode === 'embedded' && cache.settings.stopAppsOnQuit });
  app.exit(0);
}

app.on('second-instance', () => showWindow());

app.whenReady().then(async () => {
  ipcMain.handle('dl:cmd', (e: IpcMainInvokeEvent, cmd: Command) => {
    if (!win || e.sender !== win.webContents) return { ok: false, error: 'Unknown sender' };
    if (switching) return { ok: false, error: 'Switching between in-app and supervisor mode…' };
    return dispatch(cmd, true);
  });
  tray = new TrayController(resourcesDir, {
    dispatch: (cmd) => dispatch(cmd),
    showWindow,
    getSettings: () => cache.settings,
    setSettings: (patch) => void setSettings(patch),
    onMenuVisible: (open) => {
      trayMenuOpen = open;
      updateSampling();
    },
    quit: () => app.quit(),
  });
  // In development the Dock shows Electron's icon; use ours (the packaged app gets it from icon.icns).
  if (!app.isPackaged && app.dock) app.dock.setIcon(path.join(resourcesDir, 'icon.png'));
  if (!app.isPackaged) app.setAsDefaultProtocolClient('devlauncher', process.execPath, [path.resolve(process.argv[1] ?? '.')]);
  else app.setAsDefaultProtocolClient('devlauncher');

  await useBackend(await chooseBackend());
  powerMonitor.on('resume', () => setTimeout(() => void backend.handle({ type: 'recheck' }), 2000));

  const startHidden = cache.settings.hideDockIcon && app.getLoginItemSettings().wasOpenedAtLogin;
  if (!startHidden) win = createWindow();
  for (const u of pendingUrls.splice(0)) void handleUrl(u);
});

app.on('activate', () => showWindow());
app.on('window-all-closed', () => {
  /* stay in the menu bar */
});
app.on('before-quit', (e) => {
  if (cleanedUp) return;
  e.preventDefault();
  void cleanupAndExit();
});
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => void cleanupAndExit());
