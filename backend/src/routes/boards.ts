import { Router } from 'express';
import { z } from 'zod';
import type { AppDeps } from '../app.js';
import { parseBoardInput, PROVIDERS } from '../providers/index.js';
import { syncAll } from '../sync.js';
import { ah, HttpError, idParam } from './util.js';

export function boardsRouter(deps: AppDeps) {
  const r = Router();
  const { db } = deps;

  r.get('/', ah(async (_req, res) => {
    const { rows } = await db.query(
      `SELECT b.*, (SELECT count(*)::int FROM jobs j WHERE j.board_id = b.id AND j.is_active) AS active_jobs
       FROM boards b ORDER BY lower(b.name)`,
    );
    res.json(rows);
  }));

  r.post('/', ah(async (req, res) => {
    const body = z
      .object({
        input: z.string().min(1).max(500),
        provider: z.enum(PROVIDERS).optional(),
        region: z.enum(['global', 'eu']).optional(),
        name: z.string().max(200).optional(),
      })
      .parse(req.body);
    const ref = parseBoardInput(body.input, body.provider);
    if (!ref) {
      throw new HttpError(
        400,
        'Not a recognised Greenhouse, Lever or Ashby board. Paste a URL like https://boards.greenhouse.io/acme, https://jobs.lever.co/acme or https://jobs.ashbyhq.com/acme, or pick a provider and enter the board identifier.',
      );
    }
    if (body.region && ref.provider !== 'ashby') ref.region = body.region;
    const name = body.name?.trim() || ref.boardToken.replace(/[-_]/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
    const ins = await db.query(
      `INSERT INTO boards (provider, board_token, region, name) VALUES ($1,$2,$3,$4)
       ON CONFLICT (provider, board_token) DO NOTHING RETURNING *`,
      [ref.provider, ref.boardToken, ref.region, name],
    );
    if (!ins.rowCount) throw new HttpError(409, `${ref.provider}:${ref.boardToken} is already on your watchlist`);
    const board = ins.rows[0];
    // Sync the new board right away so the user sees jobs (or the error) immediately.
    const result = await syncAll(deps.sync, 'board_added', board.id);
    const fresh = (await db.query('SELECT * FROM boards WHERE id = $1', [board.id])).rows[0];
    res.status(201).json({ board: fresh, sync: result.results[0] ?? null, skipped: result.skipped });
  }));

  r.patch('/:id', ah(async (req, res) => {
    const id = idParam(req);
    const body = z.object({ enabled: z.boolean().optional(), name: z.string().min(1).max(200).optional() }).parse(req.body);
    const { rows } = await db.query(
      'UPDATE boards SET enabled = COALESCE($2, enabled), name = COALESCE($3, name) WHERE id = $1 RETURNING *',
      [id, body.enabled ?? null, body.name ?? null],
    );
    if (!rows[0]) throw new HttpError(404, 'Board not found');
    res.json(rows[0]);
  }));

  // Removing a board keeps jobs you have acted on (status ≠ new, notes, a to-do task or a linked email conversation); untouched jobs from that board are deleted.
  r.delete('/:id', ah(async (req, res) => {
    const id = idParam(req);
    const board = (await db.query('SELECT * FROM boards WHERE id = $1', [id])).rows[0];
    if (!board) throw new HttpError(404, 'Board not found');
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      const del = await client.query(
        `DELETE FROM jobs j WHERE j.board_id = $1
           AND NOT EXISTS (SELECT 1 FROM applications a WHERE a.job_id = j.id AND (a.status <> 'new' OR a.notes <> ''))
           AND NOT EXISTS (SELECT 1 FROM todos t WHERE t.job_id = j.id)
           AND NOT EXISTS (SELECT 1 FROM gmail_thread_jobs g WHERE g.job_id = j.id)`,
        [id],
      );
      const kept = await client.query(
        'UPDATE jobs SET is_active = FALSE, inactive_since = COALESCE(inactive_since, now()) WHERE board_id = $1',
        [id],
      );
      await client.query('DELETE FROM boards WHERE id = $1', [id]);
      await client.query('COMMIT');
      res.json({ deletedJobs: del.rowCount, keptJobs: kept.rowCount });
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }));

  r.post('/:id/sync', ah(async (req, res) => {
    const id = idParam(req);
    const result = await syncAll(deps.sync, 'manual_board', id);
    if (result.skipped) throw new HttpError(409, 'A sync is already running — try again in a moment');
    res.json(result.results[0] ?? null);
  }));

  return r;
}
