import { useCallback, useEffect, useState } from 'react';
import type { AppSnapshot } from '../../core/types';
import type { DriftResult, McpTestResult } from '../../core/McpTools';
import { CopyButton, Modal, type Run } from './ui';

const STATE_LABEL: Record<DriftResult['state'], string> = {
  match: 'in sync',
  variant: 'works (different command)',
  drift: 'out of date',
  missing: 'not added',
  'no-file': 'no config file',
};

export function McpPanel({ app, run, onClose }: { app: AppSnapshot; run: Run; onClose: () => void }) {
  const [snips, setSnips] = useState<{ desktopJson: string; claudeCodeCommand: string } | null>(null);
  const [drift, setDrift] = useState<DriftResult[]>([]);
  const [test, setTest] = useState<McpTestResult | null>(null);
  const [testing, setTesting] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const [s, d] = await Promise.all([run({ type: 'mcpSnippets', id: app.id }), run({ type: 'mcpDrift', id: app.id })]);
    if (s.ok) setSnips(s.data as typeof snips);
    if (d.ok) setDrift(d.data as DriftResult[]);
  }, [app.id, run]);

  useEffect(() => void refresh(), [refresh, app.activePort, app.port]);

  const doTest = async () => {
    setTesting(true);
    setTest(null);
    const r = await run({ type: 'mcpTest', id: app.id });
    setTesting(false);
    if (r.ok) setTest(r.data as McpTestResult);
    else setTest({ ok: false, transport: app.mcpTransport ?? '?', tools: [], error: r.error, ms: 0 });
  };

  const fix = async (d: DriftResult) => {
    const r = await run({ type: 'mcpFix', id: app.id, client: d.client });
    if (r.ok) {
      const { backup } = r.data as { backup: string };
      setMsg(`Updated ${d.label}. Backup saved as ${backup.split('/').pop()}. Restart ${d.label.split(' (')[0]} to pick it up.`);
    }
    await refresh();
  };

  return (
    <Modal wide title={`MCP: ${app.name}`} onClose={onClose}>
      <div className="mcp-head">
        <span className="badge">{app.mcpTransport}</span>
        <code className="ellipsis" title={app.mcpEndpoint ?? ''}>
          {app.mcpEndpoint}
        </code>
      </div>
      {app.mcpTransport === 'stdio' && (
        <div className="muted">
          stdio servers are started by the MCP client (Claude Desktop / Claude Code), not by Dev Launcher. Use the config below to register it.
        </div>
      )}

      <h3>Connection test</h3>
      <div className="row">
        <button className="btn primary" disabled={testing} onClick={doTest}>
          {testing ? 'Testing…' : 'Test Connection'}
        </button>
        <span className="muted">{app.mcpTransport === 'stdio' ? 'Spawns the server briefly, lists its tools, then stops it.' : 'Connects to the running server and lists its tools.'}</span>
      </div>
      {test && (
        <div className={`msg ${test.ok ? '' : 'error'}`}>
          {test.ok ? (
            <>
              <div>
                Connected to <strong>{test.serverName ?? 'server'}</strong> {test.serverVersion} over {test.transport} in {test.ms} ms. {test.tools.length} tools:
              </div>
              <ul className="tools">
                {test.tools.map((t) => (
                  <li key={t.name}>
                    <code>{t.name}</code> {t.description && <span className="muted">{t.description}</span>}
                  </li>
                ))}
              </ul>
            </>
          ) : (
            <>Failed: {test.error}</>
          )}
        </div>
      )}

      <h3>Claude configs</h3>
      <table className="drift">
        <tbody>
          {drift.map((d) => (
            <tr key={d.client}>
              <td>{d.label}</td>
              <td>
                <span className={`badge ${d.state === 'match' || d.state === 'variant' ? 'ok' : d.state === 'drift' ? 'bad' : ''}`}>{STATE_LABEL[d.state]}</span>
              </td>
              <td className="muted small">
                {d.problems.join('; ')}
                {d.state === 'no-file' && <span title={d.file}>{d.file.replace(/^\/Users\/[^/]+/, '~')}</span>}
              </td>
              <td className="right">
                {(d.state === 'drift' || d.state === 'variant' || d.state === 'missing' || (d.state === 'no-file' && d.client !== 'claude-code-user')) && (
                  <button className="btn small" onClick={() => fix(d)} title="Shows the exact change and backs up the file first">
                    {d.state === 'drift' ? 'Fix…' : d.state === 'variant' ? 'Normalize…' : 'Add…'}
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {msg && <div className="msg notice">{msg}</div>}

      {snips && (
        <>
          <h3>Copy config</h3>
          <div className="snippet">
            <div className="snippet-head">
              <span>Claude Desktop (claude_desktop_config.json)</span>
              <CopyButton text={snips.desktopJson} run={run} />
            </div>
            <pre>{snips.desktopJson}</pre>
          </div>
          <div className="snippet">
            <div className="snippet-head">
              <span>Claude Code</span>
              <CopyButton text={snips.claudeCodeCommand} run={run} />
            </div>
            <pre>{snips.claudeCodeCommand}</pre>
          </div>
        </>
      )}
    </Modal>
  );
}
