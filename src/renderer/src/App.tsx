import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AppConfig, AppSnapshot, GroupConfig } from '../../core/types';
import type { Command, StatsEvent } from '../../core/protocol';
import type { LogLine } from '../../core/LogStore';
import type { Detection } from '../../core/ProjectDetector';
import { AppCard, AppGlyph } from './AppCard';
import { Icon } from './icons';
import { LogDrawer } from './LogDrawer';
import { AppEditor } from './AppEditor';
import { McpPanel } from './McpPanel';
import { GroupView } from './GroupView';
import { SettingsView } from './SettingsView';

const MAX_LINES = 5000;

/** 'all' | 'settings' | 'group:<id>' | 'group:' (new) | <appId> */
type Selection = string;

export function useCommand() {
  const [toast, setToast] = useState<string | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const run = useCallback(async (cmd: Command) => {
    const res = await window.dl.cmd(cmd);
    if (!res.ok && res.error !== 'Cancelled') {
      setToast(res.error);
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setToast(null), 6000);
    }
    return res;
  }, []);
  return { run, toast, clearToast: () => setToast(null) };
}

type Dialog = { kind: 'add'; detection: Detection } | { kind: 'edit'; app: AppConfig } | { kind: 'mcp'; id: string } | null;

export function App() {
  const [apps, setApps] = useState<AppSnapshot[]>([]);
  const [groups, setGroups] = useState<GroupConfig[]>([]);
  const [stats, setStats] = useState<StatsEvent>({});
  const [selected, setSelected] = useState<Selection>('all');
  const [query, setQuery] = useState('');
  const [logApp, setLogApp] = useState<string | null>(null);
  const [logs, setLogs] = useState<Record<string, LogLine[]>>({});
  const [dialog, setDialog] = useState<Dialog>(null);
  const [dragging, setDragging] = useState(false);
  const [mode, setMode] = useState<{ mode: 'embedded' | 'supervisor'; connected: boolean }>({ mode: 'embedded', connected: true });
  const searchRef = useRef<HTMLInputElement>(null);
  const { run, toast, clearToast } = useCommand();

  useEffect(() => {
    void window.dl.cmd({ type: 'list' }).then((r) => r.ok && setApps(r.data as AppSnapshot[]));
    void window.dl.cmd({ type: 'listGroups' }).then((r) => r.ok && setGroups(r.data as GroupConfig[]));
    const offState = window.dl.onState((e) => {
      setApps(e.apps);
      setGroups(e.groups);
    });
    const offStats = window.dl.onStats(setStats);
    const offLogs = window.dl.onLogs((batch) =>
      setLogs((prev) => {
        const next = { ...prev };
        for (const { appId, lines } of batch) {
          if (!next[appId]) continue; // only keep logs for apps whose drawer was opened
          const merged = next[appId].concat(lines);
          next[appId] = merged.length > MAX_LINES ? merged.slice(-MAX_LINES) : merged;
        }
        return next;
      }),
    );
    const offFocus = window.dl.onFocus((id) => setSelected(id));
    const offMode = window.dl.onMode(setMode);
    return () => {
      offState();
      offStats();
      offLogs();
      offFocus();
      offMode();
    };
  }, []);

  const openLogs = useCallback(async (id: string | null) => {
    setLogApp(id);
    if (!id) return;
    const r = await window.dl.cmd({ type: 'logs', id });
    if (r.ok) setLogs((prev) => ({ ...prev, [id]: r.data as LogLine[] }));
  }, []);

  const addFromFolder = useCallback(
    async (dir: string | null) => {
      if (!dir) {
        const r = await run({ type: 'pickFolder' });
        if (!r.ok || !r.data) return;
        dir = r.data as string;
      }
      const r = await run({ type: 'detectProject', dir });
      if (r.ok) setDialog({ kind: 'add', detection: r.data as Detection });
    },
    [run],
  );

  useEffect(() => {
    // Dev-only automation hook (stripped from production builds by Vite's DEV constant).
    if (import.meta.env.DEV) (window as unknown as { __dl: unknown }).__dl = { addFromFolder, setSelected };
  }, [addFromFolder]);

  const editApp = useCallback(
    async (id: string) => {
      const r = await run({ type: 'getConfig', id });
      if (r.ok) setDialog({ kind: 'edit', app: r.data as AppConfig });
    },
    [run],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (dialog) return;
      if (e.metaKey && e.key === 'f') {
        e.preventDefault();
        searchRef.current?.focus();
      } else if (e.metaKey && e.key === 'n') {
        e.preventDefault();
        void addFromFolder(null);
      } else if (e.metaKey && e.key === ',') {
        e.preventDefault();
        setSelected('settings');
      } else if (e.key === 'Escape') {
        if (document.activeElement === searchRef.current) {
          setQuery('');
          searchRef.current?.blur();
        } else if (logApp) setLogApp(null);
      } else if (e.metaKey && e.key === 'l') {
        const id = apps.some((a) => a.id === selected) ? selected : null;
        if (id) {
          e.preventDefault();
          void openLogs(logApp === id ? null : id);
        }
      } else if (e.metaKey && /^[1-9]$/.test(e.key)) {
        const a = apps[Number(e.key) - 1];
        if (a) {
          e.preventDefault();
          setSelected(a.id);
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [logApp, selected, openLogs, dialog, apps, addFromFolder]);

  // Drag a project folder anywhere onto the window to add it.
  const onDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setDragging(false);
    const file = e.dataTransfer.files[0];
    if (file) void addFromFolder(window.dl.pathForFile(file));
  };

  const group = selected.startsWith('group:') ? (groups.find((g) => `group:${g.id}` === selected) ?? (selected === 'group:' ? { id: '', name: '', appIds: [], waitForHealthy: true } : null)) : null;

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return apps.filter(
      (a) =>
        (selected === 'all' || a.id === selected || (group && group.appIds.includes(a.id))) &&
        (!q || a.name.toLowerCase().includes(q) || a.id.includes(q) || String(a.activePort ?? a.port).includes(q)),
    );
  }, [apps, selected, query, group]);

  const running = apps.filter((a) => a.status === 'running').length;
  const logSnap = apps.find((a) => a.id === logApp) ?? null;
  const mcpSnap = dialog?.kind === 'mcp' ? apps.find((a) => a.id === dialog.id) : null;
  const title = selected === 'all' ? 'All Apps' : selected === 'settings' ? 'Settings' : group ? group.name || 'New Group' : apps.find((a) => a.id === selected)?.name;

  return (
    <div
      className={`shell ${dragging ? 'dragging' : ''}`}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes('Files')) {
          e.preventDefault();
          setDragging(true);
        }
      }}
      onDragLeave={(e) => e.currentTarget === e.target && setDragging(false)}
      onDrop={onDrop}
    >
      <aside className="sidebar">
        <div className="sidebar-drag" />
        <div className="sidebar-section">Apps</div>
        <button className={`side-item ${selected === 'all' ? 'active' : ''}`} onClick={() => setSelected('all')}>
          <Icon name="grid" className="side-icon" />
          <span className="side-label">All Apps</span>
          <span className="side-count">{running ? `${running}/${apps.length}` : apps.length}</span>
        </button>
        {apps.map((a, i) => (
          <button key={a.id} className={`side-item ${selected === a.id ? 'active' : ''}`} onClick={() => setSelected(a.id)} title={`${a.cwd}  (⌘${i + 1})`}>
            <AppGlyph app={a} size={18} badge />
            <span className="side-label">{a.name}</span>
            <span className="side-count">:{a.activePort ?? a.port}</span>
          </button>
        ))}
        <button className="side-item add" onClick={() => addFromFolder(null)} title="Add an app (⌘N), or drop a project folder on the window">
          <Icon name="plus" className="side-icon" />
          <span className="side-label">Add App…</span>
        </button>

        <div className="sidebar-section">Groups</div>
        {groups.map((g) => {
          const up = apps.filter((a) => g.appIds.includes(a.id) && a.status === 'running').length;
          return (
            <button key={g.id} className={`side-item ${selected === `group:${g.id}` ? 'active' : ''}`} onClick={() => setSelected(`group:${g.id}`)}>
              <Icon name="stack" className="side-icon" />
              <span className="side-label">{g.name}</span>
              <span className="side-count">
                {up}/{g.appIds.length}
              </span>
            </button>
          );
        })}
        <button className={`side-item add ${selected === 'group:' ? 'active' : ''}`} onClick={() => setSelected('group:')}>
          <Icon name="plus" className="side-icon" />
          <span className="side-label">New Group</span>
        </button>

        <div className="sidebar-fill" />
        {mode.mode === 'supervisor' && (
          <div className={`mode-pill ${mode.connected ? '' : 'down'}`} title="Apps run in the background supervisor and survive quitting this app">
            <span className={`dot ${mode.connected ? 'dot-running' : 'dot-error'}`} />
            {mode.connected ? 'Background supervisor' : 'Supervisor: reconnecting…'}
          </div>
        )}
        <button className={`side-item ${selected === 'settings' ? 'active' : ''}`} onClick={() => setSelected('settings')}>
          <Icon name="gear" className="side-icon" />
          <span className="side-label">Settings</span>
          <span className="side-count">⌘,</span>
        </button>
      </aside>

      <main className="main">
        <header className="toolbar">
          <h1>{title}</h1>
          <div className="toolbar-spacer" />
          {selected !== 'settings' && (
            <>
              <label className="search">
                <Icon name="search" size={13} />
                <input ref={searchRef} placeholder="Search" aria-label="Search apps (⌘F)" value={query} onChange={(e) => setQuery(e.target.value)} />
                {query && (
                  <button className="search-clear" onClick={() => setQuery('')} aria-label="Clear search">
                    <Icon name="close" size={10} />
                  </button>
                )}
              </label>
              <div className="button-group">
                <button className="btn" onClick={() => run({ type: 'startAll' })} title="Start every app">
                  <Icon name="play" size={11} />
                  Start All
                </button>
                <button className="btn" onClick={() => run({ type: 'stopAll' })} title="Stop every running app">
                  <Icon name="stop" size={11} />
                  Stop All
                </button>
              </div>
            </>
          )}
        </header>

        <section className="content">
          {selected === 'settings' ? (
            <SettingsView run={run} />
          ) : (
            <>
              {group && (
                <GroupView
                  group={group}
                  apps={apps}
                  run={run}
                  onSaved={(id) => setSelected(`group:${id}`)}
                  onDeleted={() => setSelected('all')}
                />
              )}
              {apps.length === 0 && (
                <div className="empty">
                  <div className="empty-art">
                    <Icon name="folder" size={30} />
                  </div>
                  <div className="empty-title">Add your first app</div>
                  <p>Drop a project folder anywhere on this window. Dev Launcher reads its package.json, port and MCP setup for you.</p>
                  <button className="btn primary" onClick={() => addFromFolder(null)}>
                    <Icon name="plus" size={12} />
                    Choose Folder…
                  </button>
                </div>
              )}
              {apps.length > 0 && visible.length === 0 && !group && <div className="empty">No apps match “{query}”.</div>}
              <div className="grid">
                {visible.map((a) => (
                  <AppCard
                    key={a.id}
                    app={a}
                    run={run}
                    usage={stats[a.id]}
                    logsOpen={logApp === a.id}
                    onToggleLogs={() => void openLogs(logApp === a.id ? null : a.id)}
                    onEdit={() => void editApp(a.id)}
                    onMcp={() => setDialog({ kind: 'mcp', id: a.id })}
                  />
                ))}
              </div>
            </>
          )}
        </section>

        {logSnap && selected !== 'settings' && (
          <LogDrawer
            app={logSnap}
            run={run}
            lines={logs[logSnap.id] ?? []}
            onClose={() => setLogApp(null)}
            onClear={async () => {
              await run({ type: 'clearLogs', id: logSnap.id });
              setLogs((prev) => ({ ...prev, [logSnap.id]: [] }));
            }}
          />
        )}

        {toast && (
          <div className="toast" onClick={clearToast}>
            {toast}
          </div>
        )}
      </main>

      {dragging && (
        <div className="drop-hint">
          <Icon name="folder" size={28} />
          Drop a project folder to add it
        </div>
      )}

      {(dialog?.kind === 'add' || dialog?.kind === 'edit') && (
        <AppEditor
          key={dialog.kind === 'add' ? dialog.detection.id : dialog.app.id}
          mode={dialog.kind === 'add' ? { kind: 'add', detection: dialog.detection } : { kind: 'edit', app: dialog.app }}
          run={run}
          onClose={() => setDialog(null)}
          onSaved={(id) => setSelected(id)}
        />
      )}
      {mcpSnap && <McpPanel app={mcpSnap} run={run} onClose={() => setDialog(null)} />}
    </div>
  );
}
