import { useEffect, useState } from 'react';
import { api, type Answer } from '../api';
import { CopyButton } from '../components/JobDetail';

type Draft = Omit<Answer, 'id'> & { id?: number };
const EMPTY: Draft = { question: '', answer: '', tags: [], always_show: false };

export function AnswersPage() {
  const [items, setItems] = useState<Answer[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const load = () => api<Answer[]>('GET', '/answers').then(setItems).catch((e) => setErr(e.message));
  useEffect(() => {
    void load();
  }, []);

  return (
    <div className="page">
      <h1>Saved screening answers</h1>
      <p className="muted small">
        Answers marked “always show” appear on every job. Others appear when one of their tags occurs in the job text (tags “relocation” and
        “location” show when the job is outside your preferred cities and not remote in India). Leave anything you have not decided blank.
      </p>
      {err && <div className="error">{err}</div>}
      <AnswerEditor key="new" initial={EMPTY} onSaved={load} />
      {items.map((a) => (
        <AnswerEditor key={a.id} initial={a} onSaved={load} />
      ))}
    </div>
  );
}

function AnswerEditor({ initial, onSaved }: { initial: Draft; onSaved: () => void }) {
  const [d, setD] = useState<Draft>(initial);
  const [tags, setTags] = useState(initial.tags.join(', '));
  const [msg, setMsg] = useState<string | null>(null);
  const isNew = !initial.id;

  async function save() {
    setMsg(null);
    const body = { ...d, tags: tags.split(',').map((t) => t.trim()).filter(Boolean) };
    delete body.id;
    try {
      if (isNew) {
        await api('POST', '/answers', body);
        setD(EMPTY);
        setTags('');
      } else await api('PUT', `/answers/${initial.id}`, body);
      setMsg('Saved');
      onSaved();
    } catch (e) {
      setMsg((e as Error).message);
    }
  }

  return (
    <div className={`card form ${isNew ? 'new-answer' : ''}`}>
      {isNew && <strong>Add an answer</strong>}
      <div className="row-gap">
        <input className="grow" placeholder="Question" value={d.question} onChange={(e) => setD({ ...d, question: e.target.value })} />
        <label className="check small">
          <input type="checkbox" checked={d.always_show} onChange={(e) => setD({ ...d, always_show: e.target.checked })} />
          always show
        </label>
      </div>
      <textarea rows={3} placeholder="Answer (leave blank if undecided)" value={d.answer} onChange={(e) => setD({ ...d, answer: e.target.value })} />
      <div className="row-gap">
        <input className="grow" placeholder="Tags, comma-separated (e.g. node.js, fintech, visa)" value={tags} onChange={(e) => setTags(e.target.value)} />
        {!isNew && <CopyButton text={d.answer} />}
        <button className="primary" onClick={save} disabled={!d.question.trim()}>
          {isNew ? 'Add' : 'Save'}
        </button>
        {!isNew && (
          <button
            className="danger"
            onClick={async () => {
              if (!confirm('Delete this answer?')) return;
              await api('DELETE', `/answers/${initial.id}`);
              onSaved();
            }}
          >
            Delete
          </button>
        )}
        {msg && <span className="small muted">{msg}</span>}
      </div>
    </div>
  );
}
