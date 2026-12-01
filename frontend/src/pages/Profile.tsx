import { useEffect, useRef, useState } from 'react';
import { api, apiFetch, fmtDate, type Profile, type Resume } from '../api';

const FIELDS: [string, string][] = [
  ['fullName', 'Full name'], ['email', 'Email'], ['phone', 'Phone'], ['currentLocation', 'Current location'],
  ['linkedin', 'LinkedIn URL'], ['github', 'GitHub URL'], ['portfolio', 'Portfolio URL'], ['totalExperience', 'Total experience (years)'],
  ['currentCtc', 'Current CTC'], ['expectedCtc', 'Expected CTC'], ['noticePeriod', 'Notice period'],
];

const list = (s: string) => s.split(',').map((x) => x.trim()).filter(Boolean);

/**
 * Comma-separated text field. Keeps the text exactly as typed (so commas and spaces aren't removed mid-word) and
 * passes the parsed list to the parent, which is what gets saved.
 */
function ListField({ value, onChange, rows }: { value: string[]; onChange: (v: string[]) => void; rows?: number }) {
  const [text, setText] = useState(value.join(', '));
  const update = (t: string) => {
    setText(t);
    onChange(list(t));
  };
  return rows ? (
    <textarea rows={rows} value={text} onChange={(e) => update(e.target.value)} />
  ) : (
    <input value={text} onChange={(e) => update(e.target.value)} />
  );
}

export function ProfilePage() {
  const [p, setP] = useState<Profile | null>(null);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  useEffect(() => {
    api<Profile>('GET', '/profile').then(setP).catch((e) => setMsg({ kind: 'err', text: e.message }));
  }, []);
  if (!p) return <div className="page">{msg?.text ?? 'Loading…'}</div>;

  const setCand = (k: string, v: string) => setP({ ...p, candidate: { ...p.candidate, [k]: v } });
  const setPref = <K extends keyof Profile['preferences']>(k: K, v: Profile['preferences'][K]) =>
    setP({ ...p, preferences: { ...p.preferences, [k]: v } });

  async function save() {
    try {
      const r = await api<{ rescored: number }>('PUT', '/profile', p);
      setMsg({ kind: 'ok', text: `Saved. Re-scored ${r.rescored} jobs.` });
    } catch (e) {
      setMsg({ kind: 'err', text: (e as Error).message });
    }
  }

  return (
    <div className="page">
      <div className="row-between">
        <h1>Profile & résumés</h1>
        <button className="primary" onClick={save}>
          Save profile & re-score jobs
        </button>
      </div>
      {msg && <div className={msg.kind === 'ok' ? 'ok-msg' : 'error'}>{msg.text}</div>}
      <p className="muted small">Stored only in your local database. Only facts you enter here are shown on applications; blank fields stay blank.</p>

      <div className="grid2">
        <div className="card form">
          <strong>Job preferences (drive the match score)</strong>
          <label>
            Target roles (comma-separated)
            <ListField value={p.preferences.targetRoles} onChange={(v) => setPref('targetRoles', v)} />
          </label>
          <div className="row-gap">
            <label>
              Min years
              <input type="number" min={0} value={p.preferences.minYears} onChange={(e) => setPref('minYears', Number(e.target.value))} />
            </label>
            <label>
              Max years
              <input type="number" min={0} value={p.preferences.maxYears} onChange={(e) => setPref('maxYears', Number(e.target.value))} />
            </label>
          </div>
          <label>
            Preferred cities (comma-separated)
            <ListField value={p.preferences.preferredCities} onChange={(v) => setPref('preferredCities', v)} />
          </label>
          <label className="check">
            <input type="checkbox" checked={p.preferences.acceptRemoteIndia} onChange={(e) => setPref('acceptRemoteIndia', e.target.checked)} />
            Remote within India
          </label>
          <label className="check">
            <input
              type="checkbox"
              checked={p.preferences.acceptOtherIndiaCities}
              onChange={(e) => setPref('acceptOtherIndiaCities', e.target.checked)}
            />
            Open to other Indian cities
          </label>
          <label>
            Professional skills (full weight)
            <ListField rows={3} value={p.professionalSkills} onChange={(v) => setP({ ...p, professionalSkills: v })} />
          </label>
          <label>
            Personal-project / learning skills (half weight, labelled separately)
            <ListField rows={2} value={p.personalProjectSkills} onChange={(v) => setP({ ...p, personalProjectSkills: v })} />
          </label>
          <label>
            Domains with professional experience (small boost)
            <ListField value={p.domains} onChange={(v) => setP({ ...p, domains: v })} />
          </label>
        </div>

        <div className="card form">
          <strong>Candidate details</strong>
          {FIELDS.map(([k, label]) => (
            <label key={k}>
              {label}
              <input value={p.candidate[k] ?? ''} onChange={(e) => setCand(k, e.target.value)} />
            </label>
          ))}
          <label>
            Summary
            <textarea rows={4} value={p.summary} onChange={(e) => setP({ ...p, summary: e.target.value })} />
          </label>
        </div>
      </div>

      <div className="card form">
        <div className="row-between">
          <strong>Professional experience</strong>
          <button onClick={() => setP({ ...p, experience: [...p.experience, { company: '', role: '', period: '', highlights: [] }] })}>+ Add</button>
        </div>
        {p.experience.map((x, i) => {
          const upd = (patch: Partial<typeof x>) =>
            setP({ ...p, experience: p.experience.map((e, j) => (j === i ? { ...e, ...patch } : e)) });
          return (
            <div key={i} className="exp">
              <div className="row-gap">
                <input className="grow" placeholder="Company / project" value={x.company} onChange={(e) => upd({ company: e.target.value })} />
                <input className="grow" placeholder="Role" value={x.role} onChange={(e) => upd({ role: e.target.value })} />
                <input placeholder="Period" value={x.period} onChange={(e) => upd({ period: e.target.value })} />
                <button className="danger" onClick={() => setP({ ...p, experience: p.experience.filter((_, j) => j !== i) })}>
                  Remove
                </button>
              </div>
              <textarea
                rows={3}
                placeholder="Highlights, one per line"
                value={x.highlights.join('\n')}
                onChange={(e) => upd({ highlights: e.target.value.split('\n') })}
              />
            </div>
          );
        })}
      </div>

      <h2>Résumés</h2>
      <div className="grid2">
        <ResumeCard variant="backend" label="Backend résumé" />
        <ResumeCard variant="fullstack" label="Full-stack résumé" />
      </div>
    </div>
  );
}

