import { useCallback, useEffect, useState } from 'react';
import { api, todayLocal, type Todo } from '../api';
import { TodoForm, TodoItem } from '../components/Todos';

export function TodosPage() {
  const [todos, setTodos] = useState<Todo[] | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setTodos(await api<Todo[]>('GET', '/todos'));
      setErr(null);
    } catch (e) {
      setErr((e as Error).message);
    }
  }, []);
  useEffect(() => void load(), [load]);

  // Dates are YYYY-MM-DD text, so comparing them as text gives the right order.
  const today = todayLocal();
  const open = (todos ?? []).filter((t) => !t.done_at);
  const done = (todos ?? []).filter((t) => t.done_at);
  const groups: [string, Todo[]][] = [
    ['Overdue', open.filter((t) => t.due_date && t.due_date < today)],
    ['Today', open.filter((t) => t.due_date === today)],
    ['Upcoming', open.filter((t) => t.due_date && t.due_date > today)],
    ['No due date', open.filter((t) => !t.due_date)],
  ];
  const items = (list: Todo[]) => list.map((t) => <TodoItem key={t.id} todo={t} onChanged={load} />);

  return (
    <div className="page">
      <h1>To-do</h1>
      <div className="card">
        <TodoForm onSaved={load} />
      </div>
      {err && <div className="error">{err}</div>}
      {!todos && !err && <div className="muted">Loading…</div>}
      {todos && open.length === 0 && <div className="empty">Nothing to do. Add a task above, or from a job's panel.</div>}
      {groups.map(
        ([label, list]) =>
          list.length > 0 && (
            <section key={label}>
              <h3>
                {label} ({list.length})
              </h3>
              <div className="card">{items(list)}</div>
            </section>
          ),
      )}
      {done.length > 0 && (
        <details>
          <summary className="muted">Done ({done.length})</summary>
          <div className="card">{items(done)}</div>
        </details>
      )}
    </div>
  );
}
