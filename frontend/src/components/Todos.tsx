import { useCallback, useEffect, useState } from 'react';
import { api, fmtDay, todayLocal, type JobSummary, type Todo } from '../api';

export interface LinkedJob {
  id: number;
  title: string;
  company: string;
}

/** Searches all jobs (any status, open or closed) and lets you pick one to link. */
export function JobPicker({ value, onChange }: { value: LinkedJob | null; onChange: (job: LinkedJob | null) => void }) {
  const [q, setQ] = useState('');
  const [results, setResults] = useState<JobSummary[] | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    setResults(null);
    setErr(null);
    if (q.trim().length < 2) return;
    let stale = false; // ignore responses to an older search
    const timer = setTimeout(() => {
      const params = new URLSearchParams({ q: q.trim(), availability: 'all', limit: '8' });
      api<JobSummary[]>('GET', `/jobs?${params}`)
        .then((r) => !stale && setResults(r))
        .catch((e) => !stale && setErr(e.message));
    }, 250);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [q]);

  if (value) {
    return (
      <div className="row-gap small">
        <span>
          Linked job: <strong>{value.title}</strong> · {value.company}
        </span>
        <button type="button" onClick={() => onChange(null)}>
          Unlink
        </button>
      </div>
    );
  }
  return (
    <div>
      <input
        className="full"
        aria-label="Link a job"
        placeholder="Link a job (optional): search by title or company"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => e.key === 'Enter' && e.preventDefault()} // Enter here searches; it shouldn't save the task
      />
      {err && <div className="error small">{err}</div>}
      {results && (
        <div className="picker">
          {results.length === 0 && <span className="muted small">No matching jobs</span>}
          {results.map((j) => (
            <button
              type="button"
              key={j.id}
              onClick={() => {
                onChange({ id: j.id, title: j.title, company: j.company });
                setQ('');
              }}
            >
              {j.title} <span className="muted small">· {j.company}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** Adds a task, or edits one if `todo` is given. With `fixedJobId`, new tasks link to that job and the picker is hidden. */
export function TodoForm({
  todo,
  fixedJobId,
  initial,
  gmail,
  onSaved,
  onCancel,
}: {
  todo?: Todo;
  fixedJobId?: number;
  /** Starting values for a new task. */
  initial?: { title: string; job: LinkedJob | null };
  /** The email conversation a new task comes from. */
  gmail?: { accountId: number; threadId: string };
  onSaved: () => Promise<void> | void;
  onCancel?: () => void;
}) {
  const [title, setTitle] = useState(todo?.title ?? initial?.title.slice(0, 300) ?? '');
  const [dueDate, setDueDate] = useState(todo?.due_date ?? '');
  const [notes, setNotes] = useState(todo?.notes ?? '');
  const [job, setJob] = useState<LinkedJob | null>(
    todo?.job_id ? { id: todo.job_id, title: todo.job_title ?? '', company: todo.job_company ?? '' } : (initial?.job ?? null),
  );
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setErr(null);
    const body = { title, notes, dueDate: dueDate || null, ...(fixedJobId ? {} : { jobId: job?.id ?? null }) };
    try {
      if (todo) await api('PATCH', `/todos/${todo.id}`, body);
      else {
        await api('POST', '/todos', { ...body, ...(fixedJobId ? { jobId: fixedJobId } : {}), ...(gmail ? { gmail } : {}) });
        setTitle('');
        setDueDate('');
        setNotes('');
        setJob(initial?.job ?? null);
      }
      await onSaved();
    } catch (e2) {
      setErr((e2 as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="form" onSubmit={save}>
      <div className="row-gap wrap">
        <input
          className="grow"
          required
          maxLength={300}
          aria-label="Task"
          placeholder="Task, e.g. Send availability to the recruiter"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
        />
        <input type="date" aria-label="Due date" title="Due date (optional)" value={dueDate} onChange={(e) => setDueDate(e.target.value)} />
        <button className="primary" disabled={busy || !title.trim()}>
          {todo ? 'Save' : 'Add task'}
        </button>
        {onCancel && (
          <button type="button" onClick={onCancel}>
            Cancel
          </button>
        )}
      </div>
      <textarea
        rows={2}
        maxLength={10000}
        aria-label="Notes"
        placeholder="Notes (optional)"
        value={notes}
        onChange={(e) => setNotes(e.target.value)}
      />
      {!fixedJobId && <JobPicker value={job} onChange={setJob} />}
      {err && <div className="error">{err}</div>}
    </form>
  );
}

export function TodoItem({ todo, inJob, onChanged }: { todo: Todo; inJob?: boolean; onChanged: () => Promise<void> | void }) {
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const done = !!todo.done_at;
  const today = todayLocal();
  const overdue = !done && !!todo.due_date && todo.due_date < today;
  const dueToday = !done && todo.due_date === today;

  async function act(fn: () => Promise<unknown>) {
    setBusy(true);
    setErr(null);
    try {
      await fn();
      await onChanged();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  if (editing) {
    return (
      <div className="todo">
        <div className="grow">
          <TodoForm
            todo={todo}
            fixedJobId={inJob ? (todo.job_id ?? undefined) : undefined}
            onCancel={() => setEditing(false)}
            onSaved={async () => {
              setEditing(false);
              await onChanged();
            }}
          />
        </div>
      </div>
    );
  }

  return (
    <div className={done ? 'todo done' : 'todo'}>
      <input
        type="checkbox"
        aria-label={`Done: ${todo.title}`}
        checked={done}
        disabled={busy}
        onChange={() => act(() => api('PATCH', `/todos/${todo.id}`, { done: !done }))}
      />
      <div className="grow">
        <div className="todo-title">{todo.title}</div>
        <div className="small muted">
          {todo.due_date && (
            <span className={overdue ? 'err-text' : dueToday ? 'flag' : ''}>
              {overdue ? 'Overdue: ' : dueToday ? 'Due today: ' : 'Due '}
              {fmtDay(todo.due_date)}
            </span>
          )}
          {!inJob && todo.job_id && (
            <>
              {todo.due_date && ' · '}
              <a href={`#jobs/${todo.job_id}`}>
                {todo.job_title} at {todo.job_company}
              </a>
            </>
          )}
          {todo.gmail_account_id && todo.gmail_thread_id && (
            <>
              {(todo.due_date || (!inJob && todo.job_id)) && ' · '}
              <a href={`#inbox/${todo.gmail_account_id}/${todo.gmail_thread_id}`}>Email</a>
            </>
          )}
        </div>
        {todo.notes && <div className="todo-notes small">{todo.notes}</div>}
        {err && <div className="error small">{err}</div>}
      </div>
      <button disabled={busy} onClick={() => setEditing(true)}>
        Edit
      </button>
      <button
        className="danger"
        disabled={busy}
        onClick={() => confirm(`Delete “${todo.title}”? This can't be undone.`) && act(() => api('DELETE', `/todos/${todo.id}`))}
      >
        Delete
      </button>
    </div>
  );
}

/** Tasks linked to one job, shown in its detail panel. */
export function JobTodos({ jobId }: { jobId: number }) {
  const [todos, setTodos] = useState<Todo[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      setTodos(await api<Todo[]>('GET', `/todos?jobId=${jobId}`));
      setErr(null);
    } catch (e) {
      setErr((e as Error).message);
    }
  }, [jobId]);
  useEffect(() => void load(), [load]);

  return (
    <div className="card">
      {err && <div className="error">{err}</div>}
      {todos.map((t) => (
        <TodoItem key={t.id} todo={t} inJob onChanged={load} />
      ))}
      <TodoForm fixedJobId={jobId} onSaved={load} />
    </div>
  );
}
