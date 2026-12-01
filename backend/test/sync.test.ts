/**
 * Integration tests against a real Postgres (the temporary one from docker-compose.test.yml,
 * never the real database's server).
 * Uses a separate database `jobsearch_test` and fixture feeds — no live network, no real applications.
 */
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { createPool, migrate, type Db } from '../src/db.js';
import { ensureSeeded } from '../src/profile.js';
import type { Fetcher } from '../src/providers/index.js';
import { syncAll, type SyncDeps } from '../src/sync.js';

const ADMIN_URL = process.env.TEST_ADMIN_DATABASE_URL ?? 'postgres://test:test-only@127.0.0.1:5434/jobsearch_dev';
const TEST_URL = process.env.TEST_DATABASE_URL ?? 'postgres://test:test-only@127.0.0.1:5434/jobsearch_test';
const fixture = (n: string) => JSON.parse(readFileSync(new URL(`./fixtures/${n}`, import.meta.url), 'utf8'));

// Mutable fake "internet"
type Route = { kind: 'json'; body: unknown } | { kind: 'status'; status: number } | { kind: 'hang' };
let routes: Record<string, Route> = {};
const fakeFetch: Fetcher = (url, init) => {
  const key = Object.keys(routes).find((k) => url.includes(k));
  const route = key ? routes[key] : { kind: 'status' as const, status: 404 };
  if (route.kind === 'hang') {
    return new Promise((_res, rej) => init?.signal?.addEventListener('abort', () => rej(init.signal!.reason)));
  }
  if (route.kind === 'status') return Promise.resolve(new Response('{}', { status: route.status }));
  // Lever feeds are arrays and are paged with skip/limit, like the real API.
  const params = new URL(url).searchParams;
  const skip = Number(params.get('skip') ?? 0);
  const body = Array.isArray(route.body) ? route.body.slice(skip, skip + Number(params.get('limit') ?? 100)) : route.body;
  return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
};

let db: Db;
let deps: SyncDeps;
let baseUrl: string;
let cookie = '';
let server: ReturnType<ReturnType<typeof createApp>['listen']>;

