import { useCallback, useEffect, useState } from 'react';
import { api, timeAgo, type SyncStatus } from './api';
import { AnswersPage } from './pages/Answers';
import { BoardsPage } from './pages/Boards';
import { InboxPage, type MailRoute } from './pages/Inbox';
import { JobsPage } from './pages/Jobs';
import { ProfilePage } from './pages/Profile';
import { SettingsPage } from './pages/Settings';
import { TodosPage } from './pages/Todos';

const TABS = [
  ['jobs', 'Jobs'],
  ['inbox', 'Inbox'],
  ['todos', 'To-do'],
  ['boards', 'Companies'],
  ['profile', 'Profile & résumés'],
  ['answers', 'Saved answers'],
  ['settings', 'Settings'],
] as const;
type Tab = (typeof TABS)[number][0];

/** Reads the tab from the URL hash. `#jobs/123` opens job 123, and `#inbox/2/18c…` opens a conversation in account 2. */
function readHash(): { tab: Tab; jobId: number | null; mail: MailRoute | null } {
  const [name, first = '', second = ''] = location.hash.slice(1).split('/');
  const id = /^[1-9]\d{0,9}$/.test(first) ? Number(first) : null;
  const tab = TABS.find(([k]) => k === name)?.[0] ?? 'jobs';
  return {
    tab,
    jobId: tab === 'jobs' ? id : null,
    mail: tab === 'inbox' && id && /^[0-9a-f]{1,32}$/i.test(second) ? { accountId: id, threadId: second } : null,
  };
}

function useHash() {
  const [route, setRoute] = useState(readHash);
  useEffect(() => {
    const on = () => setRoute(readHash());
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return route;
}

export function App({ onLogout }: { onLogout: () => Promise<void> }) {
  const { tab, jobId, mail } = useHash();
  const [status, setStatus] = useState<SyncStatus | null>(null);
  const [syncMsg, setSyncMsg] = useState<string | null>(null);
  const [version, setVersion] = useState(0); // bump to make pages reload after a sync

  const loadStatus = useCallback(async () => {
    try {
      const s = await api<SyncStatus>('GET', '/sync/status');
      setStatus((prev) => {
        if (prev?.lastRun && s.lastRun && prev.lastRun.finished_at !== s.lastRun.finished_at) setVersion((v) => v + 1);
        return s;
      });
    } catch {
      setStatus(null);
    }
  }, []);

  useEffect(() => {
    void loadStatus();
    const t = setInterval(loadStatus, 15000);
    return () => clearInterval(t);
  }, [loadStatus]);

  async function syncNow() {
    setSyncMsg('Syncing…');
    setStatus((s) => (s ? { ...s, running: true } : s));
    try {
      const r = await api<{ results: { ok: boolean; newJobs: number }[] }>('POST', '/sync');
      const failed = r.results.filter((x) => !x.ok).length;
      const fresh = r.results.reduce((n, x) => n + x.newJobs, 0);
      setSyncMsg(`${r.results.length - failed}/${r.results.length} boards OK · ${fresh} new job${fresh === 1 ? '' : 's'}`);
    } catch (e) {
      setSyncMsg((e as Error).message);
    }
    await loadStatus();
    setVersion((v) => v + 1);
  }

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <span className="logo">◆</span> Job Search Assistant
        </div>
        <nav>
          {TABS.map(([k, label]) => (
            <button key={k} className={tab === k ? 'tab active' : 'tab'} onClick={() => (location.hash = k)}>
              {label}
            </button>
          ))}
        </nav>
        <div className="sync">
          <span className="muted small">
            {status
              ? status.running
                ? 'Sync running…'
                : `Last sync ${timeAgo(status.lastRun?.finished_at)} · next ${timeAgo(status.nextRunAt)}`
              : 'Backend unreachable'}
          </span>
          <button className="primary" onClick={syncNow} disabled={!status || status.running}>
            Sync now
          </button>
          <button onClick={() => onLogout().catch((e) => setSyncMsg(`Couldn't log out: ${e.message}`))}>Log out</button>
        </div>
      </header>
      {syncMsg && (
        <div className="banner" onClick={() => setSyncMsg(null)}>
          {syncMsg} <span className="muted">(click to dismiss)</span>
        </div>
      )}
      <main>
        {tab === 'jobs' && <JobsPage version={version} openJobId={jobId} />}
        {tab === 'inbox' && <InboxPage route={mail} />}
        {tab === 'todos' && <TodosPage />}
        {tab === 'boards' && <BoardsPage version={version} onChanged={() => setVersion((v) => v + 1)} />}
        {tab === 'profile' && <ProfilePage />}
        {tab === 'answers' && <AnswersPage />}
        {tab === 'settings' && <SettingsPage onSaved={loadStatus} />}
      </main>
    </div>
  );
}
