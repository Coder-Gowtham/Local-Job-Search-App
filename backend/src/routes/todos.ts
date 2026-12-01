import { Router } from 'express';
import { z } from 'zod';
import type { AppDeps } from '../app.js';
import { ThreadId } from './gmail.js';
import { ah, HttpError, idParam } from './util.js';

// due_date is returned as text: pg would turn a DATE into a JS Date, which can shift the day between timezones.
const SELECT_TODO = `
  SELECT t.id, t.title, t.notes, to_char(t.due_date, 'YYYY-MM-DD') AS due_date, t.done_at, t.job_id, t.created_at,
         j.title AS job_title, j.company AS job_company,
         -- both are empty if the account isn't saved any more, because the conversation can't be opened without it
         g.id AS gmail_account_id, CASE WHEN g.id IS NOT NULL THEN t.gmail_thread_id END AS gmail_thread_id
  FROM todos t LEFT JOIN jobs j ON j.id = t.job_id LEFT JOIN gmail_accounts g ON g.account_hash = t.gmail_account_hash`;

const fields = {
  title: z.string().trim().min(1, 'Enter a title').max(300),
  notes: z.string().max(10_000),
  dueDate: z.string().date('Use a real date in YYYY-MM-DD format').nullable(),
  jobId: z.number().int().positive().max(2_147_483_647).nullable(),
};
const CreateSchema = z.object({
  title: fields.title,
  notes: fields.notes.default(''),
  dueDate: fields.dueDate.default(null),
  jobId: fields.jobId.default(null),
  // The email it came from, set only when the task is created.
  gmail: z.object({ accountId: fields.jobId.unwrap(), threadId: ThreadId }).nullable().default(null),
});
// Every field is optional: a missing field is left alone, while null clears the due date or job link.
const UpdateSchema = z.object({ ...fields, done: z.boolean() }).partial();

/** Turns a foreign-key error (the linked job doesn't exist) into a clear 400. */
function missingJob(err: unknown): never {
  if ((err as { code?: string }).code === '23503') throw new HttpError(400, 'The linked job no longer exists');
  throw err;
}

export function todosRouter({ db }: AppDeps) {
  const r = Router();
  const getOne = async (id: number) => (await db.query(`${SELECT_TODO} WHERE t.id = $1`, [id])).rows[0];

  // Open tasks first (earliest due date first, undated last), then done tasks (most recently done first).
  r.get('/', ah(async (req, res) => {
    const id = z.coerce.number().int().positive().max(2_147_483_647).optional();
    const { jobId, gmailAccountId, gmailThreadId } = z
      .object({ jobId: id, gmailAccountId: id, gmailThreadId: ThreadId.optional() })
      .refine((q) => !q.gmailAccountId === !q.gmailThreadId, 'Give both the account and the conversation')
      .parse(req.query);
    const { rows } = await db.query(
      `${SELECT_TODO} WHERE ($1::int IS NULL OR t.job_id = $1)
         AND ($2::text IS NULL OR (t.gmail_thread_id = $2 AND g.id = $3::int))
       ORDER BY (t.done_at IS NOT NULL), t.done_at DESC, t.due_date ASC NULLS LAST, t.id`,
      [jobId ?? null, gmailThreadId ?? null, gmailAccountId ?? null],
    );
    res.json(rows);
  }));

  r.post('/', ah(async (req, res) => {
    const b = CreateSchema.parse(req.body);
    let accountHash: string | null = null;
    if (b.gmail) {
      const { rows } = await db.query('SELECT account_hash FROM gmail_accounts WHERE id = $1', [b.gmail.accountId]);
      if (!rows[0]) throw new HttpError(409, 'This Gmail account is not connected');
      accountHash = rows[0].account_hash;
    }
    const { rows } = await db
      .query(
        `INSERT INTO todos (title, notes, due_date, job_id, gmail_thread_id, gmail_account_hash)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [b.title, b.notes, b.dueDate, b.jobId, b.gmail?.threadId ?? null, accountHash],
      )
      .catch(missingJob);
    res.status(201).json(await getOne(rows[0].id));
  }));

  r.patch('/:id', ah(async (req, res) => {
    const id = idParam(req);
    const b = UpdateSchema.parse(req.body);
    const sets: string[] = [];
    const args: unknown[] = [id];
    const set = (column: string, value: unknown) => {
      if (value === undefined) return;
      args.push(value);
      sets.push(`${column} = $${args.length}`);
    };
    set('title', b.title);
    set('notes', b.notes);
    set('due_date', b.dueDate);
    set('job_id', b.jobId);
    // Marking a done task as done again keeps its original completion time.
    if (b.done !== undefined) sets.push(b.done ? 'done_at = COALESCE(done_at, now())' : 'done_at = NULL');
    if (!sets.length) throw new HttpError(400, 'Nothing to update');

    const result = await db
      .query(`UPDATE todos SET ${sets.join(', ')}, updated_at = now() WHERE id = $1`, args)
      .catch(missingJob);
    if (!result.rowCount) throw new HttpError(404, 'Task not found');
    res.json(await getOne(id));
  }));

  r.delete('/:id', ah(async (req, res) => {
    const result = await db.query('DELETE FROM todos WHERE id = $1', [idParam(req)]);
    if (!result.rowCount) throw new HttpError(404, 'Task not found');
    res.json({ ok: true });
  }));

  return r;
}