async function api(method: string, p: string, body?: unknown) {
  const res = await fetch(baseUrl + p, {
    method,
    headers: { 'Content-Type': 'application/json', Origin: new URL(baseUrl).origin, 'X-App-Request': '1', Cookie: cookie },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}
const count = async (sql: string, args: unknown[] = []) => (await db.query(sql, args)).rows[0].n as number;

beforeAll(async () => {
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query('DROP DATABASE IF EXISTS jobsearch_test WITH (FORCE)');
  await admin.query('CREATE DATABASE jobsearch_test');
  await admin.end();
  db = createPool(TEST_URL);
  await migrate(db, fileURLToPath(new URL('../migrations', import.meta.url)));
  await ensureSeeded(db, path.join(os.tmpdir(), 'no-seed-here'));
  deps = { db, timeoutMs: 200, fetcher: fakeFetch };
  const app = createApp({ db, sync: deps, dataDir: os.tmpdir(), defaultIntervalMinutes: 10 });
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  const setup = await fetch(`${baseUrl}/auth/setup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: new URL(baseUrl).origin, 'X-App-Request': '1' },
    body: JSON.stringify({ password: 'fixture-only-password' }),
  });
  cookie = setup.headers.getSetCookie()[0].split(';')[0];
});

afterAll(async () => {
  server?.close();
  await db?.end();
});

beforeEach(() => {
  routes = {
    'boards-api.greenhouse.io/v1/boards/acmepay/jobs': { kind: 'json', body: fixture('greenhouse-acme.json') },
    'api.lever.co/v0/postings/globex': { kind: 'json', body: fixture('lever-globex.json') },
  };
});

describe('board → sync → rank → shortlist → approve → confirm applied', () => {
  it('adds boards via careers URLs and syncs them immediately', async () => {
    const gh = await api('POST', '/boards', { input: 'https://boards.greenhouse.io/acmepay', name: 'AcmePay' });
    expect(gh.status).toBe(201);
    expect(gh.body.sync).toMatchObject({ ok: true, fetched: 4, newJobs: 4 });
    expect(gh.body.board.last_success_at).toBeTruthy();
    const lv = await api('POST', '/boards', { input: 'https://jobs.lever.co/globex', name: 'Globex' });
    expect(lv.body.sync).toMatchObject({ ok: true, fetched: 3 });
    expect((await api('POST', '/boards', { input: 'greenhouse:acmepay' })).status).toBe(409);
    expect((await api('POST', '/boards', { input: 'https://example.com/careers' })).status).toBe(400);
  });

  it('records a 404 board as an error without crashing', async () => {
    const r = await api('POST', '/boards', { input: 'lever:doesnotexist' });
    expect(r.status).toBe(201);
    expect(r.body.sync.ok).toBe(false);
    expect(r.body.board.last_error).toMatch(/404/);
  });

  it('returns jobs ranked by score with reasons', async () => {
    const { body: jobs } = await api('GET', '/jobs');
    expect(jobs.length).toBe(7);
    expect(jobs[0].title).toBe('Backend Engineer II (Node.js)');
    for (let i = 1; i < jobs.length; i++) expect(jobs[i - 1].match_score).toBeGreaterThanOrEqual(jobs[i].match_score);
    expect(jobs[0].match_reasons.length).toBeGreaterThan(2);
    const filtered = await api('GET', '/jobs?minScore=60&location=class:preferred_city,remote_india');
    expect(filtered.body.every((j: { match_score: number }) => j.match_score >= 60)).toBe(true);
  });

  it('enforces approval and confirmation before Applied', async () => {
    const id = await count(`SELECT id AS n FROM jobs WHERE external_id = '1001'`);
    expect((await api('PATCH', `/jobs/${id}/application`, { status: 'shortlisted', notes: 'Strong match' })).status).toBe(200);
    expect((await api('PATCH', `/jobs/${id}/application`, { status: 'applied' })).status).toBe(400);
    expect((await api('POST', `/jobs/${id}/submission/confirm`, { confirmed: true })).status).toBe(400);
    expect((await api('POST', `/jobs/${id}/submission/approve`, { resumeVariant: 'backend' })).status).toBe(400);
    const ap = await api('POST', `/jobs/${id}/submission/approve`, { reviewed: true, resumeVariant: 'backend' });
    expect(ap.status).toBe(200);
    expect(ap.body.result).toMatchObject({ mode: 'manual', openUrl: 'https://boards.greenhouse.io/acmepay/jobs/1001' });
    expect((await api('GET', `/jobs/${id}`)).body.job.status).toBe('ready');
    const cf = await api('POST', `/jobs/${id}/submission/confirm`, { confirmed: true, note: 'Submitted via official form', appliedAt: '2026-11-29T10:00:00Z' });
    expect(cf.status).toBe(200);
    const detail = (await api('GET', `/jobs/${id}`)).body;
    expect(detail.job.status).toBe('applied');
    expect(new Date(detail.job.applied_at).toISOString()).toBe('2026-11-29T10:00:00.000Z');
    expect(detail.job.notes).toBe('Strong match');
    expect(detail.events.map((e: { to_status: string }) => e.to_status)).toEqual(['applied', 'ready', 'shortlisted']);
    // relevant answers always include the "always show" questions, left blank
    expect(detail.answers.find((a: { question: string }) => a.question === 'Expected CTC')?.answer).toBe('');
  });
});

describe('sync invariants', () => {
  it('repeated syncs create no duplicates and preserve first_seen and status', async () => {
    const before = await db.query(`SELECT id, first_seen_at FROM jobs WHERE external_id = '1001'`);
    await syncAll(deps, 'test');
    await syncAll(deps, 'test');
    expect(await count('SELECT count(*)::int AS n FROM jobs')).toBe(7);
    expect(await count('SELECT count(*)::int AS n FROM (SELECT 1 FROM jobs GROUP BY provider, board_token, external_id HAVING count(*) > 1) d')).toBe(0);
    const after = await db.query(`SELECT j.id, j.first_seen_at, j.last_seen_at, a.status, a.applied_at FROM jobs j JOIN applications a ON a.job_id = j.id WHERE external_id = '1001'`);
    expect(after.rows[0].id).toBe(before.rows[0].id);
    expect(after.rows[0].first_seen_at.getTime()).toBe(before.rows[0].first_seen_at.getTime());
    expect(after.rows[0].last_seen_at.getTime()).toBeGreaterThan(before.rows[0].first_seen_at.getTime());
    expect(after.rows[0].status).toBe('applied');
    expect(after.rows[0].applied_at).toBeTruthy();
  });

  it('updates changed job details without touching application status', async () => {
    const body = fixture('greenhouse-acme.json');
    body.jobs[0].title = 'Backend Engineer II (Node.js) — Payments';
    routes['boards-api.greenhouse.io/v1/boards/acmepay/jobs'] = { kind: 'json', body };
    await syncAll(deps, 'test');
    const r = await db.query(`SELECT j.title, a.status FROM jobs j JOIN applications a ON a.job_id=j.id WHERE external_id='1001'`);
    expect(r.rows[0]).toEqual({ title: 'Backend Engineer II (Node.js) — Payments', status: 'applied' });
  });

  it('a failed fetch keeps existing jobs and other boards still sync', async () => {
    routes['boards-api.greenhouse.io/v1/boards/acmepay/jobs'] = { kind: 'status', status: 500 };
    const lvBefore = (await db.query(`SELECT last_success_at FROM boards WHERE board_token='globex'`)).rows[0].last_success_at;
    const res = await syncAll(deps, 'test');
    const gh = res.results.find((r) => r.name === 'AcmePay')!;
    expect(gh.ok).toBe(false);
    expect(gh.error).toMatch(/HTTP 500/);
    expect(await count(`SELECT count(*)::int AS n FROM jobs WHERE board_token='acmepay' AND is_active`)).toBe(4);
    const boards = await db.query(`SELECT board_token, last_error, last_success_at FROM boards ORDER BY id`);
    expect(boards.rows[0].last_error).toMatch(/500/);
    expect(boards.rows[1].last_success_at.getTime()).toBeGreaterThan(lvBefore.getTime());
    expect(boards.rows[1].last_error).toBeNull();
  });

  it('times out hung requests and preserves data', async () => {
    routes['api.lever.co/v0/postings/globex'] = { kind: 'hang' };
    const res = await syncAll(deps, 'test');
    expect(res.results.find((r) => r.name === 'Globex')!.error).toMatch(/timed out/);
    expect(await count(`SELECT count(*)::int AS n FROM jobs WHERE board_token='globex' AND is_active`)).toBe(3);
  });

  it('marks missing jobs inactive only for a complete feed, and reactivates them', async () => {
    const id = await count(`SELECT id AS n FROM jobs WHERE external_id='1002'`);
    await api('PATCH', `/jobs/${id}/application`, { status: 'shortlisted' });

    const incomplete = fixture('greenhouse-acme.json');
    incomplete.jobs = incomplete.jobs.filter((j: { id: number }) => j.id !== 1002);
    incomplete.meta.total = 4; // says 4, lists 3 -> incomplete
    routes['boards-api.greenhouse.io/v1/boards/acmepay/jobs'] = { kind: 'json', body: incomplete };
    await syncAll(deps, 'test');
    expect((await db.query('SELECT is_active FROM jobs WHERE id=$1', [id])).rows[0].is_active).toBe(true);

    incomplete.meta.total = 3; // complete feed without 1002
    await syncAll(deps, 'test');
    const gone = (await db.query(`SELECT j.is_active, j.inactive_since, a.status FROM jobs j JOIN applications a ON a.job_id=j.id WHERE j.id=$1`, [id])).rows[0];
    expect(gone.is_active).toBe(false);
    expect(gone.inactive_since).toBeTruthy();
    expect(gone.status).toBe('shortlisted');

    routes['boards-api.greenhouse.io/v1/boards/acmepay/jobs'] = { kind: 'json', body: fixture('greenhouse-acme.json') };
    await syncAll(deps, 'test');
    const back = (await db.query(`SELECT j.is_active, a.status FROM jobs j JOIN applications a ON a.job_id=j.id WHERE j.id=$1`, [id])).rows[0];
    expect(back).toEqual({ is_active: true, status: 'shortlisted' });
  });

  it('never runs overlapping syncs', async () => {
    routes['api.lever.co/v0/postings/globex'] = { kind: 'hang' };
    const first = syncAll(deps, 'a');
    const second = await syncAll(deps, 'b');
    expect(second.skipped).toBe('already_running');
    expect((await api('POST', '/sync')).status).toBe(409);
    await first;
  });

  it('new jobs after the initial import are marked fresh; initial ones are not', async () => {
    const body = fixture('greenhouse-acme.json');
    body.jobs.push({ ...body.jobs[0], id: 1999, title: 'Node.js Engineer', absolute_url: 'https://boards.greenhouse.io/acmepay/jobs/1999' });
    body.meta.total = 5;
    routes['boards-api.greenhouse.io/v1/boards/acmepay/jobs'] = { kind: 'json', body };
    await syncAll(deps, 'test');
    const fresh = (await api('GET', '/jobs?view=fresh')).body;
    expect(fresh.map((j: { title: string }) => j.title)).toEqual(['Node.js Engineer']);
  });

  it('manual jobs can be added and are never deactivated by sync', async () => {
    const r = await api('POST', '/jobs/manual', {
      url: 'https://careers.example.com/jobs/42',
      company: 'Example',
      title: 'Backend Developer (Node.js)',
      location: 'Bengaluru',
      description: '3-5 years Node.js, MySQL',
    });
    expect(r.status).toBe(201);
    expect((await api('POST', '/jobs/manual', { url: 'https://careers.example.com/jobs/42', company: 'x', title: 'y' })).status).toBe(409);
    await syncAll(deps, 'test');
    expect((await db.query('SELECT is_active, match_score FROM jobs WHERE id=$1', [r.body.id])).rows[0].is_active).toBe(true);
  });

  it.each([
    ['Lever', 'globex', 'api.lever.co/v0/postings/globex', []],
    ['Greenhouse', 'acmepay', 'boards-api.greenhouse.io/v1/boards/acmepay/jobs', { jobs: [], meta: { total: 0 } }],
  ])('%s: an empty feed closes jobs only when seen twice in a row', async (_name, token, route, empty) => {
    const open = () => count('SELECT count(*)::int AS n FROM jobs WHERE board_token = $1 AND is_active', [token]);
    const board = async () => (await db.query('SELECT * FROM boards WHERE board_token = $1', [token])).rows[0];
    const normal = routes[route];
    await syncAll(deps, 'test');
    const before = await open();
    expect(before).toBeGreaterThan(0);

    routes[route] = { kind: 'json', body: empty };
    await syncAll(deps, 'test');
    expect(await open()).toBe(before);
    expect((await board()).last_error).toMatch(/unexpectedly empty/);

    // A failed check in between means the two empty results are not in a row.
    routes[route] = { kind: 'status', status: 500 };
    await syncAll(deps, 'test');
    routes[route] = { kind: 'json', body: empty };
    await syncAll(deps, 'test');
    expect(await open()).toBe(before);

    await syncAll(deps, 'test');
    expect(await open()).toBe(0);

    routes[route] = normal;
    await syncAll(deps, 'test');
    expect(await open()).toBe(before);
    expect((await board()).empty_feed_streak).toBe(0);
  });

  it('keeps the latest error after recovery and records when it was resolved', async () => {
    const board = async () => (await db.query(`SELECT * FROM boards WHERE board_token = 'globex'`)).rows[0];
    const route = 'api.lever.co/v0/postings/globex';
    const normal = routes[route];

    routes[route] = { kind: 'status', status: 503 };
    await syncAll(deps, 'test');
    expect(await board()).toMatchObject({ last_error: expect.stringMatching(/503/), last_error_resolved_at: null });

    routes[route] = normal;
    await syncAll(deps, 'test');
    const recovered = await board();
    expect(recovered.last_error).toMatch(/503/);
    expect(recovered.last_error_resolved_at).toBeTruthy();

    await syncAll(deps, 'test'); // later successes keep the original resolved time
    expect((await board()).last_error_resolved_at).toEqual(recovered.last_error_resolved_at);

    routes[route] = { kind: 'status', status: 500 };
    await syncAll(deps, 'test');
    expect(await board()).toMatchObject({ last_error: expect.stringMatching(/500/), last_error_resolved_at: null });
  });

  it('saves status, history and submissions together or not at all', async () => {
    const id = await count(`SELECT id AS n FROM jobs WHERE external_id = 'a1b2c3d4-0001'`);
    const state = async () => ({
      app: (await db.query('SELECT status, notes, resume_variant, applied_at FROM applications WHERE job_id = $1', [id])).rows,
      subs: (await db.query('SELECT state FROM submissions WHERE job_id = $1 ORDER BY id', [id])).rows,
      events: await count('SELECT count(*)::int AS n FROM application_events WHERE job_id = $1', [id]),
    });
    // Make every history insert fail, which happens after other writes in each request.
    const breakHistory = () =>
      db.query(`CREATE FUNCTION fail_event() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'forced failure'; END $$;
                CREATE TRIGGER fail_event BEFORE INSERT ON application_events FOR EACH ROW EXECUTE FUNCTION fail_event();`);
    const fixHistory = () => db.query('DROP TRIGGER IF EXISTS fail_event ON application_events; DROP FUNCTION IF EXISTS fail_event();');
    const expectRollback = async (method: string, path: string, body: unknown) => {
      const before = await state();
      await breakHistory();
      try {
        expect((await api(method, path, body)).status).toBe(500);
      } finally {
        await fixHistory();
      }
      expect(await state()).toEqual(before);
    };

    const approval = { reviewed: true, resumeVariant: 'backend' };
    await expectRollback('PATCH', `/jobs/${id}/application`, { status: 'shortlisted', notes: 'should not be saved' });
    await expectRollback('POST', `/jobs/${id}/submission/approve`, approval);
    expect((await api('POST', `/jobs/${id}/submission/approve`, approval)).status).toBe(200);
    await expectRollback('POST', `/jobs/${id}/submission/confirm`, { confirmed: true });

    // Two confirmations at once: exactly one succeeds and is recorded.
    const confirm = () => api('POST', `/jobs/${id}/submission/confirm`, { confirmed: true });
    const both = await Promise.all([confirm(), confirm()]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 400]);
    expect(await count(`SELECT count(*)::int AS n FROM application_events WHERE job_id = $1 AND to_status = 'applied'`, [id])).toBe(1);
  });

  it('returns 404 when changing a job that does not exist', async () => {
    expect((await api('PATCH', '/jobs/999999/application', { notes: 'x' })).status).toBe(404);
    expect((await api('POST', '/jobs/999999/submission/approve', { reviewed: true })).status).toBe(404);
  });

  it('disabling a board skips it; removing keeps jobs I acted on or have tasks for', async () => {
    const taskJob = await count(`SELECT id AS n FROM jobs WHERE external_id = '1003'`);
    const task = (await api('POST', '/todos', { title: 'Ask about this role', jobId: taskJob })).body;

    const lv = (await db.query(`SELECT id FROM boards WHERE board_token='globex'`)).rows[0].id;
    await api('PATCH', `/boards/${lv}`, { enabled: false });
    const res = await syncAll(deps, 'test');
    expect(res.results.find((r) => r.boardId === lv)).toBeUndefined();

    const gh = (await db.query(`SELECT id FROM boards WHERE board_token='acmepay'`)).rows[0].id;
    const del = await api('DELETE', `/boards/${gh}`);
    expect(del.status).toBe(200);
    // 1001 (applied), 1002 (shortlisted) and 1003 (has a task) are kept, the 2 untouched ones are removed
    expect(del.body).toEqual({ deletedJobs: 2, keptJobs: 3 });
    expect((await api('GET', `/todos?jobId=${taskJob}`)).body.map((t: { id: number }) => t.id)).toEqual([task.id]);
    expect(await count(`SELECT count(*)::int AS n FROM jobs j JOIN applications a ON a.job_id=j.id WHERE j.board_token='acmepay' AND a.status='applied'`)).toBe(1);
  });
});

describe('to-do list', () => {
  type Todo = { id: number; title: string };
  const addJob = async (n: number) =>
    (await api('POST', '/jobs/manual', { url: `https://example.com/todo/${n}`, company: 'TaskCo', title: 'Node.js Developer' })).body.id;
  beforeEach(async () => void (await db.query('DELETE FROM todos')));

  it('creates a task with the exact due date and linked job', async () => {
    const jobId = await addJob(1);
    const r = await api('POST', '/todos', { title: '  Send availability  ', notes: 'Mornings', dueDate: '2026-12-04', jobId });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({
      title: 'Send availability', notes: 'Mornings', due_date: '2026-12-04', done_at: null,
      job_id: jobId, job_company: 'TaskCo', job_title: 'Node.js Developer',
    });
    const other = (await api('POST', '/todos', { title: 'No job or date' })).body;
    expect(other).toMatchObject({ notes: '', due_date: null, job_id: null, job_title: null });
    expect((await api('GET', `/todos?jobId=${jobId}`)).body.map((t: Todo) => t.id)).toEqual([r.body.id]);
    expect((await api('GET', '/todos')).body).toHaveLength(2);
  });

  it('lists open tasks by due date with undated last, then done tasks with the latest first', async () => {
    const ids: Record<string, number> = {};
    for (const [title, dueDate] of [['undated', null], ['later', '2026-12-20'], ['sooner', '2026-12-02'], ['done 1', '2026-01-01'], ['done 2', null]])
      ids[title!] = (await api('POST', '/todos', { title, dueDate })).body.id;
    await api('PATCH', `/todos/${ids['done 1']}`, { done: true });
    await api('PATCH', `/todos/${ids['done 2']}`, { done: true });
    const titles = (await api('GET', '/todos')).body.map((t: Todo) => t.title);
    expect(titles).toEqual(['sooner', 'later', 'undated', 'done 2', 'done 1']);
  });

  it('changes only the fields sent; null clears the date and job', async () => {
    const jobId = await addJob(2);
    const { id } = (await api('POST', '/todos', { title: 'Task', notes: 'Keep me', dueDate: '2026-12-04', jobId })).body;
    expect((await api('PATCH', `/todos/${id}`, { title: 'Renamed' })).body).toMatchObject({
      title: 'Renamed', notes: 'Keep me', due_date: '2026-12-04', job_id: jobId,
    });
    expect((await api('PATCH', `/todos/${id}`, { dueDate: null, jobId: null, notes: '' })).body).toMatchObject({
      title: 'Renamed', notes: '', due_date: null, job_id: null,
    });
  });

  it('completing twice keeps the first completion time, and tasks can be reopened', async () => {
    const { id } = (await api('POST', '/todos', { title: 'Task' })).body;
    const first = (await api('PATCH', `/todos/${id}`, { done: true })).body.done_at;
    expect(first).toBeTruthy();
    expect((await api('PATCH', `/todos/${id}`, { done: true })).body.done_at).toBe(first);
    expect((await api('PATCH', `/todos/${id}`, { done: false })).body.done_at).toBeNull();
  });

  it('rejects invalid input and unknown tasks without changing anything', async () => {
    const { id } = (await api('POST', '/todos', { title: 'Task', dueDate: '2026-12-04' })).body;
    for (const bad of [{ title: '   ' }, { title: 'x', dueDate: '2026-02-30' }, { title: 'x', dueDate: '04/12/2026' }, { title: 'x', jobId: 999999 }]) {
      expect((await api('POST', '/todos', bad)).status).toBe(400);
      expect((await api('PATCH', `/todos/${id}`, bad)).status).toBe(400);
    }
    expect((await api('PATCH', `/todos/${id}`, {})).status).toBe(400);
    const all = (await api('GET', '/todos')).body;
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ title: 'Task', due_date: '2026-12-04', job_id: null });

    expect((await api('PATCH', '/todos/999999', { done: true })).status).toBe(404);
    expect((await api('DELETE', '/todos/999999')).status).toBe(404);
    expect((await api('DELETE', `/todos/${id}`)).status).toBe(200);
    expect((await api('GET', '/todos')).body).toEqual([]);
  });

  it('keeps the task and clears its link if the job is deleted', async () => {
    const jobId = await addJob(3);
    const { id } = (await api('POST', '/todos', { title: 'Survives', jobId })).body;
    await db.query('DELETE FROM jobs WHERE id = $1', [jobId]);
    expect((await api('GET', '/todos')).body).toMatchObject([{ id, title: 'Survives', job_id: null, job_title: null }]);
  });
});

describe('Ashby boards', () => {
  const route = 'api.ashbyhq.com/posting-api/job-board/initech';
  const open = () => count(`SELECT count(*)::int AS n FROM jobs WHERE provider = 'ashby' AND is_active`);
  beforeEach(() => {
    routes[route] = { kind: 'json', body: fixture('ashby-initech.json') };
  });

  it('adds a board once, whatever its letter case, and ignores the region', async () => {
    const r = await api('POST', '/boards', { input: 'https://jobs.ashbyhq.com/Initech', name: 'Initech', region: 'eu' });
    expect(r).toMatchObject({
      status: 201,
      body: { board: { provider: 'ashby', board_token: 'initech', region: 'global' }, sync: { ok: true, fetched: 3, newJobs: 3 } },
    });
    expect((await api('POST', '/boards', { input: 'INITECH', provider: 'ashby' })).status).toBe(409);
    expect((await api('POST', '/boards', { input: 'initech', provider: 'other' })).status).toBe(400);
    expect(await count(`SELECT count(*)::int AS n FROM jobs WHERE title = 'Confidential role'`)).toBe(0);
  });

  it('syncing again adds no duplicates and keeps the first-seen time and status', async () => {
    const jobs = async () =>
      (await db.query(`SELECT j.id, j.external_id, j.first_seen_at, a.status FROM jobs j LEFT JOIN applications a ON a.job_id = j.id
                       WHERE provider = 'ashby' ORDER BY external_id`)).rows;
    await api('PATCH', `/jobs/${(await jobs())[0].id}/application`, { status: 'shortlisted' });
    const before = await jobs();
    expect(before[0].status).toBe('shortlisted');
    expect((await syncAll(deps, 'test')).results.find((r) => r.name === 'Initech')).toMatchObject({ ok: true, newJobs: 0 });
    expect(await jobs()).toEqual(before);
  });

  it('closes a job only if the feed is valid, including when it becomes unlisted, and reopens it later', async () => {
    const body = fixture('ashby-initech.json');
    body.jobs.shift();
    delete body.jobs[0].id; // not valid, so nothing should close
    routes[route] = { kind: 'json', body };
    await syncAll(deps, 'test');
    expect(await open()).toBe(3);
    expect((await db.query(`SELECT last_error FROM boards WHERE provider = 'ashby'`)).rows[0].last_error).toContain('malformed');

    const unlisted = fixture('ashby-initech.json');
    unlisted.jobs[0].isListed = false;
    routes[route] = { kind: 'json', body: unlisted };
    await syncAll(deps, 'test');
    expect(await open()).toBe(2);

    routes[route] = { kind: 'json', body: fixture('ashby-initech.json') };
    await syncAll(deps, 'test');
    expect(await open()).toBe(3);
  });

  it('keeps its jobs if the feed fails, or is empty only once', async () => {
    for (const r of [{ kind: 'status', status: 500 }, { kind: 'hang' }, { kind: 'json', body: { jobs: [] } }] as Route[]) {
      routes[route] = r;
      await syncAll(deps, 'test');
      expect(await open()).toBe(3);
    }
    await syncAll(deps, 'test'); // empty a second time in a row
    expect(await open()).toBe(0);
  });

  it('updating the database keeps existing boards and jobs, and still rejects unknown sources', async () => {
    const all = fileURLToPath(new URL('../migrations', import.meta.url));
    const dir = mkdtempSync(path.join(os.tmpdir(), 'jobsearch-ashby-'));
    const name = 'jobsearch_ashby_upgrade_test';
    const old = createPool(TEST_URL.replace(/[^/]+$/, name));
    const admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    const addJob = (provider: string) =>
      old.query(`INSERT INTO jobs (provider, board_token, external_id, company, title, apply_url, posting_url) VALUES ($1, 'b', '1', 'c', 't', 'u', 'u')`, [provider]);
    const addBoard = (provider: string) => old.query(`INSERT INTO boards (provider, board_token, name) VALUES ($1, 'b', 'n')`, [provider]);
    try {
      await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.query(`CREATE DATABASE ${name}`);
      for (const f of readdirSync(all).filter((x) => x < '008')) copyFileSync(path.join(all, f), path.join(dir, f));
      await migrate(old, dir);
      for (const p of ['greenhouse', 'lever']) await addBoard(p);
      for (const p of ['greenhouse', 'lever', 'manual']) await addJob(p);
      await expect(addBoard('ashby')).rejects.toThrow('boards_provider_check');
      const rows = async () => [(await old.query('SELECT * FROM boards ORDER BY id')).rows, (await old.query('SELECT * FROM jobs ORDER BY id')).rows];
      const before = await rows();

      expect(await migrate(old, all)).toContain('008_ashby.sql');
      expect(await rows()).toEqual(before);
      await addBoard('ashby');
      await addJob('ashby');
      await expect(addBoard('other')).rejects.toThrow('boards_provider_check');
      await expect(addJob('other')).rejects.toThrow('jobs_provider_check');
    } finally {
      await old.end();
      await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.end();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
