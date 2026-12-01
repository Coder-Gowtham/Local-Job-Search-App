import { createHash, randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from 'node:crypto';
import express, { Router, type Request, type RequestHandler, type Response } from 'express';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { withTransaction, type Db } from './db.js';
import { ah, HttpError } from './routes/util.js';

const COOKIE = 'jobsearch_session';
const SESSION_MS = 7 * 24 * 60 * 60 * 1000;

// --- passwords ---------------------------------------------------------------
// About 34 MB of memory per guess. The settings are stored with each hash, so they can be raised later.
const COST = { N: 2 ** 15, r: 8, p: 3 };
const KEY_LENGTH = 32;

function derive(password: string, salt: Buffer, cost: { N: number; r: number; p: number }): Promise<Buffer> {
  const options: ScryptOptions = { ...cost, maxmem: 64 * 1024 * 1024 };
  return new Promise((resolve, reject) =>
    // NFKC: the same characters typed on different keyboards give the same bytes
    scrypt(password.normalize('NFKC'), salt, KEY_LENGTH, options, (err, key) => (err ? reject(err) : resolve(key))),
  );
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await derive(password, salt, COST);
  return ['scrypt', COST.N, COST.r, COST.p, salt.toString('base64url'), key.toString('base64url')].join('$');
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, N, r, p, salt, hash] = stored.split('$');
  if (scheme !== 'scrypt' || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'base64url');
  const actual = await derive(password, Buffer.from(salt, 'base64url'), { N: +N, r: +r, p: +p });
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/** After 5 wrong passwords in a row, each further one doubles the wait: 30 s, 1 min, 2 min… up to 15 min. */
export class LoginLimiter {
  private failures = 0;
  private lockedUntil = 0;
  constructor(private now: () => number = Date.now) {}

  secondsLeft(): number {
    return Math.max(0, Math.ceil((this.lockedUntil - this.now()) / 1000));
  }
  fail(): void {
    this.failures++;
    if (this.failures >= 5) this.lockedUntil = this.now() + Math.min(30_000 * 2 ** (this.failures - 5), 15 * 60_000);
  }
  reset(): void {
    this.failures = 0;
    this.lockedUntil = 0;
  }
}

// --- sessions ----------------------------------------------------------------
const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');
const cookieOptions = { httpOnly: true, sameSite: 'strict', path: '/' } as const;

function readToken(req: Request): string | null {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [name, value] = part.trim().split('=');
    if (name === COOKIE && /^[\w-]{43}$/.test(value ?? '')) return value;
  }
  return null;
}

async function createSession(db: Pool | PoolClient): Promise<string> {
  const token = randomBytes(32).toString('base64url');
  await db.query('DELETE FROM sessions WHERE expires_at <= now()');
  await db.query('INSERT INTO sessions (token_hash, expires_at) VALUES ($1, $2)', [
    hashToken(token),
    new Date(Date.now() + SESSION_MS),
  ]);
  return token;
}

const sendSession = (res: Response, token: string) => {
  res.cookie(COOKIE, token, { ...cookieOptions, maxAge: SESSION_MS });
  res.json({ ok: true });
};

/** Returns the session's ID (the hash of its token) if the request is logged in. */
async function findSession(db: Db, req: Request): Promise<string | null> {
  const token = readToken(req);
  if (!token) return null;
  const id = hashToken(token);
  const { rowCount } = await db.query('SELECT 1 FROM sessions WHERE token_hash = $1 AND expires_at > now()', [id]);
  return rowCount ? id : null;
}

export function requireLogin(db: Db): RequestHandler {
  return (req, res, next) => {
    findSession(db, req).then((sessionId) => {
      if (sessionId) {
        res.locals.sessionId = sessionId;
        next();
      } else res.status(401).json({ error: 'Log in to continue' });
    }, next);
  };
}

// --- routes ------------------------------------------------------------------
const NewPassword = z.string().min(12, 'Use at least 12 characters').max(200, 'Use 200 characters or fewer');
const AnyPassword = z.string().max(200);

/** Login routes. These are the only API routes, apart from the health check, that work without being logged in. */
export function authRouter(db: Db, limiter = new LoginLimiter()) {
  const r = Router();
  r.use(express.json({ limit: '5kb' }));

  // Password work runs one request at a time, so many guesses sent at once can't get past the limiter.
  let queue: Promise<unknown> = Promise.resolve();
  function oneAtATime<T>(fn: () => Promise<T>): Promise<T> {
    const run = queue.then(fn);
    queue = run.catch(() => {});
    return run;
  }

  async function checkPassword(password: string, res: Response): Promise<void> {
    const wait = limiter.secondsLeft();
    if (wait) {
      res.set('Retry-After', String(wait));
      throw new HttpError(429, `Too many wrong passwords. Try again in ${wait} seconds.`);
    }
    const { rows } = await db.query('SELECT password_hash FROM auth WHERE id = 1');
    if (!rows[0]) throw new HttpError(409, 'Create a password first');
    if (!(await verifyPassword(password, rows[0].password_hash))) {
      limiter.fail();
      throw new HttpError(403, 'Wrong password');
    }
    limiter.reset();
  }

  r.get('/status', ah(async (req, res) => {
    const { rowCount } = await db.query('SELECT 1 FROM auth WHERE id = 1');
    res.json({ passwordSet: !!rowCount, loggedIn: !!(await findSession(db, req)) });
  }));

  // Works only while no password exists. checkHost and checkSameOrigin stop other websites from calling it.
  r.post('/setup', ah(async (req, res) => {
    const { password } = z.object({ password: NewPassword }).parse(req.body);
    const token = await oneAtATime(async () => {
      if ((await db.query('SELECT 1 FROM auth WHERE id = 1')).rowCount) throw new HttpError(409, 'A password is already set');
      const hash = await hashPassword(password);
      return withTransaction(db, async (c) => {
        await c.query('INSERT INTO auth (id, password_hash) VALUES (1, $1)', [hash]);
        limiter.reset();
        return createSession(c);
      });
    });
    sendSession(res, token);
  }));

  r.post('/login', ah(async (req, res) => {
    const { password } = z.object({ password: AnyPassword }).parse(req.body);
    const token = await oneAtATime(async () => {
      await checkPassword(password, res);
      return createSession(db);
    });
    sendSession(res, token);
  }));

  // Changing the password logs out every other browser.
  r.post('/password', requireLogin(db), ah(async (req, res) => {
    const body = z.object({ currentPassword: AnyPassword, newPassword: NewPassword }).parse(req.body);
    const token = await oneAtATime(async () => {
      await checkPassword(body.currentPassword, res);
      const hash = await hashPassword(body.newPassword);
      return withTransaction(db, async (c) => {
        await c.query('UPDATE auth SET password_hash = $1, updated_at = now() WHERE id = 1', [hash]);
        await c.query('DELETE FROM sessions');
        return createSession(c);
      });
    });
    sendSession(res, token);
  }));

  r.post('/logout', ah(async (req, res) => {
    const token = readToken(req);
    if (token) await db.query('DELETE FROM sessions WHERE token_hash = $1', [hashToken(token)]);
    res.clearCookie(COOKIE, cookieOptions);
    res.json({ ok: true });
  }));

  return r;
}
