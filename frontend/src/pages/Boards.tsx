import { useEffect, useState } from 'react';
import { api, fmtDate, timeAgo, type Board } from '../api';

export function BoardsPage({ version, onChanged }: { version: number; onChanged: () => void }) {
  const [boards, setBoards] = useState<Board[]>([]);
  const [input, setInput] = useState('');
  const [name, setName] = useState('');
  const [provider, setProvider] = useState<'' | Board['provider']>('');
  const [region, setRegion] = useState<'' | 'eu'>('');
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const load = () => api<Board[]>('GET', '/boards').then(setBoards).catch((e) => setMsg({ kind: 'err', text: e.message }));
  useEffect(() => {
    void load();
  }, [version]);

  async function run(label: string, fn: () => Promise<string | void>) {
    setBusy(label);
    setMsg(null);
    try {
      const text = await fn();
      if (text) setMsg({ kind: 'ok', text });
    } catch (e) {
      setMsg({ kind: 'err', text: (e as Error).message });
    }
    setBusy(null);
    await load();
    onChanged();
  }

  async function add(e: React.FormEvent) {
    e.preventDefault();
    await run('add', async () => {
      const r = await api<{ board: Board; sync: { ok: boolean; fetched: number; error?: string } | null; skipped?: string }>('POST', '/boards', {
        input,
        name: name || undefined,
        provider: provider || undefined,
        region: provider === 'ashby' ? undefined : region || undefined,
      });
      setInput('');
      setName('');
      if (r.skipped) return `Added ${r.board.name}. Another sync was running; it will be fetched on the next sync.`;
      if (r.sync && !r.sync.ok) throw new Error(`Added ${r.board.name}, but the first fetch failed: ${r.sync.error}`);
      return `Added ${r.board.name} — ${r.sync?.fetched ?? 0} open jobs fetched.`;
    });
  }

  return (
    <div className="page">
      <h1>Company watchlist</h1>
      <form className="card form" onSubmit={add}>
        <strong>Add a company board</strong>
        <span className="muted small">
          Paste a Greenhouse, Lever or Ashby careers URL — e.g. <code>https://boards.greenhouse.io/acme</code>,{' '}
          <code>https://job-boards.greenhouse.io/acme</code>, <code>https://jobs.lever.co/acme</code>,{' '}
          <code>https://jobs.ashbyhq.com/acme</code> — or choose a provider and type just the
          board identifier.
        </span>
        <div className="row-gap wrap">
          <input required className="grow" placeholder="Careers URL or board identifier" value={input} onChange={(e) => setInput(e.target.value)} />
          <input placeholder="Display name (optional)" value={name} onChange={(e) => setName(e.target.value)} />
          <select value={provider} onChange={(e) => setProvider(e.target.value as typeof provider)}>
            <option value="">Detect provider from URL</option>
            <option value="greenhouse">Greenhouse</option>
            <option value="lever">Lever</option>
            <option value="ashby">Ashby</option>
          </select>
          <select value={provider === 'ashby' ? '' : region} disabled={provider === 'ashby'} onChange={(e) => setRegion(e.target.value as typeof region)}>
            <option value="">Region: auto</option>
            <option value="eu">EU-hosted board</option>
          </select>
          <button className="primary" disabled={!!busy}>
            {busy === 'add' ? 'Adding…' : 'Add & sync'}
          </button>
        </div>
      </form>
      {msg && <div className={msg.kind === 'ok' ? 'ok-msg' : 'error'}>{msg.text}</div>}

      <table className="boards">
        <thead>
          <tr>
            <th>Company</th>
            <th>Board</th>
            <th>Open jobs</th>
            <th>Last successful check</th>
            <th>Latest error</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          {boards.map((b) => (
            <tr key={b.id} className={b.enabled ? '' : 'disabled'}>
              <td>
                <strong>{b.name}</strong>
                {!b.enabled && <span className="pill">disabled</span>}
              </td>
              <td className="small">
                {b.provider}
                {b.region === 'eu' ? ' (EU)' : ''}: <code>{b.board_token}</code>
              </td>
              <td>{b.active_jobs}</td>
              <td className="small" title={fmtDate(b.last_success_at)}>
                {b.last_success_at ? timeAgo(b.last_success_at) : <span className="muted">never</span>}
                <div className="muted">checked {timeAgo(b.last_checked_at)}</div>
              </td>
              <td className="small">
                {b.last_error ? (
                  <span
                    className={b.last_error_resolved_at ? 'muted' : b.last_error.startsWith('Warning') ? 'flag' : 'err-text'}
                    title={fmtDate(b.last_error_at)}
                  >
                    {b.last_error}
                    <div className="muted">
                      {timeAgo(b.last_error_at)}
                      {b.last_error_resolved_at && ` · resolved ${timeAgo(b.last_error_resolved_at)}`}
                    </div>
                  </span>
                ) : (
                  <span className="muted">—</span>
                )}
              </td>
              <td className="nowrap">
                <button
                  disabled={!!busy}
                  onClick={() =>
                    run(`sync${b.id}`, async () => {
                      const r = await api<{ ok: boolean; fetched: number; newJobs: number; error?: string }>('POST', `/boards/${b.id}/sync`);
                      if (!r.ok) throw new Error(`${b.name}: ${r.error}`);
                      return `${b.name}: ${r.fetched} jobs, ${r.newJobs} new`;
                    })
                  }
                >
                  {busy === `sync${b.id}` ? 'Syncing…' : 'Sync'}
                </button>
                <button
                  disabled={!!busy}
                  onClick={() => run('toggle', async () => void (await api('PATCH', `/boards/${b.id}`, { enabled: !b.enabled })))}
                >
                  {b.enabled ? 'Disable' : 'Enable'}
                </button>
                <button
                  className="danger"
                  disabled={!!busy}
                  onClick={() => {
                    if (!confirm(`Remove ${b.name}? Jobs you have not acted on will be deleted; jobs with a status, notes, a to-do task or linked email are kept.`)) return;
                    void run('del', async () => {
                      const r = await api<{ deletedJobs: number; keptJobs: number }>('DELETE', `/boards/${b.id}`);
                      return `Removed ${b.name} (${r.deletedJobs} jobs deleted, ${r.keptJobs} kept)`;
                    });
                  }}
                >
                  Remove
                </button>
              </td>
            </tr>
          ))}
          {boards.length === 0 && (
            <tr>
              <td colSpan={6} className="empty">
                No companies yet. Add your first board above.
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}
