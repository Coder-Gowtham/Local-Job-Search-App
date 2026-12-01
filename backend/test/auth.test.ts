/**
 * Login and request-check tests. They use their own database, `jobsearch_auth_test`, on the temporary
 * Postgres from docker-compose.test.yml, never on the real database's server.
 * Requests use node:http, which (unlike fetch) can send any Host header. All passwords here are made up for tests.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { hashPassword, LoginLimiter, verifyPassword } from '../src/auth.js';
import { createPool, migrate, type Db } from '../src/db.js';
import { normalizeGreenhouse } from '../src/providers/greenhouse.js';
import { normalizeLever } from '../src/providers/lever.js';

const ADMIN_URL = process.env.TEST_ADMIN_DATABASE_URL ?? 'postgres://test:test-only@127.0.0.1:5434/jobsearch_dev';
const TEST_URL = process.env.TEST_AUTH_DATABASE_URL ?? 'postgres://test:test-only@127.0.0.1:5434/jobsearch_auth_test';
const PASSWORD = 'fixture-only-password';
const NEW_PASSWORD = 'another-fixture-password';

// A minimal built page, so `/` is served the same way as in the real app.
const publicDir = mkdtempSync(path.join(os.tmpdir(), 'jobsearch-public-'));
writeFileSync(path.join(publicDir, 'index.html'), '<!doctype html><title>App</title>');

let db: Db;
let server: http.Server;
let port: number;
let host: string;

type Headers = Record<string, string | undefined>;
interface Reply { status: number; headers: http.IncomingHttpHeaders; body: any; cookie: string }

/** Sends what the real page would send; `headers` overrides it, and undefined removes a header. */
function send(method: string, path: string, opts: { body?: unknown; raw?: string; cookie?: string; headers?: Headers } = {}) {
  const changes = method !== 'GET' && method !== 'HEAD';
  const all: Headers = {
    Host: host,
    'Content-Type': 'application/json',
    ...(changes ? { Origin: `http://${host}`, 'X-App-Request': '1' } : {}),
    Cookie: opts.cookie,
    ...opts.headers,
  };
  const headers = Object.fromEntries(Object.entries(all).filter((h): h is [string, string] => h[1] !== undefined));
  return new Promise<Reply>((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      let text = '';
      res.on('data', (d) => (text += d));
      res.on('end', () => {
        let body: unknown = text;
        try { body = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode!, headers: res.headers, body, cookie: res.headers['set-cookie']?.[0] ?? '' });
      });
    });
    req.on('error', reject);
    req.end(opts.raw ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body)));
  });
}
const cookieOf = (r: Reply) => r.cookie.split(';')[0];
const setup = async () => cookieOf(await send('POST', '/api/auth/setup', { body: { password: PASSWORD } }));
const login = (password: string) => send('POST', '/api/auth/login', { body: { password } });

async function startServer() {
  server?.close();
  const app = createApp({ db, sync: { db, timeoutMs: 100 }, dataDir: os.tmpdir(), defaultIntervalMinutes: 10, publicDir });
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  port = (server.address() as AddressInfo).port;
  host = `localhost:${port}`;
}

beforeAll(async () => {
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query('DROP DATABASE IF EXISTS jobsearch_auth_test WITH (FORCE)');
  await admin.query('CREATE DATABASE jobsearch_auth_test');
  await admin.end();
  db = createPool(TEST_URL);
  await migrate(db, fileURLToPath(new URL('../migrations', import.meta.url)));
});
beforeEach(async () => {
  await db.query('DELETE FROM auth');
  await startServer(); // new server, so a new login limiter
});
afterAll(async () => {
  server?.close();
  await db?.end();
  rmSync(publicDir, { recursive: true, force: true });
});