function ResumeCard({ variant, label }: { variant: 'backend' | 'fullstack'; label: string }) {
  const [r, setR] = useState<Resume | null>(null);
  const [summary, setSummary] = useState('');
  const [msg, setMsg] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const load = async () => {
    const all = await api<Resume[]>('GET', '/resumes');
    const mine = all.find((x) => x.variant === variant) ?? null;
    setR(mine);
    setSummary(mine?.summary ?? '');
  };
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function upload(file: File) {
    setMsg(null);
    const res = await apiFetch(`/resumes/${variant}/file`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream', 'X-Filename': encodeURIComponent(file.name) },
      body: file,
    });
    const data = await res.json().catch(() => ({}));
    setMsg(res.ok ? 'Uploaded' : data.error ?? 'Upload failed');
    await load();
  }

  return (
    <div className="card form">
      <strong>{label}</strong>
      {r?.filename ? (
        <div className="small">
          <a href={`/api/resumes/${variant}/file`} target="_blank" rel="noreferrer">
            {r.filename}
          </a>{' '}
          · uploaded {fmtDate(r.uploaded_at)}{' '}
          <button
            className="danger"
            onClick={async () => {
              if (!confirm(`Delete the stored ${label} file?`)) return;
              await api('DELETE', `/resumes/${variant}/file`);
              await load();
            }}
          >
            Delete file
          </button>
        </div>
      ) : (
        <div className="muted small">No file yet (PDF/DOC/DOCX, stored in ./data/resumes on this laptop).</div>
      )}
      <input ref={fileRef} type="file" accept=".pdf,.doc,.docx" onChange={(e) => e.target.files?.[0] && upload(e.target.files[0])} />
      <label>
        What this variant emphasises (for your reference)
        <textarea rows={3} value={summary} onChange={(e) => setSummary(e.target.value)} />
      </label>
      <div className="row-gap">
        <button
          onClick={async () => {
            await api('PATCH', `/resumes/${variant}`, { summary });
            setMsg('Saved');
          }}
        >
          Save note
        </button>
        {msg && <span className="small muted">{msg}</span>}
      </div>
    </div>
  );
}
