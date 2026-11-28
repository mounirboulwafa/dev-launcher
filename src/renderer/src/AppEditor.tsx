import { useEffect, useState } from 'react';
import type { AppConfig, McpConfig } from '../../core/types';
import type { Detection } from '../../core/ProjectDetector';
import { Field, Modal, Toggle, type Run } from './ui';
import { SecretsEditor } from './SecretsEditor';

type Mode = { kind: 'add'; detection: Detection } | { kind: 'edit'; app: AppConfig };

function envToText(env: Record<string, string>): string {
  return Object.entries(env)
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
}
function textToEnv(t: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of t.split('\n')) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line);
    if (m) out[m[1]] = m[2].trim();
  }
  return out;
}

export function AppEditor({ mode, run, onClose, onSaved }: { mode: Mode; run: Run; onClose: () => void; onSaved: (id: string) => void }) {
  const initial = mode.kind === 'add' ? mode.detection.app : mode.app;
  const [a, setA] = useState<AppConfig>(initial);
  const [envText, setEnvText] = useState(envToText(initial.env));
  const [argsText, setArgsText] = useState((initial.mcp?.args ?? []).join('\n'));
  const [error, setError] = useState<string | null>(null);
  const [importKeys, setImportKeys] = useState<Set<string>>(new Set(mode.kind === 'add' ? mode.detection.likelySecrets : []));
  const [savedId, setSavedId] = useState<string | null>(mode.kind === 'edit' ? mode.app.id : null);
  const [envKeys, setEnvKeys] = useState<string[]>(mode.kind === 'add' ? mode.detection.envKeys : []);

  useEffect(() => {
    // For existing apps, look at the folder again to offer "Import from .env".
    if (mode.kind === 'edit') void run({ type: 'detectProject', dir: mode.app.cwd }).then((r) => r.ok && setEnvKeys((r.data as Detection).envKeys));
  }, [mode, run]);

  const set = <K extends keyof AppConfig>(k: K, v: AppConfig[K]) => setA((p) => ({ ...p, [k]: v }));
  const setMcp = (patch: Partial<McpConfig> | null) =>
    setA((p) => ({ ...p, mcp: patch === null ? null : ({ name: p.id, transport: 'stdio', ...(p.mcp ?? {}), ...patch } as McpConfig) }));

  const save = async () => {
    setError(null);
    const app: AppConfig = {
      ...a,
      port: Number(a.port),
      env: textToEnv(envText),
      mcp: a.mcp ? { ...a.mcp, args: a.mcp.transport === 'stdio' ? argsText.split('\n').map((s) => s.trim()).filter(Boolean) : undefined } : null,
    };
    if (mode.kind === 'add') {
      const r = await run({ type: 'addApp', app });
      if (!r.ok) return setError(r.error);
      if (importKeys.size) await run({ type: 'importEnvSecrets', id: app.id, keys: [...importKeys] });
      setSavedId(app.id);
      onSaved(app.id);
      onClose();
    } else {
      // secretKeys are owned by the Keychain commands (the list may have changed while this dialog was open).
      const { id, secretKeys: _keys, ...patch } = app;
      const r = await run({ type: 'updateApp', id, patch });
      if (!r.ok) return setError(r.error);
      onSaved(id);
      onClose();
    }
  };

  const d = mode.kind === 'add' ? mode.detection : null;

  return (
    <Modal
      wide
      title={mode.kind === 'add' ? `Add ${a.name}` : `Edit ${a.name}`}
      onClose={onClose}
      footer={
        <>
          {mode.kind === 'edit' && (
            <button className="btn danger" onClick={async () => (await run({ type: 'confirmRemoveApp', id: a.id })).ok && onClose()}>
              Remove App…
            </button>
          )}
          {error && <span className="error-text">{error}</span>}
          <div className="spacer" />
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" onClick={save}>
            {mode.kind === 'add' ? 'Add App' : 'Save'}
          </button>
        </>
      }
    >
      {d && (
        <div className="detect-summary">
          <span className="badge">{d.framework}</span>
          <span className="badge">{d.packageManager}</span>
          <span className="badge">port via {d.portVia === 'flag' ? 'CLI flag' : 'PORT env'}</span>
          {d.mcp && <span className="badge">MCP {d.mcp.transport}</span>}
          {d.notes.map((n) => (
            <div key={n} className="muted">
              {n}
            </div>
          ))}
        </div>
      )}

      <div className="form-grid">
        <Field label="Name">
          <input className="text" value={a.name} onChange={(e) => set('name', e.target.value)} />
        </Field>
        <Field label="ID" hint={mode.kind === 'add' ? 'Used by the CLI and URLs: dl start <id>' : 'Cannot be changed'}>
          <input className="text mono" value={a.id} disabled={mode.kind === 'edit'} onChange={(e) => set('id', e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '-'))} />
        </Field>
        <Field label="Folder">
          <div className="row">
            <input className="text mono" value={a.cwd} onChange={(e) => set('cwd', e.target.value)} />
            <button
              className="btn small"
              onClick={async (e) => {
                e.preventDefault();
                const r = await run({ type: 'pickFolder' });
                if (r.ok && r.data) set('cwd', r.data as string);
              }}
            >
              Choose…
            </button>
          </div>
        </Field>
        <Field label="Command" hint={<>Runs in your login shell. <code>{'{port}'}</code> is replaced with the port; PORT is always set too.</>}>
          {d && Object.keys(d.scripts).length > 0 && (
            <select className="text" value="" onChange={(e) => e.target.value && set('command', e.target.value)}>
              <option value="">Scripts in package.json…</option>
              {Object.entries(d.scripts).map(([k, v]) => (
                <option key={k} value={d.packageManager === 'yarn' ? `yarn ${k}` : `${d.packageManager} run ${k}`}>
                  {k}: {v}
                </option>
              ))}
            </select>
          )}
          <input className="text mono" value={a.command} onChange={(e) => set('command', e.target.value)} />
        </Field>
        <Field label="Port">
          <div className="row">
            <input className="text mono narrow" value={a.port} onChange={(e) => set('port', Number(e.target.value.replace(/\D/g, '')) as never)} />
            <select className="text" value={a.portPolicy} onChange={(e) => set('portPolicy', e.target.value as AppConfig['portPolicy'])}>
              <option value="fixed-with-fallback">Fall back to a free port if taken</option>
              <option value="fixed">Fixed: never use another port</option>
            </select>
          </div>
        </Field>
        <Field label="Health URL" hint="“Running” means this answers. Any HTTP status counts.">
          <div className="row">
            <input className="text mono" value={a.healthUrl ?? ''} onChange={(e) => set('healthUrl', e.target.value)} />
            <input
              className="text mono narrow"
              title="Seconds to wait during start"
              value={a.healthTimeoutSec ?? 60}
              onChange={(e) => set('healthTimeoutSec', Number(e.target.value.replace(/\D/g, '')) || 60)}
            />
            <span className="muted">s</span>
          </div>
        </Field>
        <Field label="Open URL">
          <input className="text mono" value={a.url ?? ''} onChange={(e) => set('url', e.target.value)} />
        </Field>
        <Field label="Env vars" hint="Non-secret KEY=value lines. Put secrets in the Keychain below.">
          <textarea className="text mono" rows={3} value={envText} onChange={(e) => setEnvText(e.target.value)} />
        </Field>
        <Field label="Env file" hint="Optional. Read at each start (for apps that don't load .env themselves).">
          <input className="text mono" value={a.envFile ?? ''} placeholder="(none)" onChange={(e) => set('envFile', e.target.value || null)} />
        </Field>
        <Field label="Behavior">
          <Toggle checked={a.autoStart} onChange={(v) => set('autoStart', v)} label="Start when Dev Launcher starts" />
          <Toggle
            checked={a.autoRestart.enabled}
            onChange={(v) => set('autoRestart', { ...a.autoRestart, enabled: v })}
            label={
              <>
                Restart on crash, up to{' '}
                <input
                  className="text mono tiny"
                  value={a.autoRestart.maxRetries}
                  onChange={(e) => set('autoRestart', { ...a.autoRestart, maxRetries: Number(e.target.value.replace(/\D/g, '')) || 0 })}
                />{' '}
                times (backoff {a.autoRestart.backoff.map((ms) => `${ms / 1000}s`).join(', ')})
              </>
            }
          />
        </Field>
        <Field
          label="Lazy start"
          hint={
            <>
              Starts when something opens <code>{a.hostname || `${a.id}.localhost`}</code> through the proxy, and shows a “Starting…” page meanwhile.
              Idle shutdown only applies to apps with this on, however they were started.
            </>
          }
        >
          <Toggle checked={!!a.lazyStart} onChange={(v) => set('lazyStart', v)} label="Start on first visit" />
          <Toggle
            checked={!!a.lazyStart && !!a.idleShutdownMinutes}
            onChange={(v) => set('idleShutdownMinutes', v ? a.idleShutdownMinutes || 30 : null)}
            label={
              <>
                Stop after{' '}
                <input
                  className="text mono tiny"
                  value={a.idleShutdownMinutes ?? 30}
                  disabled={!a.lazyStart}
                  onChange={(e) => set('idleShutdownMinutes', Number(e.target.value.replace(/\D/g, '')) || null)}
                />{' '}
                minutes without requests
              </>
            }
          />
        </Field>
        <Field label="MCP server">
          <Toggle checked={!!a.mcp} onChange={(v) => setMcp(v ? {} : null)} label="This app has an MCP server" />
          {a.mcp && (
            <div className="mcp-fields">
              <div className="row">
                <input className="text mono" placeholder="name" value={a.mcp.name} onChange={(e) => setMcp({ name: e.target.value })} />
                <select className="text" value={a.mcp.transport} onChange={(e) => setMcp({ transport: e.target.value as 'stdio' | 'http' })}>
                  <option value="stdio">stdio (client spawns it)</option>
                  <option value="http">HTTP / SSE (served by the app)</option>
                </select>
              </div>
              {a.mcp.transport === 'stdio' ? (
                <>
                  <input className="text mono" placeholder="/absolute/path/to/command" value={a.mcp.command ?? ''} onChange={(e) => setMcp({ command: e.target.value })} />
                  <textarea className="text mono" rows={2} placeholder="one argument per line" value={argsText} onChange={(e) => setArgsText(e.target.value)} />
                </>
              ) : (
                <input className="text mono" placeholder="http://127.0.0.1:{port}/mcp" value={a.mcp.url ?? ''} onChange={(e) => setMcp({ url: e.target.value })} />
              )}
            </div>
          )}
        </Field>
        <Field label="Notes">
          <textarea className="text" rows={2} value={a.notes ?? ''} onChange={(e) => set('notes', e.target.value)} />
        </Field>
        <Field label="Secrets">
          {mode.kind === 'add' ? (
            envKeys.length ? (
              <div>
                <div className="muted">Copy these values from .env into the Keychain when adding (the .env file is not changed):</div>
                {envKeys.map((k) => (
                  <Toggle
                    key={k}
                    checked={importKeys.has(k)}
                    onChange={(v) => setImportKeys((s) => (v ? new Set(s).add(k) : new Set([...s].filter((x) => x !== k))))}
                    label={<code>{k}</code>}
                  />
                ))}
              </div>
            ) : (
              <div className="muted">You can add Keychain secrets after adding the app.</div>
            )
          ) : (
            savedId && <SecretsEditor appId={savedId} run={run} envKeys={envKeys} />
          )}
        </Field>
      </div>
    </Modal>
  );
}
