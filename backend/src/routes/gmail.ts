import { Router } from 'express';
import { z } from 'zod';
import type { AppDeps } from '../app.js';
import { ReplyService } from '../gmail/replies.js';
import type { GmailService } from '../gmail/service.js';
import { ah, HttpError, idParam } from './util.js';

export const ThreadId = z.string().regex(/^[0-9a-f]{1,32}$/i, 'Invalid conversation ID');
const MAX_LINKED = 20;

/**
 * Gmail for any number of accounts. All of these routes need a login (see app.ts). Accounts are read-only unless
 * replies are turned on, and a reply is sent only after it has been reviewed (see ReplyService). Conversation IDs only mean something within one account, so they're always used
 * together with an account.
 */
export function gmailRouter({ db }: AppDeps, gmail: GmailService) {
  const r = Router();
  const replies = new ReplyService(db, gmail);

  /** The job linked to each of an account's conversations. */
  async function linkedJobs(accountHash: string, threadIds: string[]) {
    const { rows } = await db.query(
      `SELECT l.thread_id, j.id, j.title, j.company FROM gmail_thread_jobs l JOIN jobs j ON j.id = l.job_id
       WHERE l.account_hash = $1 AND l.thread_id = ANY($2::text[])`,
      [accountHash, threadIds],
    );
    return new Map(rows.map((x) => [x.thread_id as string, { id: x.id, title: x.title, company: x.company }]));
  }

  r.get('/status', ah(async (_req, res) => res.json(await gmail.status())));

  // --- connecting ---
  r.post('/connect', ah(async (req, res) => {
    const { replies: askToSend } = z.object({ replies: z.boolean().default(false) }).parse(req.body ?? {});
    res.json({ url: gmail.startConnect(res.locals.sessionId, `http://${req.headers.host}`, askToSend) });
  }));

  // Google returns to the page /oauth/callback, which sends the code here. That makes this a normal request from
  // the app's own page, so the login cookie and request checks apply as usual.
  r.post('/callback', ah(async (req, res) => {
    const { state, code } = z.object({ state: z.string().min(1).max(500), code: z.string().min(1).max(2000) }).parse(req.body);
    res.json(await gmail.finishConnect(res.locals.sessionId, state, code));
  }));

  r.delete('/accounts/:id', ah(async (req, res) => res.json(await gmail.disconnect(idParam(req)))));

  // --- labels: one per account ---
  r.get('/accounts/:id/labels', ah(async (req, res) => res.json(await gmail.userLabels(idParam(req)))));
  r.put('/accounts/:id/label', ah(async (req, res) => {
    const { label } = z.object({ label: z.string().trim().min(1).max(225) }).parse(req.body);
    await gmail.setLabel(idParam(req), label);
    res.json({ label });
  }));

  // --- conversations ---
  r.get('/accounts/:id/threads', ah(async (req, res) => {
    const id = idParam(req);
    const { q, pageToken } = z
      .object({ q: z.string().trim().max(500).optional(), pageToken: z.string().max(500).optional() })
      .parse(req.query);
    const { hash } = await gmail.usableAccount(id);
    const result = await gmail.list(id, q || undefined, pageToken || undefined);
    const jobs = await linkedJobs(hash, result.threads.map((t) => t.id));
    res.json({ ...result, threads: result.threads.map((t) => ({ ...t, accountId: id, job: jobs.get(t.id) ?? null })) });
  }));

  r.get('/accounts/:id/threads/:threadId', ah(async (req, res) => {
    const id = idParam(req);
    const threadId = ThreadId.parse(req.params.threadId);
    const { hash } = await gmail.usableAccount(id);
    const thread = await gmail.read(id, threadId);
    const [jobs, pendingReply] = await Promise.all([linkedJobs(hash, [threadId]), replies.pending(hash, threadId)]);
    res.json({ ...thread, accountId: id, job: jobs.get(threadId) ?? null, pendingReply });
  }));

  // --- replies: review first, then send exactly what was reviewed ---
  r.post('/accounts/:id/threads/:threadId/replies', ah(async (req, res) => {
    const threadId = ThreadId.parse(req.params.threadId);
    const input = z
      .object({ messageId: ThreadId, latestMessageId: ThreadId, text: z.string().max(20_000) })
      .strict() // the recipient, subject and sending account can't be chosen by the request
      .parse(req.body);
    res.json(await replies.review(res.locals.sessionId, idParam(req), threadId, input));
  }));
  const replyId = (value: unknown) => z.string().uuid('Invalid reply ID').parse(value);
  r.post('/replies/:replyId/send', ah(async (req, res) => {
    res.json(await replies.send(res.locals.sessionId, replyId(req.params.replyId)));
  }));
  r.get('/replies/:replyId', ah(async (req, res) => res.json({ state: await replies.state(replyId(req.params.replyId)) })));
  r.post('/replies/:replyId/check', ah(async (req, res) => res.json({ state: await replies.check(replyId(req.params.replyId)) })));
  r.put('/replies/:replyId', ah(async (req, res) => {
    const { sent } = z.object({ sent: z.boolean() }).parse(req.body);
    res.json({ state: await replies.resolve(replyId(req.params.replyId), sent) });
  }));

  r.put('/accounts/:id/threads/:threadId/job', ah(async (req, res) => {
    const threadId = ThreadId.parse(req.params.threadId);
    const { jobId } = z.object({ jobId: z.number().int().positive().max(2_147_483_647).nullable() }).parse(req.body);
    const { hash } = await gmail.usableAccount(idParam(req));
    if (jobId === null) {
      await db.query('DELETE FROM gmail_thread_jobs WHERE account_hash = $1 AND thread_id = $2', [hash, threadId]);
    } else {
      await db
        .query(
          `INSERT INTO gmail_thread_jobs (account_hash, thread_id, job_id) VALUES ($1, $2, $3)
           ON CONFLICT (account_hash, thread_id) DO UPDATE SET job_id = $3, created_at = now()`,
          [hash, threadId, jobId],
        )
        .catch((err) => {
          if (err.code === '23503') throw new HttpError(400, 'That job no longer exists');
          throw err;
        });
    }
    res.json({ job: (await linkedJobs(hash, [threadId])).get(threadId) ?? null });
  }));

  // One job's most recently linked conversations, from every saved account. If one account has a problem, it's
  // reported separately and the others still load.
  r.get('/jobs/:id/threads', ah(async (req, res) => {
    const { rows } = await db.query(
      `SELECT a.id AS account_id, l.thread_id FROM gmail_thread_jobs l JOIN gmail_accounts a USING (account_hash)
       WHERE l.job_id = $1 ORDER BY l.created_at DESC LIMIT $2`,
      [idParam(req), MAX_LINKED],
    );
    const byAccount = new Map<number, string[]>();
    for (const row of rows) byAccount.set(row.account_id, [...(byAccount.get(row.account_id) ?? []), row.thread_id]);

    const problems: { accountId: number; error: string }[] = [];
    const lists = await Promise.all(
      [...byAccount].map(async ([accountId, threadIds]) => {
        try {
          return (await gmail.summariesOf(accountId, threadIds)).map((t) => ({ ...t, accountId }));
        } catch (err) {
          if (!(err instanceof HttpError)) throw err;
          problems.push({ accountId, error: err.message });
          return [];
        }
      }),
    );
    const threads = lists.flat().sort((a, b) => (b.date ?? '').localeCompare(a.date ?? ''));
    res.json({ threads, problems });
  }));

  return r;
}
