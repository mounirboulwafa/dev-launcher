import { useEffect, useState } from 'react';
import type { NotificationPrefs, Settings } from '../../core/types';
import { Field, Toggle, type Run } from './ui';

/** Turn a keydown into an Electron accelerator string. */
function accelerator(e: React.KeyboardEvent): string | null {
  const mods = [e.ctrlKey && 'Control', e.altKey && 'Alt', e.shiftKey && 'Shift', e.metaKey && 'Command'].filter(Boolean) as string[];
  const k = e.key;
  if (['Control', 'Alt', 'Shift', 'Meta'].includes(k)) return null;
  const key = k === ' ' ? 'Space' : k.length === 1 ? k.toUpperCase() : k;
  if (!mods.length) return null;
  return [...mods, key].join('+');
}

const PRETTY: Record<string, string> = { Control: '⌃', Alt: '⌥', Shift: '⇧', Command: '⌘', Space: 'Space' };

export function SettingsView({ run }: { run: Run }) {
  const [s, setS] = useState<Settings | null>(null);
  const [recording, setRecording] = useState(false);
  const [cli, setCli] = useState<{ installed: boolean; path: string | null; onPath: boolean; target: string } | null>(null);
  const [cliMsg, setCliMsg] = useState<string | null>(null);
  const [proxy, setProxy] = useState<{ running: boolean; port: number | null; error: string | null; port80Active: boolean } | null>(null);
  const [proxyPort, setProxyPort] = useState('');
  const [sup, setSup] = useState<{
    installed: boolean;
    loaded: boolean;
    pid: number | null;
    reachable: boolean;
    stale: boolean;
    mode: string;
    version: string | null;
    uiVersion: string;
    plistPath: string;
  } | null>(null);
  const [supBusy, setSupBusy] = useState(false);
  const [supMsg, setSupMsg] = useState<string | null>(null);
  const refreshSup = async () => {
    const r = await run({ type: 'supervisorStatus' });
    if (r.ok) setSup(r.data as typeof sup);
  };
  const refreshProxy = async () => {
    const r = await run({ type: 'proxyStatus' });
    if (r.ok) setProxy(r.data as typeof proxy);
  };

  useEffect(() => {
    void run({ type: 'getSettings' }).then((r) => r.ok && setS(r.data as Settings));
    void run({ type: 'cliStatus' }).then((r) => r.ok && setCli(r.data as typeof cli));
    void refreshProxy();
    void refreshSup();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [run]);
  useEffect(() => {
    if (s) setProxyPort(String(s.proxy.port));
  }, [s?.proxy.port]);

  if (!s) return null;
  const update = async (patch: Partial<Settings>) => {
    const r = await run({ type: 'setSettings', patch });
    if (r.ok) setS(r.data as Settings);
    await refreshProxy();
  };
  const example = `http://myapp.localhost${proxy?.port80Active ? '' : `:${s.proxy.port}`}`;
  const notif = (k: keyof NotificationPrefs, label: string) => (
    <Toggle checked={s.notifications[k]} onChange={(v) => update({ notifications: { ...s.notifications, [k]: v } })} label={label} />
  );

  return (
    <div className="settings">
      <Field label="General">
        <Toggle
          checked={s.stopAppsOnQuit}
          onChange={(v) => update({ stopAppsOnQuit: v })}
          label={sup?.mode === 'supervisor' ? 'Stop apps when quitting (not used: the supervisor keeps them running)' : 'Stop apps Dev Launcher started when it quits'}
        />
        <Toggle checked={s.launchAtLogin} onChange={(v) => update({ launchAtLogin: v })} label="Launch at login (packaged app only)" />
        <Toggle checked={s.hideDockIcon} onChange={(v) => update({ hideDockIcon: v })} label="Menu-bar only (hide Dock icon while the window is closed)" />
      </Field>
      <Field
        label="Background"
        hint={
          <>
            With the supervisor, a LaunchAgent owns your apps, the proxy and the CLI, so they keep running when this app quits or crashes, and
            start at login. Its log: <code>logs/supervisor.log</code> in the data folder.
          </>
        }
      >
        {sup && (
          <div className="row wrap">
            <span className={`badge ${sup.mode === 'supervisor' ? 'ok' : ''}`}>{sup.mode === 'supervisor' ? 'Running in the background supervisor' : 'Running inside this app'}</span>
            {sup.installed && (
              <span className="muted">
                LaunchAgent {sup.loaded ? `loaded${sup.pid ? `, pid ${sup.pid}` : ''}` : 'not loaded'}
                {sup.version && sup.version !== sup.uiVersion ? ` · version ${sup.version} ≠ app ${sup.uiVersion}, reinstall to update` : ''}
                {sup.stale ? ' · points to a missing app, reinstall' : ''}
              </span>
            )}
            <div className="spacer" />
            <button
              className="btn small"
              disabled={supBusy}
              onClick={async () => {
                setSupBusy(true);
                setSupMsg(null);
                const r = await run({ type: sup.mode === 'supervisor' ? 'uninstallSupervisor' : 'installSupervisor' });
                setSupBusy(false);
                if (r.ok) setSupMsg(sup.mode === 'supervisor' ? 'Supervisor removed. Apps now run inside this app.' : 'Supervisor installed. Apps now survive quitting this app.');
                await refreshSup();
              }}
            >
              {supBusy ? 'Working…' : sup.mode === 'supervisor' ? 'Uninstall…' : 'Install…'}
            </button>
          </div>
        )}
        {supMsg && <div className="msg notice">{supMsg}</div>}
      </Field>
      <Field
        label="Hostname proxy"
        hint={
          <>
            Stable names instead of ports, e.g. <code>{example}</code>. Each app's hostname follows its current port, so bookmarks keep
            working. Listens on 127.0.0.1 only.
          </>
        }
      >
        <Toggle checked={s.proxy.enabled} onChange={(v) => update({ proxy: { ...s.proxy, enabled: v } })} label="Serve apps at <name>.localhost" />
        <div className="row">
          <span className="muted">Port</span>
          <input
            className="text mono narrow"
            value={proxyPort}
            onChange={(e) => setProxyPort(e.target.value.replace(/\D/g, ''))}
            onBlur={() => Number(proxyPort) !== s.proxy.port && update({ proxy: { ...s.proxy, port: Number(proxyPort) } })}
            onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
          />
          {proxy && (
            <span className={proxy.running ? 'muted' : 'error-text'}>
              {proxy.running ? `running on 127.0.0.1:${proxy.port}` : (proxy.error ?? 'stopped')}
            </span>
          )}
        </div>
        <div className="row">
          <Toggle
            checked={s.proxy.port80}
            onChange={async (v) => {
              await run({ type: 'setPort80', enabled: v });
              const r = await run({ type: 'getSettings' });
              if (r.ok) setS(r.data as Settings);
              await refreshProxy();
            }}
            label="Also answer on port 80 (no :port in URLs; asks for your admin password)"
          />
        </div>
        {s.proxy.port80 && proxy && !proxy.port80Active && (
          <div className="msg error">Port 80 redirect is on in settings but not active (it resets when the Mac restarts). Toggle it off and on again.</div>
        )}
      </Field>
      <Field label="Saved logs" hint="Per app, in the Dev Launcher data folder. Secrets are redacted before writing.">
        <div className="row">
          <span className="muted">Keep</span>
          <input
            className="text mono tiny"
            value={s.logs.files}
            onChange={(e) => update({ logs: { ...s.logs, files: Math.max(1, Math.min(50, Number(e.target.value.replace(/\D/g, '')) || 1)) } })}
          />
          <span className="muted">files of</span>
          <input
            className="text mono tiny"
            value={s.logs.sizeMb}
            onChange={(e) => update({ logs: { ...s.logs, sizeMb: Math.max(1, Math.min(100, Number(e.target.value.replace(/\D/g, '')) || 1)) } })}
          />
          <span className="muted">MB per app</span>
        </div>
      </Field>
      <Field label="Global shortcut" hint="Opens the menu-bar menu from anywhere.">
        <div className="row">
          <input
            className={`text mono hotkey ${recording ? 'recording' : ''}`}
            readOnly
            value={recording ? 'Press a shortcut…' : s.hotkey ? s.hotkey.split('+').map((p) => PRETTY[p] ?? p).join(' ') : 'None'}
            onFocus={() => setRecording(true)}
            onBlur={() => setRecording(false)}
            onKeyDown={(e) => {
              e.preventDefault();
              if (e.key === 'Escape') return (e.target as HTMLInputElement).blur();
              const acc = accelerator(e);
              if (acc) {
                void update({ hotkey: acc });
                (e.target as HTMLInputElement).blur();
              }
            }}
          />
          <button className="btn small" onClick={() => update({ hotkey: '' })}>
            Clear
          </button>
          <button className="btn small" onClick={() => update({ hotkey: 'Control+Alt+Space' })}>
            Default
          </button>
        </div>
      </Field>
      <Field label="Notifications">
        {notif('crash', 'App crashed')}
        {notif('restart', 'App restarted automatically')}
        {notif('giveUp', 'Auto-restart gave up')}
        {notif('port', 'Port conflict / fell back to another port')}
        {notif('drift', 'MCP config out of date')}
      </Field>
      <Field label="Command line" hint={<>Talks to Dev Launcher over a private socket. Try <code>dl list</code>, <code>dl start myapp</code>, <code>dl logs myapp -f</code>.</>}>
        <div className="row">
          {cli?.installed ? (
            <span>
              Installed at <code>{cli.path}</code>
              {!cli.onPath && <span className="error-text"> (not on your PATH)</span>}
            </span>
          ) : (
            <span className="muted">Not installed</span>
          )}
          <div className="spacer" />
          <button
            className="btn small"
            onClick={async () => {
              const r = await run({ type: 'installCli' });
              if (r.ok) setCliMsg(r.data as string);
              const st = await run({ type: 'cliStatus' });
              if (st.ok) setCli(st.data as typeof cli);
            }}
          >
            {cli?.installed ? 'Reinstall' : 'Install dl'}
          </button>
        </div>
        {cliMsg && <div className="msg notice">{cliMsg}</div>}
      </Field>
      <Field label="Links" hint="Shortcuts, Raycast and scripts can open these (works once the app is packaged and installed).">
        <div>
          <code>devlauncher://start/&lt;app or group&gt;</code>, also <code>stop</code>, <code>restart</code>, <code>open</code>, <code>show</code>
        </div>
      </Field>
    </div>
  );
}
