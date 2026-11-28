import { useCallback, useEffect, useState } from 'react';
import type { Run } from './ui';

/** Set/update/delete Keychain secrets for one app. Values are sent once and never read back. */
export function SecretsEditor({ appId, run, envKeys = [] }: { appId: string; run: Run; envKeys?: string[] }) {
  const [keys, setKeys] = useState<string[]>([]);
  const [status, setStatus] = useState<Record<string, boolean>>({});
  const [editing, setEditing] = useState<string | null>(null);
  const [value, setValue] = useState('');
  const [newKey, setNewKey] = useState('');
  const [msg, setMsg] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const c = await run({ type: 'getConfig', id: appId });
    if (c.ok) setKeys((c.data as { secretKeys: string[] }).secretKeys);
    const r = await run({ type: 'secretsStatus', id: appId });
    if (r.ok) setStatus(r.data as Record<string, boolean>);
  }, [appId, run]);

  useEffect(() => void refresh(), [refresh]);

  const save = async (key: string) => {
    if (!value) return;
    const r = await run({ type: 'setSecret', id: appId, key, value });
    setValue('');
    setEditing(null);
    setNewKey('');
    if (r.ok) setMsg(`${key} saved to Keychain. Restart the app to use it.`);
    await refresh();
  };

  const importable = envKeys.filter((k) => !keys.includes(k) || !status[k]);

  return (
    <div className="secrets">
      {keys.length === 0 && <div className="muted">No secrets. Values live in the macOS Keychain (service dev-launcher.{appId}).</div>}
      {keys.map((k) => (
        <div key={k} className="secret-row">
          <code>{k}</code>
          <span className={`badge ${status[k] ? 'ok' : 'warn'}`}>{status[k] ? 'set' : 'not set'}</span>
          <div className="spacer" />
          {editing === k ? (
            <>
              <input
                autoFocus
                type="password"
                className="text"
                placeholder="New value"
                value={value}
                onChange={(e) => setValue(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && save(k)}
              />
              <button className="btn small primary" onClick={() => save(k)} disabled={!value}>
                Save
              </button>
              <button className="btn small" onClick={() => (setEditing(null), setValue(''))}>
                Cancel
              </button>
            </>
          ) : (
            <>
              <button className="btn small" onClick={() => (setEditing(k), setValue(''))}>
                {status[k] ? 'Update' : 'Set'}
              </button>
              <button
                className="btn small danger"
                onClick={async () => {
                  await run({ type: 'deleteSecret', id: appId, key: k });
                  await refresh();
                }}
              >
                Delete
              </button>
            </>
          )}
        </div>
      ))}
      <div className="secret-row">
        <input className="text mono" placeholder="NEW_SECRET_NAME" value={newKey} onChange={(e) => setNewKey(e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, '_'))} />
        <input type="password" className="text" placeholder="Value" value={editing === '__new' ? value : ''} onFocus={() => setEditing('__new')} onChange={(e) => (setEditing('__new'), setValue(e.target.value))} />
        <button className="btn small" disabled={!newKey || !value || editing !== '__new'} onClick={() => save(newKey)}>
          Add
        </button>
      </div>
      {importable.length > 0 && (
        <div className="secret-import">
          <span className="muted">Found in .env:</span>
          {importable.map((k) => (
            <button
              key={k}
              className="btn small"
              title="Copy this value from the project's .env into the Keychain (the .env file is not changed)"
              onClick={async () => {
                const r = await run({ type: 'importEnvSecrets', id: appId, keys: [k] });
                if (r.ok) {
                  const d = r.data as { imported: string[]; notFound: string[] };
                  setMsg(d.imported.length ? `Imported ${k} into Keychain. The .env file was not modified.` : `${k} has no value in .env`);
                }
                await refresh();
              }}
            >
              Import {k}
            </button>
          ))}
        </div>
      )}
      {msg && <div className="msg notice">{msg}</div>}
    </div>
  );
}
