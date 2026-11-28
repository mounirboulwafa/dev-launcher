import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { AppSnapshot } from '../../core/types';
import type { LogLine } from '../../core/LogStore';
import { isErrorLine, parseAnsi, stripAnsi } from '../../core/ansi';
import type { Run } from './ui';

interface Props {
  app: AppSnapshot;
  lines: LogLine[];
  run: Run;
  onClose: () => void;
  onClear: () => void;
}

const LogRow = memo(function LogRow({ line, query, run }: { line: LogLine; query: string; run: Run }) {
  const segs = useMemo(() => parseAnsi(line.text), [line.text]);
  const time = new Date(line.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  return (
    <div className={`log log-${line.stream}`}>
      <span className="log-time">{time}</span>
      <span className="log-text">
        {segs.length === 0 && ' '}
        {segs.map((s, i) => {
          const cls = [s.fg && `ansi-${s.fg}`, s.bold && 'ansi-bold', s.dim && 'ansi-dim'].filter(Boolean).join(' ');
          const content = query ? highlight(s.text, query) : s.text;
          return s.url ? (
            <a key={i} className={`log-link ${cls}`} onClick={() => run({ type: 'openUrl', url: s.url! })} title={`Open ${s.url}`}>
              {content}
            </a>
          ) : (
            <span key={i} className={cls || undefined}>
              {content}
            </span>
          );
        })}
      </span>
    </div>
  );
});

function highlight(text: string, q: string): React.ReactNode {
  const i = text.toLowerCase().indexOf(q);
  if (i < 0) return text;
  return (
    <>
      {text.slice(0, i)}
      <mark>{text.slice(i, i + q.length)}</mark>
      {highlight(text.slice(i + q.length), q)}
    </>
  );
}

export function LogDrawer({ app, lines, run, onClose, onClear }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const [stick, setStick] = useState(true);
  const [query, setQuery] = useState('');
  const [errorsOnly, setErrorsOnly] = useState(false);
  const [source, setSource] = useState<'live' | 'disk'>('live');
  const [disk, setDisk] = useState<LogLine[]>([]);
  const q = query.trim().toLowerCase();

  useEffect(() => {
    setStick(true);
    setSource('live');
  }, [app.id]);

  // Saved logs are filtered on the main side (they can be large).
  useEffect(() => {
    if (source !== 'disk') return;
    const t = setTimeout(async () => {
      const r = await run({ type: 'logHistory', id: app.id, limit: 5000, errorsOnly, query: q || undefined });
      if (r.ok) setDisk(r.data as LogLine[]);
    }, 150);
    return () => clearTimeout(t);
  }, [source, app.id, errorsOnly, q, run]);

  const shown = useMemo(() => {
    if (source === 'disk') return disk;
    return lines.filter((l) => (!errorsOnly || isErrorLine(l.text, l.stream)) && (!q || stripAnsi(l.text).toLowerCase().includes(q)));
  }, [source, disk, lines, errorsOnly, q]);

  useLayoutEffect(() => {
    if (stick && ref.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, [shown, stick]);

  const copy = () => run({ type: 'copyText', text: shown.map((l) => stripAnsi(l.text)).join('\n') });

  return (
    <section className="drawer">
      <div className="drawer-head">
        <strong>{app.name}</strong>
        <div className="segmented">
          <button className={source === 'live' ? 'on' : ''} onClick={() => setSource('live')}>
            Live
          </button>
          <button className={source === 'disk' ? 'on' : ''} onClick={() => setSource('disk')} title="Saved to disk; survives restarts">
            Saved
          </button>
        </div>
        <input className="text log-search" placeholder="Filter" value={query} onChange={(e) => setQuery(e.target.value)} />
        <label className="toggle-row small">
          <input type="checkbox" checked={errorsOnly} onChange={(e) => setErrorsOnly(e.target.checked)} />
          Errors only
        </label>
        <span className="muted">
          {shown.length}
          {source === 'live' && shown.length !== lines.length ? ` of ${lines.length}` : ''} lines
        </span>
        <div className="spacer" />
        <button className="btn small" onClick={copy} title="Copy the lines shown">
          Copy
        </button>
        {source === 'live' && (
          <button className="btn small" onClick={onClear} title="Clear this view (saved logs are kept)">
            Clear
          </button>
        )}
        <button className="btn small" onClick={() => run({ type: 'revealLogs', id: app.id })} title="Show log files in Finder">
          Files
        </button>
        <button className="btn small" onClick={onClose} title="Close (Esc)">
          ✕
        </button>
      </div>
      <div
        className="drawer-body"
        ref={ref}
        onScroll={(e) => {
          const el = e.currentTarget;
          setStick(el.scrollHeight - el.scrollTop - el.clientHeight < 24);
        }}
      >
        {shown.length === 0 && <div className="muted">{q || errorsOnly ? 'No matching lines.' : source === 'disk' ? 'No saved logs yet.' : 'No output yet.'}</div>}
        {shown.map((l) => (
          <LogRow key={`${source}-${l.seq}`} line={l} query={q} run={run} />
        ))}
      </div>
    </section>
  );
}
