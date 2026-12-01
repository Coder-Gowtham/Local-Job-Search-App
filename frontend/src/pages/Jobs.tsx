import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, LOCATION_LABEL, STATUS_LABEL, STATUSES, timeAgo, type JobSummary } from '../api';
import { JobDetailPanel } from '../components/JobDetail';
import { ManualJobForm } from '../components/ManualJobForm';

interface Facets {
  companies: { company: string; active: number }[];
  statuses: { status: string; n: number }[];
  unseen: number;
  fresh: number;
  active: number;
}

const DEFAULT_FILTERS = {
  company: '',
  minScore: '',
  location: '',
  status: 'new,shortlisted,ready',
  availability: 'active',
  view: 'all',
  q: '',
  sort: 'score',
};
type Filters = typeof DEFAULT_FILTERS;

function loadFilters(): Filters {
  try {
    return { ...DEFAULT_FILTERS, ...JSON.parse(localStorage.getItem('jobFilters') ?? '{}') };
  } catch {
    return DEFAULT_FILTERS;
  }
}

export function scoreClass(s: number) {
  return s >= 75 ? 'score high' : s >= 50 ? 'score mid' : 'score low';
}

export function JobsPage({ version, openJobId }: { version: number; openJobId: number | null }) {
  const [filters, setFilters] = useState<Filters>(loadFilters);
  const [jobs, setJobs] = useState<JobSummary[]>([]);
  const [fresh, setFresh] = useState<JobSummary[]>([]);
  const [facets, setFacets] = useState<Facets | null>(null);
  const [selected, setSelected] = useState<number | null>(openJobId);
  useEffect(() => {
    if (openJobId) setSelected(openJobId);
  }, [openJobId]);
  const [showManual, setShowManual] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [localVersion, setLocalVersion] = useState(0);

  const set = (k: keyof Filters, v: string) => setFilters((f) => ({ ...f, [k]: v }));
  useEffect(() => localStorage.setItem('jobFilters', JSON.stringify(filters)), [filters]);

  const query = useMemo(() => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(filters)) if (v) p.set(k, v);
    return p.toString();
  }, [filters]);

  const reload = useCallback(async () => {
    try {
      const [list, fr, fc] = await Promise.all([
        api<JobSummary[]>('GET', `/jobs?${query}`),
        api<JobSummary[]>('GET', '/jobs?view=fresh&sort=first_seen&limit=8'),
        api<Facets>('GET', '/jobs/facets'),
      ]);
      setJobs(list);
      setFresh(fr);
      setFacets(fc);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [query]);

  useEffect(() => {
    void reload();
  }, [reload, version, localVersion]);

  const refresh = () => setLocalVersion((v) => v + 1);

  async function markAllSeen() {
    await api('POST', '/jobs/mark-seen', {});
    refresh();
  }

  return (
    <div className={selected ? 'jobs-layout with-detail' : 'jobs-layout'}>
      <section className="jobs-main">
        {error && <div className="error">{error}</div>}

        {fresh.length > 0 && (
          <div className="fresh">
            <div className="fresh-head">
              <h2>
                Just discovered <span className="pill accent">{facets?.fresh ?? fresh.length}</span>
              </h2>
              <span className="muted small">Posted to a watched board after it was first imported (last 72 h)</span>
            </div>
            <div className="fresh-cards">
              {fresh.map((j) => (
                <button key={j.id} className={`fresh-card ${selected === j.id ? 'sel' : ''}`} onClick={() => setSelected(j.id)}>
                  <span className={scoreClass(j.match_score)}>{j.match_score}</span>
                  <span className="fc-title">{j.title}</span>
                  <span className="muted small">
                    {j.company} · {j.location || '—'} · seen {timeAgo(j.first_seen_at)}
                  </span>
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="filters">
          <input placeholder="Search title or company" value={filters.q} onChange={(e) => set('q', e.target.value)} />
          <select value={filters.company} onChange={(e) => set('company', e.target.value)}>
            <option value="">All companies</option>
            {facets?.companies.map((c) => (
              <option key={c.company} value={c.company}>
                {c.company} ({c.active})
              </option>
            ))}
          </select>
          <select value={filters.minScore} onChange={(e) => set('minScore', e.target.value)}>
            <option value="">Any score</option>
            {[40, 50, 60, 70, 80].map((s) => (
              <option key={s} value={s}>
                Score ≥ {s}
              </option>
            ))}
          </select>
          <select value={filters.location} onChange={(e) => set('location', e.target.value)}>
            <option value="">Any location</option>
            <option value="class:preferred_city,remote_india">Preferred cities + remote India</option>
            {Object.entries(LOCATION_LABEL).map(([k, v]) => (
              <option key={k} value={`class:${k}`}>
                {v}
              </option>
            ))}
          </select>
          <select value={filters.status} onChange={(e) => set('status', e.target.value)}>
            <option value="new,shortlisted,ready">Open pipeline (New/Shortlisted/Ready)</option>
            <option value="">All statuses</option>
            {STATUSES.map((s) => (
              <option key={s} value={s}>
                {STATUS_LABEL[s]}
              </option>
            ))}
            <option value="applied,interview">Applied + Interview</option>
          </select>
          <select value={filters.availability} onChange={(e) => set('availability', e.target.value)}>
            <option value="active">Open postings</option>
            <option value="inactive">Closed postings</option>
            <option value="all">Open + closed</option>
          </select>
          <select value={filters.view} onChange={(e) => set('view', e.target.value)}>
            <option value="all">All jobs</option>
            <option value="new">Unseen only</option>
            <option value="fresh">Just discovered</option>
          </select>
          <select value={filters.sort} onChange={(e) => set('sort', e.target.value)}>
            <option value="score">Sort: match score</option>
            <option value="first_seen">Sort: first seen</option>
            <option value="published">Sort: published</option>
          </select>
          <button onClick={() => setFilters(DEFAULT_FILTERS)}>Reset</button>
        </div>

        <div className="list-head">
          <span className="muted small">
            {jobs.length} shown · {facets?.active ?? 0} open postings · {facets?.unseen ?? 0} unseen
          </span>
          <span className="row-gap">
            {!!facets?.unseen && <button onClick={markAllSeen}>Mark all seen</button>}
            <button onClick={() => setShowManual((s) => !s)}>{showManual ? 'Close' : '+ Add job by URL'}</button>
          </span>
        </div>
        {showManual && (
          <ManualJobForm
            onAdded={(id) => {
              setShowManual(false);
              refresh();
              setSelected(id);
            }}
          />
        )}

        <table className="jobs">
          <thead>
            <tr>
              <th>Score</th>
              <th>Role</th>
              <th>Location</th>
              <th>Status</th>
              <th>Seen</th>
            </tr>
          </thead>
          <tbody>
            {jobs.map((j) => (
              <tr key={j.id} className={`${selected === j.id ? 'sel' : ''} ${j.is_active ? '' : 'closed'}`} onClick={() => setSelected(j.id)}>
                <td>
                  <span className={scoreClass(j.match_score)}>{j.match_score}</span>
                </td>
                <td>
                  <div className="title">
                    {!j.seen_by_user_at && <span className="dot" title="Unseen" />}
                    {j.title}
                    {!j.is_active && <span className="pill">closed</span>}
                  </div>
                  <div className="muted small">
                    {j.company}
                    {j.department ? ` · ${j.department}` : ''} · {j.match_reasons.slice(0, 3).join(' · ')}
                  </div>
                </td>
                <td>
                  <div>{j.location || '—'}</div>
                  <div className={`loc ${j.location_class}`}>{LOCATION_LABEL[j.location_class] ?? j.location_class}</div>
                  {j.match_flags.length > 0 && (
                    <div className="flag small" title={j.match_flags.join('\n')}>
                      ⚑ {j.match_flags.length} to review
                    </div>
                  )}
                </td>
                <td>
                  <span className={`status ${j.status}`}>{STATUS_LABEL[j.status]}</span>
                </td>
                <td className="small muted nowrap" title={`First seen ${j.first_seen_at}`}>
                  {timeAgo(j.first_seen_at)}
                  {j.published_at && <div>pub. {timeAgo(j.published_at)}</div>}
                </td>
              </tr>
            ))}
            {jobs.length === 0 && (
              <tr>
                <td colSpan={5} className="empty">
                  No jobs match these filters. Add a company on the <a href="#boards">Companies</a> tab, or reset the filters.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </section>
      {selected && (
        <JobDetailPanel key={selected} jobId={selected} onClose={() => setSelected(null)} onChanged={refresh} />
      )}
    </div>
  );
}
