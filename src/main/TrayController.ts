import path from 'node:path';
import { Menu, Tray, clipboard, nativeImage, type MenuItemConstructorOptions, type NativeImage } from 'electron';
import type { AppSnapshot, AppStatus, GroupConfig, Settings } from '../core/types';
import type { Command } from '../core/protocol';
import type { ResourceUsage } from '../core/ResourceSampler';

export interface TrayHandlers {
  dispatch: (cmd: Command) => Promise<unknown>;
  showWindow: (focusAppId?: string) => void;
  getSettings: () => Settings;
  setSettings: (patch: Partial<Settings>) => void;
  onMenuVisible: (open: boolean) => void;
  quit: () => void;
}

const STATUS_LABEL: Record<AppStatus, string> = {
  stopped: 'stopped',
  starting: 'starting…',
  running: 'running',
  stopping: 'stopping…',
  error: 'error',
  'port-in-use': 'port in use',
};

function dotFor(status: AppStatus): 'green' | 'yellow' | 'red' | 'grey' {
  if (status === 'running') return 'green';
  if (status === 'starting' || status === 'stopping') return 'yellow';
  if (status === 'error' || status === 'port-in-use') return 'red';
  return 'grey';
}

export function formatUsage(u: ResourceUsage | undefined): string {
  if (!u) return '';
  const mem = u.memMb >= 1024 ? `${(u.memMb / 1024).toFixed(1)} GB` : `${Math.round(u.memMb)} MB`;
  return `${Math.round(u.cpu)}% · ${mem}`;
}

export class TrayController {
  private tray: Tray;
  private glyphs: { idle: NativeImage; active: NativeImage };
  private glyphActive = false;
  private dots = new Map<string, NativeImage>();
  private apps: AppSnapshot[] = [];
  private groups: GroupConfig[] = [];
  private stats: Record<string, ResourceUsage> = {};
  private menuOpen = false;
  private dirty = false;
  private mode: 'embedded' | 'supervisor' = 'embedded';
  private connected = true;

  constructor(
    resourcesDir: string,
    private readonly h: TrayHandlers,
  ) {
    const load = (name: string) => {
      const img = nativeImage.createFromPath(path.join(resourcesDir, name));
      img.setTemplateImage(true);
      return img;
    };
    // Idle glyph has a hollow status light; it fills in while any app is running.
    this.glyphs = { idle: load('trayTemplate.png'), active: load('trayActiveTemplate.png') };
    this.tray = new Tray(this.glyphs.idle);
    this.tray.setToolTip('Dev Launcher');
    for (const c of ['green', 'yellow', 'red', 'grey']) {
      this.dots.set(c, nativeImage.createFromPath(path.join(resourcesDir, `dot-${c}.png`)));
    }
    this.render();
  }

  update(apps: AppSnapshot[], groups: GroupConfig[] = this.groups): void {
    this.apps = apps;
    this.groups = groups;
    this.render();
  }

  updateStats(stats: Record<string, ResourceUsage>): void {
    this.stats = stats;
    // Rebuilding an open menu closes it on macOS; refresh after it closes instead.
    if (this.menuOpen) this.dirty = true;
    else this.render();
  }

  setMode(mode: 'embedded' | 'supervisor', connected: boolean): void {
    this.mode = mode;
    this.connected = connected;
    this.render();
  }

  popUp(): void {
    this.tray.popUpContextMenu();
  }

  /** Development automation: where the menu-bar item is, and closing a menu opened by popUp(). */
  bounds(): Electron.Rectangle {
    return this.tray.getBounds();
  }

  closeMenu(): void {
    this.tray.closeContextMenu();
  }

  private run(cmd: Command): void {
    void this.h.dispatch(cmd);
  }

