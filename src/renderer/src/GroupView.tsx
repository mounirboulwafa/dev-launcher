import { useEffect, useState } from 'react';
import type { AppSnapshot, GroupConfig } from '../../core/types';
import { Toggle, type Run } from './ui';
import { StatusDot } from './AppCard';

/** Edit a group's members/order and start/stop it. `group.id === ''` means a new group. */
export function GroupView({ group, apps, run, onSaved, onDeleted }: { group: GroupConfig; apps: AppSnapshot[]; run: Run; onSaved: (id: string) => void; onDeleted: () => void }) {
  const [g, setG] = useState<GroupConfig>(group);
  const [error, setError] = useState<string | null>(null);
  const isNew = group.id === '';
  useEffect(() => setG(group), [group]);

  const members = g.appIds.map((id) => apps.find((a) => a.id === id)).filter((a): a is AppSnapshot => !!a);
  const others = apps.filter((a) => !g.appIds.includes(a.id));
  const dirty = JSON.stringify(g) !== JSON.stringify(group);
  const move = (i: number, d: number) => {
    const ids = [...g.appIds];
    const j = i + d;
    if (j < 0 || j >= ids.length) return;
    [ids[i], ids[j]] = [ids[j], ids[i]];
    setG({ ...g, appIds: ids });
  };

  const save = async () => {
    const id = isNew ? g.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') : g.id;
    const r = await run({ type: 'saveGroup', group: { ...g, id } });
    if (!r.ok) return setError(r.error);
    setError(null);
    onSaved(id);
  };

  return (
    <div className="group-view">
      <div className="row">
        <input className="text title-input" placeholder="Group name" value={g.name} onChange={(e) => setG({ ...g, name: e.target.value })} />
        <div className="spacer" />
        {!isNew && (
          <>
            <button className="btn primary" disabled={dirty} onClick={() => run({ type: 'run', action: 'start', target: g.id })}>
              Start Group
            </button>
            <button className="btn" disabled={dirty} onClick={() => run({ type: 'run', action: 'stop', target: g.id })}>
              Stop Group
            </button>
          </>
        )}
      </div>
      <div className="card group-card">
        <div className="muted">Start order (stops in reverse):</div>
        {members.length === 0 && <div className="muted">No apps yet. Add some below.</div>}
        {members.map((a, i) => (
          <div key={a.id} className="group-member">
            <span className="order">{i + 1}</span>
            <StatusDot status={a.status} />
            <span className="grow">{a.name}</span>
            <button className="btn small" disabled={i === 0} onClick={() => move(i, -1)} aria-label="Move up">
              ↑
            </button>
            <button className="btn small" disabled={i === members.length - 1} onClick={() => move(i, 1)} aria-label="Move down">
              ↓
            </button>
            <button className="btn small" onClick={() => setG({ ...g, appIds: g.appIds.filter((x) => x !== a.id) })}>
              Remove
            </button>
          </div>
        ))}
        {others.length > 0 && (
          <div className="row wrap">
            <span className="muted">Add:</span>
            {others.map((a) => (
              <button key={a.id} className="btn small" onClick={() => setG({ ...g, appIds: [...g.appIds, a.id] })}>
                + {a.name}
              </button>
            ))}
          </div>
        )}
        <Toggle checked={g.waitForHealthy} onChange={(v) => setG({ ...g, waitForHealthy: v })} label="Wait until each app is healthy before starting the next" />
        <div className="row">
          {error && <span className="error-text">{error}</span>}
          <div className="spacer" />
          {!isNew && (
            <button
              className="btn danger"
              onClick={async () => {
                await run({ type: 'deleteGroup', id: g.id });
                onDeleted();
              }}
            >
              Delete Group
            </button>
          )}
          <button className="btn primary" disabled={!dirty || !g.name.trim()} onClick={save}>
            {isNew ? 'Create Group' : 'Save'}
          </button>
        </div>
        {!isNew && (
          <div className="muted small">
            Also from the terminal: <code>dl start {g.id}</code> · link: <code>devlauncher://start/{g.id}</code>
          </div>
        )}
      </div>
    </div>
  );
}
