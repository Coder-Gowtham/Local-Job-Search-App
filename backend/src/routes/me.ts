import fs from 'node:fs/promises';
import path from 'node:path';
import express, { Router } from 'express';
import { z } from 'zod';
import type { AppDeps } from '../app.js';
import { getProfile, ProfileSchema } from '../profile.js';
import { getIntervalMinutes, isSyncRunning, rescoreAll, syncAll } from '../sync.js';
import { ah, HttpError, idParam } from './util.js';

const VARIANT = z.enum(['backend', 'fullstack']);
const ALLOWED_MIME: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};

export function meRouter(deps: AppDeps) {
  const r = Router();
  const { db } = deps;
  const resumeDir = path.join(deps.dataDir, 'resumes');

  // --- profile ---------------------------------------------------------------
  r.get('/profile', ah(async (_req, res) => res.json(await getProfile(db))));

  r.put('/profile', ah(async (req, res) => {
    const profile = ProfileSchema.parse(req.body);
    if (profile.preferences.minYears > profile.preferences.maxYears) throw new HttpError(400, 'Min years must be ≤ max years');
    await db.query(
      'INSERT INTO profile (id, data, updated_at) VALUES (1, $1, now()) ON CONFLICT (id) DO UPDATE SET data = $1, updated_at = now()',
      [profile],
    );
    const rescored = await rescoreAll(db);
    res.json({ profile, rescored });
  }));

  // --- settings & sync -------------------------------------------------------
  r.get('/settings', ah(async (_req, res) => {
    res.json({ syncIntervalMinutes: await getIntervalMinutes(db, deps.defaultIntervalMinutes) });
  }));

  r.put('/settings', ah(async (req, res) => {
    const body = z.object({ syncIntervalMinutes: z.number().int().min(1).max(1440) }).parse(req.body);
    await db.query(
      `INSERT INTO settings (key, value) VALUES ('sync_interval_minutes', $1) ON CONFLICT (key) DO UPDATE SET value = $1`,
      [JSON.stringify(body.syncIntervalMinutes)],
    );
    await deps.scheduler?.schedule();
    res.json(body);
  }));

  r.get('/sync/status', ah(async (_req, res) => {
    const last = await db.query('SELECT * FROM sync_runs ORDER BY id DESC LIMIT 1');
    res.json({
      running: isSyncRunning(),
      lastRun: last.rows[0] ?? null,
      nextRunAt: deps.scheduler?.nextRunAt ?? null,
      intervalMinutes: await getIntervalMinutes(db, deps.defaultIntervalMinutes),
    });
  }));

  r.post('/sync', ah(async (_req, res) => {
    const result = await syncAll(deps.sync, 'manual');
    if (result.skipped) throw new HttpError(409, 'A sync is already running');
    await deps.scheduler?.schedule(); // restart the countdown
    res.json(result);
  }));

  // --- résumés (files stay in DATA_DIR/resumes on this machine) ---------------
  r.get('/resumes', ah(async (_req, res) => {
    const { rows } = await db.query('SELECT variant, filename, mime, size_bytes, summary, uploaded_at FROM resumes ORDER BY variant');
    res.json(rows);
  }));

  r.put(
    '/resumes/:variant/file',
    express.raw({ type: () => true, limit: '10mb' }),
    ah(async (req, res) => {
      const variant = VARIANT.parse(req.params.variant);
      const filename = path.basename(decodeURIComponent(String(req.header('x-filename') ?? ''))).slice(0, 200);
      const ext = path.extname(filename).toLowerCase();
      if (!ALLOWED_MIME[ext]) throw new HttpError(400, 'Upload a .pdf, .doc or .docx file');
      const buf = req.body as Buffer;
      if (!Buffer.isBuffer(buf) || !buf.length) throw new HttpError(400, 'Empty file');
      await fs.mkdir(resumeDir, { recursive: true });
      const stored = `${variant}${ext}`;
      for (const e of Object.keys(ALLOWED_MIME)) await fs.rm(path.join(resumeDir, `${variant}${e}`), { force: true });
      await fs.writeFile(path.join(resumeDir, stored), buf);
      await db.query(
        `UPDATE resumes SET filename=$2, stored_name=$3, mime=$4, size_bytes=$5, uploaded_at=now() WHERE variant=$1`,
        [variant, filename, stored, ALLOWED_MIME[ext], buf.length],
      );
      res.json({ ok: true });
    }),
  );

  r.patch('/resumes/:variant', ah(async (req, res) => {
    const variant = VARIANT.parse(req.params.variant);
    const body = z.object({ summary: z.string().max(20_000) }).parse(req.body);
    await db.query('UPDATE resumes SET summary = $2 WHERE variant = $1', [variant, body.summary]);
    res.json({ ok: true });
  }));

  r.get('/resumes/:variant/file', ah(async (req, res) => {
    const variant = VARIANT.parse(req.params.variant);
    const row = (await db.query('SELECT * FROM resumes WHERE variant = $1', [variant])).rows[0];
    if (!row?.stored_name) throw new HttpError(404, 'No file uploaded for this variant');
    res.setHeader('Content-Type', row.mime);
    res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(row.filename)}"`);
    res.send(await fs.readFile(path.join(resumeDir, row.stored_name)));
  }));

  r.delete('/resumes/:variant/file', ah(async (req, res) => {
    const variant = VARIANT.parse(req.params.variant);
    const row = (await db.query('SELECT * FROM resumes WHERE variant = $1', [variant])).rows[0];
    if (row?.stored_name) await fs.rm(path.join(resumeDir, row.stored_name), { force: true });
    await db.query(
      'UPDATE resumes SET filename=NULL, stored_name=NULL, mime=NULL, size_bytes=NULL, uploaded_at=NULL WHERE variant=$1',
      [variant],
    );
    res.json({ ok: true });
  }));

  // --- screening answers -----------------------------------------------------
  const AnswerSchema = z.object({
    question: z.string().min(1).max(500),
    answer: z.string().max(10_000).default(''),
    tags: z.array(z.string().min(1).max(50)).max(20).default([]),
    always_show: z.boolean().default(false),
  });

  r.get('/answers', ah(async (_req, res) => {
    res.json((await db.query('SELECT * FROM answers ORDER BY always_show DESC, id')).rows);
  }));
  r.post('/answers', ah(async (req, res) => {
    const a = AnswerSchema.parse(req.body);
    const { rows } = await db.query(
      'INSERT INTO answers (question, answer, tags, always_show) VALUES ($1,$2,$3,$4) RETURNING *',
      [a.question, a.answer, a.tags.map((t) => t.toLowerCase()), a.always_show],
    );
    res.status(201).json(rows[0]);
  }));
  r.put('/answers/:id', ah(async (req, res) => {
    const a = AnswerSchema.parse(req.body);
    const { rows } = await db.query(
      'UPDATE answers SET question=$2, answer=$3, tags=$4, always_show=$5, updated_at=now() WHERE id=$1 RETURNING *',
      [idParam(req), a.question, a.answer, a.tags.map((t) => t.toLowerCase()), a.always_show],
    );
    if (!rows[0]) throw new HttpError(404, 'Answer not found');
    res.json(rows[0]);
  }));
  r.delete('/answers/:id', ah(async (req, res) => {
    await db.query('DELETE FROM answers WHERE id = $1', [idParam(req)]);
    res.json({ ok: true });
  }));

  return r;
}
