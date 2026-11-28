import { useEffect, useState } from 'react';
import type { AppSnapshot, AppStatus } from '../../core/types';
import type { Command, Response } from '../../core/protocol';
import type { ResourceUsage } from '../../core/ResourceSampler';
import { formatUsage } from './ui';
import { Icon } from './icons';

const LABEL: Record<AppStatus, string> = {
  stopped: 'Stopped',
  starting: 'Starting…',
  running: 'Running',
  stopping: 'Stopping…',
  error: 'Error',
  'port-in-use': 'Port in use',
};

export function StatusDot({ status }: { status: AppStatus }) {
  return <span className={`dot dot-${status}`} aria-label={LABEL[status]} />;
}

/** App icon (favicon/logo found in the project) or its initial, with an optional status light. */
export function AppGlyph({ app, size, badge }: { app: AppSnapshot; size: number; badge?: boolean }) {
  const icon = useIcon(app.id);
  return (
    <span className="app-glyph" style={{ width: size, height: size, borderRadius: Math.round(size * 0.24), fontSize: Math.round(size * 0.45) }}>
      {icon ? <img src={icon} alt="" /> : <span>{app.name.slice(0, 1).toUpperCase()}</span>}
      {badge && <span className={`glyph-badge dot dot-${app.status}`} aria-label={LABEL[app.status]} />}
    </span>
  );
}

function useIcon(id: string): string | null {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    void window.dl.cmd({ type: 'icon', id }).then((r) => r.ok && setSrc(r.data as string | null));
  }, [id]);
  return src;
}

