import { useState } from 'react';
import { api } from '../api';

export function ManualJobForm({ onAdded }: { onAdded: (id: number) => void }) {
  const [f, setF] = useState({ url: '', company: '', title: '', location: '', description: '', publishedAt: '' });
  const [err, setErr] = useState<string | null>(null);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setErr(null);
    try {
      const r = await api<{ id: number }>('POST', '/jobs/manual', {
        ...f,
        publishedAt: f.publishedAt ? new Date(f.publishedAt).toISOString() : undefined,
      });
      onAdded(r.id);
    } catch (e2) {
      setErr((e2 as Error).message);
    }
  }

  return (
    <form className="card form" onSubmit={submit}>
      <strong>Add an individual job</strong>
      <span className="muted small">Paste the official posting / application URL and the details from the page.</span>
      <input required type="url" placeholder="Official job URL (https://…)" value={f.url} onChange={set('url')} />
      <div className="row-gap">
        <input required className="grow" placeholder="Company" value={f.company} onChange={set('company')} />
        <input required className="grow" placeholder="Job title" value={f.title} onChange={set('title')} />
      </div>
      <div className="row-gap">
        <input className="grow" placeholder="Location (e.g. Bengaluru / Remote - India)" value={f.location} onChange={set('location')} />
        <label className="small">
          Published <input type="date" value={f.publishedAt} onChange={set('publishedAt')} />
        </label>
      </div>
      <textarea rows={6} placeholder="Job description (paste for better matching)" value={f.description} onChange={set('description')} />
      {err && <div className="error">{err}</div>}
      <div>
        <button className="primary" type="submit">
          Add job
        </button>
      </div>
    </form>
  );
}
