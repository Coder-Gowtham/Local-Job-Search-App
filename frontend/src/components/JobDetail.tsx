import { useEffect, useState } from 'react';
import { api, fmtDate, LOCATION_LABEL, STATUS_LABEL, STATUSES, todayLocal, type JobDetail, type Status } from '../api';
import { JobEmails } from '../pages/Inbox';
import { scoreClass } from '../pages/Jobs';
import { JobTodos } from './Todos';

const CANDIDATE_FIELDS: [string, string][] = [
  ['fullName', 'Full name'],
  ['email', 'Email'],
  ['phone', 'Phone'],
  ['currentLocation', 'Current location'],
  ['linkedin', 'LinkedIn'],
  ['github', 'GitHub'],
  ['portfolio', 'Portfolio'],
  ['totalExperience', 'Total experience'],
  ['currentCtc', 'Current CTC'],
  ['expectedCtc', 'Expected CTC'],
  ['noticePeriod', 'Notice period'],
];

export function CopyButton({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      className="copy"
      disabled={!text}
      onClick={async () => {
        await navigator.clipboard.writeText(text);
        setDone(true);
        setTimeout(() => setDone(false), 1200);
      }}
    >
      {done ? 'Copied' : 'Copy'}
    </button>
  );
}

export function JobDetailPanel({ jobId, onClose, onChanged }: { jobId: number; onClose: () => void; onChanged: () => void }) {
  const [d, setD] = useState<JobDetail | null>(null);
  const [notes, setNotes] = useState('');
  const [resume, setResume] = useState<'backend' | 'fullstack'>('backend');
  const [reviewed, setReviewed] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [appliedDate, setAppliedDate] = useState(todayLocal());
  const [confirmNote, setConfirmNote] = useState('');
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  async function load() {
    const data = await api<JobDetail>('GET', `/jobs/${jobId}`);
    setD(data);
    setNotes(data.job.notes);
    setResume((data.job.resume_variant as 'backend' | 'fullstack') ?? data.job.recommended_resume ?? 'backend');
  }

  useEffect(() => {
    load().catch((e) => setErr(e.message));
    api('POST', `/jobs/${jobId}/seen`).then(onChanged).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jobId]);

  async function act(fn: () => Promise<unknown>, ok?: string) {
    setErr(null);
    try {
      await fn();
      if (ok) setMsg(ok);
      await load();
      onChanged();
    } catch (e) {
      setErr((e as Error).message);
    }
  }

  if (!d) {
    return (
      <aside className="detail">
        <div className="detail-head">
          {err ? <div className="error">{err}</div> : 'Loading…'}
          <button className="ghost" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </div>
      </aside>
    );
  }
  const { job } = d;
  const pending = d.submissions.find((s) => s.state === 'approved');
  const confirmedSub = d.submissions.find((s) => s.state === 'confirmed');
  const resumeInfo = d.resumes.find((r) => r.variant === resume);
  const isApplied = ['applied', 'interview', 'rejected'].includes(job.status) && !!job.applied_at;

  return (
    <aside className="detail">
      <div className="detail-head">
        <div>
          <h2>{job.title}</h2>
          <div className="muted">
            {job.company} · {job.location || 'Location not stated'} {job.department ? `· ${job.department}` : ''}
          </div>
        </div>
        <button className="ghost" onClick={onClose} aria-label="Close">
          ✕
        </button>
      </div>

      <div className="row-gap wrap">
        <span className={scoreClass(job.match_score)}>{job.match_score}</span>
        <span className={`loc ${job.location_class}`}>{LOCATION_LABEL[job.location_class]}</span>
        <span className={job.is_active ? 'pill ok' : 'pill'}>{job.is_active ? 'Posting open' : `Closed ${fmtDate(job.inactive_since)}`}</span>
        <a href={job.posting_url} target="_blank" rel="noopener noreferrer">
          View official posting ↗
        </a>
      </div>

      {err && <div className="error">{err}</div>}
      {msg && <div className="ok-msg">{msg}</div>}

      <div className="grid2">
        <div>
          <h3>Why this score</h3>
          <ul className="reasons">
            {job.match_reasons.map((r, i) => (
              <li key={i} className={r.startsWith('+') ? 'pos' : r.startsWith('−') ? 'neg' : 'neu'}>
                {r}
              </li>
            ))}
          </ul>
          {job.match_flags.length > 0 && (
            <>
              <h3>Review</h3>
              <ul className="flags">
                {job.match_flags.map((f, i) => (
                  <li key={i}>⚑ {f}</li>
                ))}
              </ul>
            </>
          )}
        </div>
        <div className="dates small">
          <h3>Timeline</h3>
          <div>Published (source): {job.published_at ? fmtDate(job.published_at) : 'not provided'}</div>
          <div>First seen here: {fmtDate(job.first_seen_at)}</div>
          <div>Last seen in feed: {fmtDate(job.last_seen_at)}</div>
          {job.applied_at && <div>Applied: {fmtDate(job.applied_at)}</div>}
        </div>
      </div>

      <h3>My status</h3>
      <div className="row-gap wrap">
        {STATUSES.map((s) => (
          <button
            key={s}
            className={job.status === s ? `status-btn ${s} active` : 'status-btn'}
            disabled={s === 'applied' && job.status !== 'applied'}
            title={s === 'applied' ? 'Use the “Mark as applied” step below' : undefined}
            onClick={() => act(() => api('PATCH', `/jobs/${job.id}/application`, { status: s as Status }))}
          >
            {STATUS_LABEL[s]}
          </button>
        ))}
      </div>
      <textarea
        className="notes"
        placeholder="Application notes (kept across syncs)"
        value={notes}
        onChange={(e) => setNotes(e.target.value)}
        onBlur={() => notes !== job.notes && act(() => api('PATCH', `/jobs/${job.id}/application`, { notes }), 'Notes saved')}
      />

      <h3>To-do</h3>
      <JobTodos jobId={jobId} />

      <JobEmails jobId={jobId} />

      <h3>Prepare</h3>
      <div className="card">
        <div className="row-gap wrap">
          <strong>Résumé:</strong>
          {(['backend', 'fullstack'] as const).map((v) => (
            <label key={v} className="radio">
              <input type="radio" checked={resume === v} onChange={() => setResume(v)} />
              {v === 'backend' ? 'Backend' : 'Full-stack'}
              {job.recommended_resume === v && <span className="pill accent">recommended</span>}
            </label>
          ))}
        </div>
        <div className="small muted">
          {resumeInfo?.filename ? (
            <>
              File: <a href={`/api/resumes/${resume}/file`} target="_blank" rel="noreferrer">{resumeInfo.filename}</a>
            </>
          ) : (
            <>No {resume} résumé uploaded yet — add it on <a href="#profile">Profile & résumés</a>.</>
          )}
        </div>
      </div>

      <div className="card">
        <strong>Your details</strong>
        <table className="kv">
          <tbody>
            {CANDIDATE_FIELDS.map(([k, label]) => (
              <tr key={k}>
                <td className="muted">{label}</td>
                <td>{d.candidate[k] || <span className="blank">not set — fill in yourself</span>}</td>
                <td>{d.candidate[k] && <CopyButton text={d.candidate[k]} />}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="card">
        <strong>Relevant saved answers</strong>
        {d.answers.length === 0 && <div className="muted small">No saved answers match this job.</div>}
        {d.answers.map((a) => (
          <div key={a.id} className="answer">
            <div className="row-between">
              <span className="q">{a.question}</span>
              <CopyButton text={a.answer} />
            </div>
            <div className="a">{a.answer || <span className="blank">blank — fill in yourself or on Saved answers</span>}</div>
          </div>
        ))}
      </div>

      <h3>Submit (manual, via the official form)</h3>
      <div className="card submit">
        {isApplied || confirmedSub ? (
          <div>
            ✅ Applied {fmtDate(job.applied_at)}
            {confirmedSub?.confirmation_note && <div className="small muted">Confirmation: {confirmedSub.confirmation_note}</div>}
          </div>
        ) : !pending ? (
          <>
            <label className="check">
              <input type="checkbox" checked={reviewed} onChange={(e) => setReviewed(e.target.checked)} />I reviewed this job, the{' '}
              {resume} résumé and my answers, and approve applying.
            </label>
            <button
              className="primary"
              disabled={!reviewed}
              onClick={() =>
                act(
                  () => api('POST', `/jobs/${job.id}/submission/approve`, { reviewed: true, resumeVariant: resume }),
                  'Approval saved. Open the official form below, submit it yourself, then confirm.',
                )
              }
            >
              Approve application
            </button>
          </>
        ) : (
          <>
            {/* Shown only once the server has saved the approval. A plain link, so popup blockers don't apply. */}
            <div className="small muted">Approved {fmtDate(pending.approved_at)}</div>
            <a className="link-button" href={job.apply_url} target="_blank" rel="noopener noreferrer">
              Open official application form ↗
            </a>
            <label className="check">
              <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />I submitted this application on the
              official form.
            </label>
            <div className="row-gap wrap">
              <label className="small">
                Applied on <input type="date" value={appliedDate} onChange={(e) => setAppliedDate(e.target.value)} />
              </label>
              <input
                className="grow"
                placeholder="Confirmation (e.g. confirmation email / reference) — optional"
                value={confirmNote}
                onChange={(e) => setConfirmNote(e.target.value)}
              />
            </div>
            <div className="row-gap">
              <button
                className="primary"
                disabled={!confirmed}
                onClick={() =>
                  act(
                    () =>
                      api('POST', `/jobs/${job.id}/submission/confirm`, {
                        confirmed: true,
                        note: confirmNote,
                        appliedAt: new Date(`${appliedDate}T12:00:00`).toISOString(),
                      }),
                    'Marked as applied.',
                  )
                }
              >
                Mark as applied
              </button>
              <button onClick={() => act(() => api('POST', `/jobs/${job.id}/submission/cancel`), 'Approval withdrawn')}>Cancel approval</button>
            </div>
          </>
        )}
      </div>

      {d.events.length > 0 && (
        <>
          <h3>History</h3>
          <ul className="history small">
            {d.events.map((e) => (
              <li key={e.id}>
                {fmtDate(e.at)} — {e.from_status ? `${STATUS_LABEL[e.from_status as Status]} → ` : ''}
                {STATUS_LABEL[e.to_status as Status]}
                {e.note ? ` (${e.note})` : ''}
              </li>
            ))}
          </ul>
        </>
      )}

      <h3>Description</h3>
      <div className="description">{job.description_text || <span className="muted">No description provided.</span>}</div>
    </aside>
  );
}