function uptime(startedAt: number | null, now: number): string | null {
  if (!startedAt) return null;
  const s = Math.max(0, Math.round((now - startedAt) / 1000));
  if (s < 60) return `up ${s}s`;
  if (s < 3600) return `up ${Math.floor(s / 60)}m`;
  return `up ${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

function useNow(ms: number): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), ms);
    return () => window.clearInterval(t);
  }, [ms]);
  return now;
}

interface Props {
  app: AppSnapshot;
  run: (cmd: Command) => Promise<Response>;
  logsOpen: boolean;
  onToggleLogs: () => void;
  usage?: ResourceUsage;
  onEdit: () => void;
  onMcp: () => void;
}

export function AppCard({ app, run, logsOpen, onToggleLogs, usage, onEdit, onMcp }: Props) {
  const now = useNow(15000);
  const [portText, setPortText] = useState(String(app.port));
  const [portError, setPortError] = useState<string | null>(null);

  useEffect(() => setPortText(String(app.port)), [app.port]);

  const active = app.status === 'running' || app.status === 'starting';
  const busy = app.status === 'stopping';

  const commitPort = async () => {
    const n = Number(portText);
    if (n === app.port) return setPortError(null);
    const res = await run({ type: 'setPort', id: app.id, port: n });
    if (!res.ok) {
      setPortError(res.error);
      setPortText(String(app.port));
    } else setPortError(null);
  };

  return (
    <article className={`card status-${app.status}`}>
      <div className="card-head">
        <AppGlyph app={app} size={40} />
        <div className="card-title">
          <h2>{app.name}</h2>
          <div className="card-sub">
            <StatusDot status={app.status} />
            <span>{LABEL[app.status]}</span>
            {app.lazyStart && app.status === 'stopped' && (
              <span className="badge" title="Starts when you open its .localhost address">
                starts on visit
              </span>
            )}
            {app.idleStopIn != null && (
              <span className="badge" title="Stops when no requests arrive through the proxy for this long">
                idle stop in {Math.ceil(app.idleStopIn / 60)}m
              </span>
            )}
            {app.adopted && (
              <span className="badge" title="Was already running; Dev Launcher took over control">
                adopted
              </span>
            )}
            {app.pid && <span className="muted">pid {app.pid}</span>}
            {app.status === 'running' && uptime(app.startedAt, now) && (
              <span className="muted">{uptime(app.startedAt, now)}</span>
            )}
            {usage && (app.status === 'running' || app.status === 'starting') && <span className="muted">{formatUsage(usage)}</span>}
          </div>
        </div>
        <button
          className={`btn toggle ${active ? 'stop' : 'start'}`}
          disabled={busy}
          onClick={() => run({ type: active ? 'stop' : 'start', id: app.id })}
        >
          <Icon name={active ? 'stop' : 'play'} size={11} />
          {busy ? 'Stopping…' : active ? 'Stop' : 'Start'}
        </button>
      </div>

      <div className="card-row">
        <label className="port">
          <span>Port</span>
          <input
            value={portText}
            inputMode="numeric"
            onChange={(e) => setPortText(e.target.value.replace(/[^0-9]/g, ''))}
            onBlur={commitPort}
            onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
          />
        </label>
        <button className="btn small ghost" onClick={() => run({ type: 'findFreePort', id: app.id })} title="Pick a port nothing is listening on">
          Find free
        </button>
        {app.activePort && app.activePort !== app.port && <span className="muted">now on :{app.activePort}</span>}
        {active && app.activePort === app.port && Number(portText) !== app.port && (
          <span className="muted">applies on restart</span>
        )}
        <div className="spacer" />
        <a
          className={`url ${app.status === 'running' ? '' : 'disabled'}`}
          onClick={() => app.status === 'running' && run({ type: 'open', id: app.id })}
          title={app.proxyUrl ? `${app.url}  (direct: ${app.directUrl})` : app.url}
        >
          {app.url.replace(/^https?:\/\//, '')}
          {app.status === 'running' && <Icon name="open" size={11} />}
        </a>
      </div>
      {portError && <div className="msg error">{portError}</div>}

      {app.message && <div className={`msg ${app.status === 'error' || app.status === 'port-in-use' ? 'error' : ''}`}>{app.message}</div>}
      {app.notice && <div className="msg notice">{app.notice}</div>}
      {app.restartInfo && <div className="msg notice">{app.restartInfo}</div>}

      {app.holders.length > 0 && (app.status === 'port-in-use' || app.status === 'stopped') && (
        <div className="holders">
          {app.status === 'stopped' && <div className="muted">Port {app.port} is currently used by another process:</div>}
          {app.holders.map((h) => (
            <div key={h.pid} className="holder">
              <div className="holder-info">
                <div>
                  <strong>{h.appName ?? h.command}</strong>{' '}
                  <span className="muted">
                    {h.appName ? `${h.command} · ` : ''}pid {h.pid}
                  </span>
                </div>
                {h.cwd && (
                  <div className="muted ellipsis" title={h.cwd}>
                    {h.cwd.replace(/^\/Users\/[^/]+/, '~')}
                  </div>
                )}
              </div>
              <div className="spacer" />
              {h.pid > 0 && (
                <button className="btn small danger" onClick={() => run({ type: 'killPortHolder', id: app.id, pid: h.pid, confirmed: true })}>
                  Kill…
                </button>
              )}
            </div>
          ))}
          {app.status === 'port-in-use' && (
            <div className="holder-actions">
              <button className="btn small" onClick={() => run({ type: 'useAnotherPort', id: app.id })}>
                Use another port
              </button>
              <button className="btn small" onClick={() => run({ type: 'dismiss', id: app.id })}>
                Dismiss
              </button>
            </div>
          )}
        </div>
      )}

      {app.strays.map((s) => (
        <div key={s.pid} className="msg notice holder">
          <span>
            Already running on <strong>:{s.port}</strong> ({s.command}, pid {s.pid}).
          </span>
          <div className="spacer" />
          <button className="btn small" onClick={() => run({ type: 'adopt', id: app.id, pid: s.pid, port: s.port })}>
            Adopt
          </button>
        </div>
      ))}

      {app.lastLines.length > 0 && <pre className="last-lines">{app.lastLines.join('\n')}</pre>}

      {app.project && (app.project.isGit || app.project.needsInstall || app.project.nodeOk === false || app.installing) && (
        <div className="project-row">
          {app.project.isGit && (
            <span className="badge" title={app.project.dirty ? `${app.project.dirty} changed file(s)` : 'Clean working tree'}>
              ⎇ {app.project.branch ?? 'detached'}
              {app.project.dirty > 0 && <span className="dirty"> ●{app.project.dirty}</span>}
              {app.project.ahead ? ` ↑${app.project.ahead}` : ''}
            </span>
          )}
          {app.project.nodeOk === false && (
            <span className="badge warn" title={`Requires ${app.project.nodeRequired}; your login shell has ${app.project.nodeActual}`}>
              Node {app.project.nodeActual} ≠ {app.project.nodeRequired}
            </span>
          )}
          {(app.project.needsInstall || app.installing) && (
            <>
              <span className="badge warn" title={app.project.installReason ?? ''}>
                {app.installing ? 'installing…' : app.project.installReason}
              </span>
              <button
                className="btn small"
                disabled={app.installing}
                title={`Runs “${app.project.installCommand}” in the project folder; output goes to Logs`}
                onClick={() => run({ type: 'runInstall', id: app.id })}
              >
                {app.installing ? 'Installing…' : 'Run install'}
              </button>
            </>
          )}
        </div>
      )}

      {app.hasMcp && (
        <div className="mcp-row">
          <span className="badge">MCP · {app.mcpTransport}</span>
          <code className="ellipsis grow" title={app.mcpEndpoint ?? ''}>
            {app.mcpTransport === 'http' ? app.mcpEndpoint : (app.mcpEndpoint ?? '').split('/').slice(-3).join('/')}
          </code>
          {app.mcpDrift === 'drift' && (
            <button className="badge bad clickable" onClick={onMcp} title="A Claude config points somewhere else">
              config drift
            </button>
          )}
          {app.mcpDrift === 'missing' && <span className="badge">not in Claude configs</span>}
          {app.mcpDrift === 'match' && <span className="badge ok">in sync</span>}
          <button className="btn small" onClick={onMcp}>
            MCP…
          </button>
        </div>
      )}

      <div className="card-actions">
        <button className="btn small" disabled={app.status !== 'running'} onClick={() => run({ type: 'open', id: app.id })}>
          <Icon name="open" size={12} />
          Open
        </button>
        <button className="btn small" disabled={!(app.status === 'running' || app.status === 'error')} onClick={() => run({ type: 'restart', id: app.id })}>
          <Icon name="restart" size={12} />
          Restart
        </button>
        <button className={`btn small ${logsOpen ? 'pressed' : ''}`} onClick={onToggleLogs} aria-pressed={logsOpen}>
          <Icon name="logs" size={12} />
          Logs
        </button>
        {app.status === 'error' && (
          <button className="btn small" onClick={() => run({ type: 'dismiss', id: app.id })}>
            Dismiss
          </button>
        )}
        <div className="spacer" />
        <button className="btn icon-btn" onClick={() => run({ type: 'reveal', id: app.id })} title="Show in Finder" aria-label="Show in Finder">
          <Icon name="folder" />
        </button>
        <button className="btn icon-btn" onClick={() => run({ type: 'openInEditor', id: app.id })} title="Open in Editor" aria-label="Open in Editor">
          <Icon name="code" />
        </button>
        <button className="btn icon-btn" onClick={() => run({ type: 'openInTerminal', id: app.id })} title="Open in Terminal" aria-label="Open in Terminal">
          <Icon name="terminal" />
        </button>
        <button className="btn icon-btn" onClick={onEdit} title="Edit App…" aria-label="Edit App">
          <Icon name="pencil" />
        </button>
      </div>
    </article>
  );
}