  private render(): void {
    if (this.menuOpen) {
      this.dirty = true;
      return;
    }
    const running = this.apps.filter((a) => a.status === 'running').length;
    this.tray.setTitle(running ? String(running) : '', { fontType: 'monospacedDigit' });
    if (this.glyphActive !== running > 0) {
      this.glyphActive = running > 0;
      this.tray.setImage(this.glyphActive ? this.glyphs.active : this.glyphs.idle);
    }

    const port = (a: AppSnapshot) => a.activePort ?? a.port;
    const appRows: MenuItemConstructorOptions[] = this.apps.map((a) => {
      const usage = a.status === 'running' ? formatUsage(this.stats[a.id]) : '';
      return {
        label: a.name,
        sublabel: [STATUS_LABEL[a.status], `:${port(a)}`, usage, a.lazyStart && a.status === 'stopped' ? 'starts on visit' : ''].filter(Boolean).join(' · '),
        toolTip: a.message ?? a.restartInfo ?? undefined,
        icon: this.dots.get(dotFor(a.status)),
        enabled: a.status !== 'stopping',
        click: () => this.run({ type: 'toggle', id: a.id }),
      };
    });

    const perApp: MenuItemConstructorOptions[] = this.apps.map((a) => {
      const active = a.status === 'running' || a.status === 'starting';
      return {
        label: a.name,
        icon: this.dots.get(dotFor(a.status)),
        submenu: [
          { label: active ? 'Stop' : 'Start', click: () => this.run({ type: active ? 'stop' : 'start', id: a.id }) },
          { label: 'Restart', enabled: a.status === 'running' || a.status === 'error', click: () => this.run({ type: 'restart', id: a.id }) },
          { type: 'separator' },
          { label: 'Open in Browser', enabled: a.status === 'running', click: () => this.run({ type: 'open', id: a.id }) },
          { label: 'Copy URL', click: () => clipboard.writeText(a.url) },
          { label: `Port ${port(a)}${a.activePort && a.activePort !== a.port ? ` (preferred ${a.port})` : ''}`, enabled: false },
          ...(a.message ? [{ label: a.message.slice(0, 80), enabled: false } as MenuItemConstructorOptions] : []),
          ...(a.restartInfo ? [{ label: a.restartInfo, enabled: false } as MenuItemConstructorOptions] : []),
          { type: 'separator' },
          { label: 'Show in Dev Launcher', click: () => this.h.showWindow(a.id) },
        ],
      };
    });

    const groupRows: MenuItemConstructorOptions[] = this.groups.map((g) => {
      const members = this.apps.filter((a) => g.appIds.includes(a.id));
      const up = members.filter((a) => a.status === 'running').length;
      return {
        label: g.name,
        sublabel: `${up}/${members.length} running`,
        submenu: [
          { label: 'Start Group', click: () => this.run({ type: 'run', action: 'start', target: g.id }) },
          { label: 'Stop Group', click: () => this.run({ type: 'run', action: 'stop', target: g.id }) },
          { label: 'Restart Group', click: () => this.run({ type: 'run', action: 'restart', target: g.id }) },
        ],
      };
    });

    const settings = this.h.getSettings();
    const template: MenuItemConstructorOptions[] = [
      { label: running ? `Dev Launcher: ${running} running` : 'Dev Launcher', enabled: false },
      ...(this.mode === 'supervisor'
        ? [{ label: this.connected ? 'Background supervisor: connected' : 'Background supervisor: reconnecting…', enabled: false } as MenuItemConstructorOptions]
        : []),
      { type: 'separator' },
      ...(appRows.length ? appRows : [{ label: 'No apps yet', enabled: false }]),
      ...(groupRows.length ? [{ type: 'separator' } as MenuItemConstructorOptions, { label: 'Groups', enabled: false }, ...groupRows] : []),
      { type: 'separator' },
      { label: 'App Actions', submenu: perApp.length ? perApp : [{ label: 'No apps', enabled: false }] },
      { label: 'Start All', click: () => this.run({ type: 'startAll' }) },
      { label: 'Stop All', click: () => this.run({ type: 'stopAll' }) },
      { type: 'separator' },
      { label: 'Show Dev Launcher', click: () => this.h.showWindow() },
      { label: 'Settings…', click: () => this.h.showWindow('settings') },
      ...(this.mode === 'embedded'
        ? [
            {
              label: 'Stop Apps on Quit',
              type: 'checkbox',
              checked: settings.stopAppsOnQuit,
              click: (item) => this.h.setSettings({ stopAppsOnQuit: item.checked }),
            } as MenuItemConstructorOptions,
          ]
        : []),
      { type: 'separator' },
      {
        label: this.mode === 'supervisor' ? 'Quit Dev Launcher (apps keep running)' : 'Quit Dev Launcher',
        accelerator: 'CommandOrControl+Q',
        click: () => this.h.quit(),
      },
    ];
    const menu = Menu.buildFromTemplate(template);
    menu.on('menu-will-show', () => {
      this.menuOpen = true;
      this.h.onMenuVisible(true);
    });
    menu.on('menu-will-close', () => {
      this.menuOpen = false;
      this.h.onMenuVisible(false);
      if (this.dirty) {
        this.dirty = false;
        setTimeout(() => this.render(), 0);
      }
    });
    this.tray.setContextMenu(menu);
  }
}