describe('request checks', () => {
  it('accepts only names for this computer as the Host', async () => {
    for (const ok of [host, `127.0.0.1:${port}`, `[::1]:${port}`, 'LOCALHOST'])
      expect((await send('GET', '/api/health', { headers: { Host: ok } })).status).toBe(200);
    for (const bad of ['evil.example', `evil.example:${port}`, 'localhost.evil.example', 'evil-localhost', '127.0.0.1.nip.io', `localhost@evil.example`, '0.0.0.0', 'localhost:']) {
      expect((await send('GET', '/api/health', { headers: { Host: bad } })).status, bad).toBe(403);
      expect((await send('GET', '/', { headers: { Host: bad } })).status, bad).toBe(403);
    }
  });

  it('allows changes only from the exact same origin and with the app header, even when logged in', async () => {
    const cookie = await setup();
    const add = (headers: Headers) => send('POST', '/api/todos', { cookie, body: { title: 'x' }, headers });
    expect((await add({})).status).toBe(201);
    for (const headers of [
      { Origin: undefined },
      { Origin: 'null' },
      { Origin: 'https://evil.example' },
      { Origin: 'http://localhost:3000' }, // another app on this laptop
      { Origin: `https://${host}` },
      { Origin: `http://127.0.0.1:${port}` }, // a different name for this computer is a different origin
      { 'X-App-Request': undefined },
      { 'Sec-Fetch-Site': 'same-site' },
      { 'Sec-Fetch-Site': 'cross-site' },
    ] as Headers[])
      expect((await add(headers)).status, JSON.stringify(headers)).toBe(403);
    expect((await send('GET', '/api/todos', { cookie })).body).toHaveLength(1);
  });

  it('blocks reads and preflights from other origins', async () => {
    const cookie = await setup();
    expect((await send('GET', '/api/profile', { cookie })).status).toBe(200);
    expect((await send('GET', '/api/profile', { cookie, headers: { 'Sec-Fetch-Site': 'same-site' } })).status).toBe(403);
    expect((await send('GET', '/API/profile', { cookie, headers: { Origin: 'http://localhost:3000' } })).status).toBe(403);
    const preflight = await send('OPTIONS', '/api/todos', { headers: { Origin: 'http://localhost:3000' } });
    expect(preflight.status).toBe(403);
    expect(preflight.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('other websites cannot create the first password', async () => {
    const r = await send('POST', '/api/auth/setup', { body: { password: PASSWORD }, headers: { Origin: 'https://evil.example' } });
    expect(r.status).toBe(403);
    expect((await send('GET', '/api/auth/status')).body).toEqual({ passwordSet: false, loggedIn: false });
  });

  it('sends protective headers', async () => {
    const page = await send('GET', '/');
    expect(page.status).toBe(200);
    expect(page.headers['content-security-policy']).toContain("default-src 'self'");
    expect(page.headers).toMatchObject({ 'x-frame-options': 'DENY', 'x-content-type-options': 'nosniff' });
    expect((await send('GET', '/api/auth/status')).headers['cache-control']).toBe('no-store');
  });
});

describe('login', () => {
  const PRIVATE: [string, string][] = [
    ['GET', '/api/profile'], ['GET', '/api/jobs'], ['GET', '/api/jobs/1'], ['GET', '/api/boards'], ['GET', '/api/todos'],
    ['GET', '/api/answers'], ['GET', '/api/resumes'], ['GET', '/api/resumes/backend/file'], ['GET', '/api/settings'],
    ['GET', '/api/sync/status'], ['POST', '/api/sync'], ['PUT', '/api/resumes/backend/file'], ['DELETE', '/api/boards/1'],
    ['POST', '/api/auth/password'], ['GET', '/API/Profile'], ['GET', '/api//profile'], ['GET', '/api/profile/'],
  ];
  it.each(PRIVATE)('needs a login for %s %s, before and after a password is set', async (method, path) => {
    const status = async (cookie?: string) => (await send(method, path, { cookie })).status;
    expect(await status()).toBe(401);
    await setup();
    expect(await status()).toBe(401);
    expect(await status(`jobsearch_session=${'A'.repeat(43)}`)).toBe(401);
  });

  it('creates a password once, with a protected cookie, storing only hashes', async () => {
    expect((await send('POST', '/api/auth/setup', { body: { password: 'too-short' } })).status).toBe(400);
    const r = await send('POST', '/api/auth/setup', { body: { password: PASSWORD } });
    expect(r.status).toBe(200);
    expect(r.cookie).toMatch(/HttpOnly/);
    expect(r.cookie).toMatch(/SameSite=Strict/);
    expect((await send('GET', '/api/auth/status', { cookie: cookieOf(r) })).body).toEqual({ passwordSet: true, loggedIn: true });
    expect((await send('POST', '/api/auth/setup', { body: { password: NEW_PASSWORD } })).status).toBe(409);

    const stored = JSON.stringify([(await db.query('SELECT * FROM auth')).rows, (await db.query('SELECT * FROM sessions')).rows]);
    expect(stored).not.toContain(PASSWORD);
    expect(stored).not.toContain(cookieOf(r).split('=')[1]);
  });

  it('only one of two setups at the same time succeeds', async () => {
    const both = await Promise.all([PASSWORD, NEW_PASSWORD].map((password) => send('POST', '/api/auth/setup', { body: { password } })));
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
  });

  it('logs in and out, and the old cookie stops working', async () => {
    await setup();
    expect((await login('wrong-password')).status).toBe(403);
    const cookie = cookieOf(await login(PASSWORD));
    expect((await send('GET', '/api/profile', { cookie })).status).toBe(200);
    expect((await send('POST', '/api/auth/logout', { cookie })).status).toBe(200);
    expect((await send('GET', '/api/profile', { cookie })).status).toBe(401);
  });

  it('keeps the session after a restart, until it expires', async () => {
    const cookie = await setup();
    await startServer();
    expect((await send('GET', '/api/profile', { cookie })).status).toBe(200);
    await db.query(`UPDATE sessions SET expires_at = now() - interval '1 second'`);
    expect((await send('GET', '/api/profile', { cookie })).status).toBe(401);
  });

  it('changing the password needs the current one and logs out other browsers', async () => {
    const first = await setup();
    const other = cookieOf(await login(PASSWORD));
    const change = (currentPassword: string) =>
      send('POST', '/api/auth/password', { cookie: first, body: { currentPassword, newPassword: NEW_PASSWORD } });
    expect((await change('wrong-password')).status).toBe(403);
    const changed = await change(PASSWORD);
    expect(changed.status).toBe(200);
    for (const old of [first, other]) expect((await send('GET', '/api/profile', { cookie: old })).status).toBe(401);
    expect((await send('GET', '/api/profile', { cookie: cookieOf(changed) })).status).toBe(200);
    expect((await login(PASSWORD)).status).toBe(403);
    expect((await login(NEW_PASSWORD)).status).toBe(200);
  });

  it('deleting the password (reset) ends every session', async () => {
    const cookie = await setup();
    await db.query('DELETE FROM auth');
    expect((await send('GET', '/api/profile', { cookie })).status).toBe(401);
    expect((await send('GET', '/api/auth/status')).body).toEqual({ passwordSet: false, loggedIn: false });
  });

  it('checks only 5 wrong passwords, even when 12 are sent at once, then blocks the right one too', async () => {
    await setup();
    const statuses = (await Promise.all(Array.from({ length: 12 }, () => login('wrong-password')))).map((r) => r.status);
    expect(statuses.filter((s) => s === 403)).toHaveLength(5);
    expect(statuses.filter((s) => s === 429)).toHaveLength(7);
    const right = await login(PASSWORD);
    expect(right.status).toBe(429);
    expect(Number(right.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('never logs request bodies, even for invalid JSON', async () => {
    const logged: string[] = [];
    const spies = (['log', 'error'] as const).map((m) => vi.spyOn(console, m).mockImplementation((...a) => void logged.push(a.join(' '))));
    try {
      const r = await send('POST', '/api/auth/login', { raw: 'SECRET-IN-BODY' });
      expect(r.status).toBe(400);
      expect(JSON.stringify(r.body)).not.toContain('SECRET');
      await send('POST', '/api/auth/setup', { body: { password: PASSWORD } });
      await new Promise((done) => setTimeout(done, 20));
    } finally {
      spies.forEach((s) => s.mockRestore());
    }
    const text = logged.join('\n');
    expect(text).not.toMatch(/SECRET/);
    expect(text).not.toContain(PASSWORD);
    expect(text).toMatch(/POST \/api\/auth\/setup 200/); // successful requests are logged too
  });
});

describe('password hashing and login limits', () => {
  it('uses a new salt each time and checks passwords correctly', async () => {
    const [a, b] = await Promise.all([hashPassword(PASSWORD), hashPassword(PASSWORD)]);
    expect(a).not.toBe(b);
    expect(await verifyPassword(PASSWORD, a)).toBe(true);
    expect(await verifyPassword(`${PASSWORD}!`, a)).toBe(false);
    expect(await verifyPassword(PASSWORD, 'not-a-hash')).toBe(false);
  });

  it('doubles the wait up to 15 minutes, and a correct password resets it', () => {
    let now = 0;
    const limiter = new LoginLimiter(() => now);
    for (let i = 0; i < 4; i++) limiter.fail();
    expect(limiter.secondsLeft()).toBe(0);
    const waits: number[] = [];
    for (let i = 0; i < 7; i++) {
      limiter.fail();
      waits.push(limiter.secondsLeft());
      now += limiter.secondsLeft() * 1000;
      expect(limiter.secondsLeft()).toBe(0);
    }
    expect(waits).toEqual([30, 60, 120, 240, 480, 900, 900]);
    limiter.reset();
    limiter.fail();
    expect(limiter.secondsLeft()).toBe(0);
  });
});

describe('feed links', () => {
  it.each(['javascript:alert(1)', 'data:text/html,x', 'not a link'])('rejects %s', (bad) => {
    const gh = normalizeGreenhouse({ jobs: [{ id: 1, title: 'Job', absolute_url: bad }], meta: { total: 1 } }, 'X');
    expect(gh).toMatchObject({ jobs: [], complete: false });
    expect(normalizeLever([{ id: 'a', text: 'Job', hostedUrl: bad }], 'X')).toMatchObject({ jobs: [], complete: false });
    const lever = normalizeLever([{ id: 'a', text: 'Job', hostedUrl: 'https://jobs.lever.co/x/a', applyUrl: bad }], 'X');
    expect(lever.jobs[0].applyUrl).toBe('https://jobs.lever.co/x/a/apply');
  });
});
