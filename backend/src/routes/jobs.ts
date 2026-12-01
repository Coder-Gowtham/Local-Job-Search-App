import { createHash } from 'node:crypto';
import { Router } from 'express';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import type { AppDeps } from '../app.js';
import { withTransaction } from '../db.js';
import { getProfile } from '../profile.js';
import { providerFor } from '../submission/providers.js';
import { scoreColumns } from '../sync.js';
import { ah, HttpError, idParam } from './util.js';

export const STATUSES = ['new', 'shortlisted', 'ready', 'applied', 'interview', 'rejected', 'skipped'] as const;

const LIST_COLUMNS = `j.id, j.provider, j.board_id, j.company, j.title, j.location, j.workplace_type, j.department,
  j.apply_url, j.posting_url, j.published_at, j.first_seen_at, j.last_seen_at, j.is_active, j.inactive_since,
  j.initial_import, j.seen_by_user_at, j.match_score, j.match_reasons, j.match_flags, j.location_class,
  j.recommended_resume, COALESCE(a.status, 'new') AS status, a.applied_at`;

export function jobsRouter(deps: AppDeps) {
  const r = Router();
  const { db } = deps;

  r.get('/', ah(async (req, res) => {
    const q = z
      .object({
        company: z.string().optional(),
        minScore: z.coerce.number().min(0).max(100).optional(),
        location: z.string().optional(),
        status: z.string().optional(),
        availability: z.enum(['active', 'inactive', 'all']).default('active'),
        view: z.enum(['all', 'new', 'fresh']).default('all'),
        q: z.string().max(200).optional(),
        sort: z.enum(['score', 'first_seen', 'published']).default('score'),
        limit: z.coerce.number().int().min(1).max(1000).default(300),
      })
      .parse(req.query);
    const where: string[] = [];
    const args: unknown[] = [];
    const add = (sql: string, v: unknown) => {
      args.push(v);
      where.push(sql.replace('?', `$${args.length}`));
    };
    if (q.company) add('j.company = ?', q.company);
    if (q.minScore !== undefined) add('j.match_score >= ?', q.minScore);
    if (q.location) {
      if (q.location.startsWith('class:')) add('j.location_class = ANY(?::text[])', q.location.slice(6).split(','));
      else add('j.location ILIKE ?', `%${q.location}%`);
    }
    if (q.status) add(`COALESCE(a.status, 'new') = ANY(?::text[])`, q.status.split(','));
    if (q.availability !== 'all') where.push(q.availability === 'active' ? 'j.is_active' : 'NOT j.is_active');
    if (q.view === 'new') where.push('j.seen_by_user_at IS NULL');
    if (q.view === 'fresh') where.push(`NOT j.initial_import AND j.first_seen_at > now() - interval '72 hours'`);
    if (q.q) {
      args.push(`%${q.q}%`);
      where.push(`(j.title ILIKE $${args.length} OR j.company ILIKE $${args.length})`);
    }
    const order =
      q.sort === 'first_seen'
        ? 'j.first_seen_at DESC, j.match_score DESC'
        : q.sort === 'published'
          ? 'j.published_at DESC NULLS LAST, j.match_score DESC'
          : 'j.match_score DESC, j.first_seen_at DESC';
    args.push(q.limit);
    const { rows } = await db.query(
      `SELECT ${LIST_COLUMNS} FROM jobs j LEFT JOIN applications a ON a.job_id = j.id
       ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY ${order} LIMIT $${args.length}`,
      args,
    );
    res.json(rows);
  }));

  r.get('/facets', ah(async (_req, res) => {
    const [companies, statuses, counts] = await Promise.all([
      db.query(`SELECT company, count(*) FILTER (WHERE is_active)::int AS active FROM jobs GROUP BY company ORDER BY lower(company)`),
      db.query(`SELECT COALESCE(a.status,'new') AS status, count(*)::int AS n FROM jobs j LEFT JOIN applications a ON a.job_id=j.id GROUP BY 1`),
      db.query(`SELECT
          count(*) FILTER (WHERE is_active AND seen_by_user_at IS NULL)::int AS unseen,
          count(*) FILTER (WHERE is_active AND NOT initial_import AND first_seen_at > now() - interval '72 hours')::int AS fresh,
          count(*) FILTER (WHERE is_active)::int AS active
        FROM jobs`),
    ]);
    res.json({ companies: companies.rows, statuses: statuses.rows, ...counts.rows[0] });
  }));

  r.post('/mark-seen', ah(async (req, res) => {
    const body = z.object({ ids: z.array(z.number().int()).optional() }).parse(req.body ?? {});
    const result = body.ids
      ? await db.query('UPDATE jobs SET seen_by_user_at = now() WHERE seen_by_user_at IS NULL AND id = ANY($1)', [body.ids])
      : await db.query('UPDATE jobs SET seen_by_user_at = now() WHERE seen_by_user_at IS NULL');
    res.json({ updated: result.rowCount });
  }));

  r.get('/:id', ah(async (req, res) => {
    const id = idParam(req);
    const job = (
      await db.query(
        `SELECT j.*, COALESCE(a.status,'new') AS status, COALESCE(a.notes,'') AS notes, a.applied_at, a.resume_variant
         FROM jobs j LEFT JOIN applications a ON a.job_id = j.id WHERE j.id = $1`,
        [id],
      )
    ).rows[0];
    if (!job) throw new HttpError(404, 'Job not found');
    const [events, submissions, answers, resumes, profile] = await Promise.all([
      db.query('SELECT * FROM application_events WHERE job_id = $1 ORDER BY at DESC', [id]),
      db.query('SELECT * FROM submissions WHERE job_id = $1 ORDER BY approved_at DESC', [id]),
      db.query('SELECT * FROM answers ORDER BY always_show DESC, id'),
      db.query('SELECT variant, filename, summary, uploaded_at FROM resumes'),
      getProfile(db),
    ]);
    const text = `${job.title}\n${job.location}\n${job.description_text}`.toLowerCase();
    const needsRelocation = !['preferred_city', 'remote_india'].includes(job.location_class);
    const relevant = answers.rows.filter(
      (a) =>
        a.always_show ||
        (a.tags as string[]).some(
          (t) => (t === 'relocation' || t === 'location' ? needsRelocation : text.includes(t.toLowerCase())),
        ),
    );
    res.json({
      job,
      events: events.rows,
      submissions: submissions.rows,
      answers: relevant,
      resumes: resumes.rows,
      candidate: profile.candidate,
    });
  }));

  r.post('/:id/seen', ah(async (req, res) => {
    await db.query('UPDATE jobs SET seen_by_user_at = COALESCE(seen_by_user_at, now()) WHERE id = $1', [idParam(req)]);
    res.json({ ok: true });
  }));

  r.post('/manual', ah(async (req, res) => {
    const body = z
      .object({
        url: z.string().url().refine((u) => /^https?:\/\//i.test(u), 'must be http(s)'),
        company: z.string().min(1).max(200),
        title: z.string().min(1).max(300),
        location: z.string().max(300).default(''),
        description: z.string().max(100_000).default(''),
        publishedAt: z.string().optional(),
      })
      .parse(req.body);
    const url = new URL(body.url);
    url.hash = '';
    const externalId = createHash('sha256').update(url.toString()).digest('hex').slice(0, 24);
    const profile = await getProfile(db);
    const s = scoreColumns(
      { title: body.title, company: body.company, location: body.location, descriptionText: body.description },
      profile,
    );
    const published = body.publishedAt ? new Date(body.publishedAt) : null;
    const { rows } = await db.query(
      `INSERT INTO jobs (provider, board_token, external_id, company, title, location, description_text, apply_url,
                         posting_url, published_at, match_score, match_reasons, match_flags, location_class, recommended_resume)
       VALUES ('manual','manual',$1,$2,$3,$4,$5,$6,$6,$7,$8,$9,$10,$11,$12)
       ON CONFLICT (provider, board_token, external_id) DO NOTHING RETURNING id`,
      [externalId, body.company, body.title, body.location, body.description, url.toString(),
        published && !Number.isNaN(published.getTime()) ? published : null, ...s],
    );
    if (!rows[0]) throw new HttpError(409, 'This job URL has already been added');
    res.status(201).json({ id: rows[0].id });
  }));

  /**
   * Runs `fn` in one transaction with this job's application row locked, so status, history and submissions are
   * saved together and concurrent requests for the same job take turns. The job is locked first (the same order
   * as deleting it); KEY SHARE stops it being deleted but does not block sync from updating it.
   */
  function withApplication<T>(jobId: number, fn: (c: PoolClient, status: string) => Promise<T>): Promise<T> {
    return withTransaction(db, async (c) => {
      const job = await c.query('SELECT 1 FROM jobs WHERE id = $1 FOR KEY SHARE', [jobId]);
      if (!job.rowCount) throw new HttpError(404, 'Job not found');
      await c.query('INSERT INTO applications (job_id) VALUES ($1) ON CONFLICT DO NOTHING', [jobId]);
      const { rows } = await c.query('SELECT status FROM applications WHERE job_id = $1 FOR UPDATE', [jobId]);
      return fn(c, rows[0].status);
    });
  }

  /** Updates the status and its history. Call inside withApplication, passing the status it read. */
  async function setStatus(c: PoolClient, jobId: number, from: string, to: string, note: string | null) {
    await c.query('UPDATE applications SET status = $2, status_updated_at = now() WHERE job_id = $1', [jobId, to]);
    if (from !== to) {
      await c.query('INSERT INTO application_events (job_id, from_status, to_status, note) VALUES ($1,$2,$3,$4)', [
        jobId, from, to, note,
      ]);
    }
  }

  r.patch('/:id/application', ah(async (req, res) => {
    const id = idParam(req);
    const body = z
      .object({
        status: z.enum(STATUSES).optional(),
        notes: z.string().max(20_000).optional(),
        resumeVariant: z.enum(['backend', 'fullstack']).nullable().optional(),
      })
      .parse(req.body);
    await withApplication(id, async (c, current) => {
      if (body.status === 'applied' && current !== 'applied') {
        throw new HttpError(400, 'Use “Mark as applied” to confirm the submission — Applied requires a recorded confirmation.');
      }
      if (body.notes !== undefined) await c.query('UPDATE applications SET notes = $2 WHERE job_id = $1', [id, body.notes]);
      if (body.resumeVariant !== undefined)
        await c.query('UPDATE applications SET resume_variant = $2 WHERE job_id = $1', [id, body.resumeVariant]);
      if (body.status) await setStatus(c, id, current, body.status, null);
    });
    // Kept outside the transaction: it updates the jobs row, which a running sync may hold for a while.
    await db.query('UPDATE jobs SET seen_by_user_at = now() WHERE id = $1 AND seen_by_user_at IS NULL', [id]);
    res.json({ ok: true });
  }));

  // Step 1 of submission: explicit review + approval for this one job.
  r.post('/:id/submission/approve', ah(async (req, res) => {
    const id = idParam(req);
    const body = z
      .object({
        reviewed: z.literal(true, { errorMap: () => ({ message: 'You must confirm you reviewed this application' }) }),
        resumeVariant: z.enum(['backend', 'fullstack']).nullable().default(null),
      })
      .parse(req.body);

    // The approval is committed before the provider is called, so nothing is opened or submitted without one.
    const { submissionId, provider, sj } = await withApplication(id, async (c, current) => {
      const job = (await c.query('SELECT * FROM jobs WHERE id = $1', [id])).rows[0];
      const sj = { id, provider: job.provider, applyUrl: job.apply_url, company: job.company, title: job.title };
      const provider = providerFor(sj);
      await c.query(`UPDATE submissions SET state = 'cancelled' WHERE job_id = $1 AND state = 'approved'`, [id]);
      const sub = await c.query(
        `INSERT INTO submissions (job_id, provider, state, resume_variant) VALUES ($1,$2,'approved',$3) RETURNING id`,
        [id, provider.id, body.resumeVariant],
      );
      if (body.resumeVariant)
        await c.query('UPDATE applications SET resume_variant = $2 WHERE job_id = $1', [id, body.resumeVariant]);
      if (['new', 'shortlisted'].includes(current)) await setStatus(c, id, current, 'ready', 'Approved for submission');
      return { submissionId: sub.rows[0].id as number, provider, sj };
    });

    let result;
    try {
      result = await provider.submit(sj, { resumeVariant: body.resumeVariant });
    } catch (err) {
      await db.query(`UPDATE submissions SET state = 'failed' WHERE id = $1 AND state = 'approved'`, [submissionId]);
      throw err;
    }
    const { rows } = await db.query('UPDATE submissions SET result = $2 WHERE id = $1 RETURNING *', [submissionId, result]);
    res.json({ submission: rows[0], result });
  }));

  // Step 2: the user confirms the application was actually submitted -> Applied.
  r.post('/:id/submission/confirm', ah(async (req, res) => {
    const id = idParam(req);
    const body = z
      .object({
        confirmed: z.literal(true, { errorMap: () => ({ message: 'Confirm that you submitted the application' }) }),
        note: z.string().max(2000).default(''),
        appliedAt: z.string().optional(),
      })
      .parse(req.body);
    const appliedAt = body.appliedAt ? new Date(body.appliedAt) : new Date();
    if (Number.isNaN(appliedAt.getTime())) throw new HttpError(400, 'Invalid applied date');
    await withApplication(id, async (c, current) => {
      const sub = (
        await c.query(`SELECT id FROM submissions WHERE job_id = $1 AND state = 'approved' ORDER BY approved_at DESC LIMIT 1`, [id])
      ).rows[0];
      if (!sub) throw new HttpError(400, 'Review and approve the application first.');
      await c.query(`UPDATE submissions SET state = 'confirmed', confirmed_at = now(), confirmation_note = $2 WHERE id = $1`, [
        sub.id, body.note,
      ]);
      await setStatus(c, id, current, 'applied', body.note || 'Submission confirmed');
      await c.query('UPDATE applications SET applied_at = $2 WHERE job_id = $1', [id, appliedAt]);
    });
    res.json({ ok: true });
  }));

  r.post('/:id/submission/cancel', ah(async (req, res) => {
    const id = idParam(req);
    await withApplication(id, (c) =>
      c.query(`UPDATE submissions SET state = 'cancelled' WHERE job_id = $1 AND state = 'approved'`, [id]),
    );
    res.json({ ok: true });
  }));

  return r;
}
