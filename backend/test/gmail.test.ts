/**
 * Gmail tests using fake Google sign-in and made-up email (see fakeGoogle.ts). They never contact Google.
 * They use their own database, `jobsearch_gmail_test`, on the temporary Postgres from docker-compose.test.yml.
 */
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { createPool, migrate, type Db } from '../src/db.js';
import { decrypt, encrypt } from '../src/gmail/crypto.js';
import { summarise, toThreadView } from '../src/gmail/message.js';
import { buildReply, replyEnvelope, singleAddress } from '../src/gmail/reply.js';
import type { GmailMessage, GmailPart } from '../src/gmail/google.js';
import { decodeEntities, emailHtmlToText, htmlToText } from '../src/providers/text.js';
import { CLIENT, FakeGoogle, message, part, READONLY, SEND, sampleAccount, TOKEN_KEY } from './fakeGoogle.js';

const ADMIN_URL = process.env.TEST_ADMIN_DATABASE_URL ?? 'postgres://test:test-only@127.0.0.1:5434/jobsearch_dev';
const TEST_URL = process.env.TEST_GMAIL_DATABASE_URL ?? 'postgres://test:test-only@127.0.0.1:5434/jobsearch_gmail_test';
const PASSWORD = 'fixture-only-password';
const T1 = '18c0000000000001';
const ASHA = '18c0000000000013'; // the latest message in T1, from Asha
const NO_REPLY = '00000000-0000-4000-8000-000000000000';

let db: Db;
let server: http.Server;
let origin: string;
let google: FakeGoogle;
let first: ReturnType<typeof sampleAccount>; // the mailbox each test starts with
let cookie: string;
let acct: number; // the most recently connected account

async function request(method: string, path: string, body?: unknown, as = cookie) {
  const res = await fetch(`${origin}/api${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Origin: origin, 'X-App-Request': '1', Cookie: as },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any, cookie: res.headers.getSetCookie()[0]?.split(';')[0] ?? '' };
}
const get = (path: string) => request('GET', path);
const post = (path: string, body: unknown = {}) => request('POST', path, body);

/** Starts a sign-in, approves it on the fake Google page and returns what Google sends back. */
async function approve(as = cookie, replies = false) {
  const started = await request('POST', '/gmail/connect', replies ? { replies } : {}, as);
  expect(started.status).toBe(200);
  const back = google.approve(started.body.url);
  return { state: back.searchParams.get('state')!, code: back.searchParams.get('code')! };
}
/** Connects the fake Google's current user, or the one given, and returns its account ID. */
async function connect(user = google.user, replies = false): Promise<number> {
  google.user = user;
  const r = await post('/gmail/callback', await approve(cookie, replies));
  expect(r).toMatchObject({ status: 200, body: { email: user.email } });
  return (acct = r.body.id);
}
const acc = (path: string, id = acct) => `/gmail/accounts/${id}${path}`;
const disconnect = (id = acct) => request('DELETE', acc('', id));
const accounts = async () => (await get('/gmail/status')).body.accounts;
const status = async () => (await accounts()).find((a: { id: number }) => a.id === acct);
const SECOND = 'someone-else@example.com';
const subjects = async (id: number) => (await get(acc('/threads', id))).body.threads.map((t: { subject: string }) => t.subject);

/** A second mailbox that uses the same conversation ID as the first one for a different email. */
function secondAccount() {
  const user = sampleAccount(SECOND);
  user.threads = [{ labels: ['Label_1'], thread: { id: T1, messages: [message(T1, 'hr@second.example', 'Second account', part('text/plain', 'second body'))] } }];
  return user;
}
const addJob = async (n: number) =>
  (await post('/jobs/manual', { url: `https://example.com/gmail/${n}`, company: 'AcmePay', title: 'Backend Engineer' })).body.id as number;

async function startServer(tokenKey = TOKEN_KEY, client = CLIENT) {
  server?.close();
  server = http.createServer();
  server.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const gmail = { ...client, tokenKey, publicUrl: origin, timeoutMs: 300, fetcher: google.fetcher };
  server.on('request', createApp({ db, sync: { db, timeoutMs: 100 }, dataDir: os.tmpdir(), defaultIntervalMinutes: 10, gmail }));
}

beforeAll(async () => {
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query('DROP DATABASE IF EXISTS jobsearch_gmail_test WITH (FORCE)');
  await admin.query('CREATE DATABASE jobsearch_gmail_test');
  await admin.end();
  db = createPool(TEST_URL);
  await migrate(db, fileURLToPath(new URL('../migrations', import.meta.url)));
});
beforeEach(async () => {
  await db.query('TRUNCATE auth, sessions, gmail_accounts, gmail_replies, gmail_thread_jobs, todos, jobs, settings RESTART IDENTITY CASCADE');
  first = sampleAccount();
  google = new FakeGoogle(first);
  await startServer();
  cookie = (await request('POST', '/auth/setup', { password: PASSWORD }, '')).cookie;
});
afterAll(async () => {
  server?.close();
  await db?.end();
});

describe('connecting', () => {
  it('asks Google only for read access, using PKCE, state and the exact return address', async () => {
    const url = new URL((await post('/gmail/connect')).body.url);
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    const p = Object.fromEntries(url.searchParams);
    expect(p).toMatchObject({
      scope: READONLY, redirect_uri: `${origin}/oauth/callback`, response_type: 'code',
      access_type: 'offline', prompt: 'select_account consent', code_challenge_method: 'S256', client_id: CLIENT.clientId,
    });
    expect(p.state.length).toBeGreaterThanOrEqual(43);
    expect(p.code_challenge).toHaveLength(43);
    expect(url.href).not.toContain(CLIENT.clientSecret);
  });

  it('connects and stores the token and email address only in encrypted form', async () => {
    await connect();
    expect(await accounts()).toEqual([{ id: acct, connected: true, needsReconnect: false, canSend: false, email: 'candidate@example.com', label: 'Jobs' }]);
    const [token] = [...google.refreshTokens.keys()];
    const row = (await db.query('SELECT * FROM gmail_accounts')).rows[0];
    expect(JSON.stringify(row)).not.toContain(token);
    expect(JSON.stringify(row)).not.toContain('candidate');
    expect(JSON.parse(decrypt(row.token_enc, TOKEN_KEY)).refreshToken).toBe(token);
    expect(JSON.stringify(await status())).not.toContain(token);
  });

  it('rejects the wrong state, and each sign-in can only be tried once', async () => {
    const good = await approve();
    expect((await post('/gmail/callback', { ...good, state: 'wrong' })).status).toBe(400);
    expect((await post('/gmail/callback', good)).status).toBe(400); // the failed try used it up
    const again = await approve();
    expect((await post('/gmail/callback', again)).status).toBe(200);
    expect((await post('/gmail/callback', again)).status).toBe(400);
    expect(google.calls.filter((c) => c.endsWith('/token'))).toHaveLength(1);
  });

  it('only accepts a sign-in from the login session that started it, and within 10 minutes', async () => {
    const other = (await request('POST', '/auth/login', { password: PASSWORD }, '')).cookie;
    const started = await approve();
    expect((await request('POST', '/gmail/callback', started, other)).status).toBe(400);
    expect((await request('POST', '/gmail/callback', started, '')).status).toBe(401);
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 11 * 60_000);
    try {
      expect((await post('/gmail/callback', started)).status).toBe(400);
    } finally {
      clock.mockRestore();
    }
    expect(await accounts()).toEqual([]);
  });

  it('does not save an account without read permission or a lasting token, and cancels access that could read email', async () => {
    google.scopes = ['openid'];
    expect((await post('/gmail/callback', await approve())).status).toBe(400);
    google.scopes = [READONLY];
    google.refreshTokens.clear();
    google.accessTokens.clear();
    google.giveRefreshToken = false;
    expect((await post('/gmail/callback', await approve())).status).toBe(502);
    expect(google.accessTokens.size).toBe(0);
    expect(await accounts()).toEqual([]);
  });

  it('adding a saved account again reconnects it and keeps its ID and label', async () => {
    const id = await connect();
    await request('PUT', acc('/label'), { label: 'Receipts' });
    google.user = { ...google.user, email: 'Candidate@Example.com' }; // the same address in a different letter case
    const again = await post('/gmail/callback', await approve());
    expect(again.body).toEqual({ id, email: 'Candidate@Example.com', added: false, canSend: false, repliesRefused: false });
    expect(await accounts()).toMatchObject([{ id, label: 'Receipts', connected: true }]);
  });

  it.each([
    ['no read permission', () => void (google.scopes = ['openid'])],
    ['no lasting token', () => void (google.giveRefreshToken = false)],
    ['the address could not be read', () => void (google.before = (url) => (url.pathname.endsWith('/profile') ? new Response('', { status: 500 }) : undefined))],
  ])('a failed repeat sign-in never ends a working connection (%s)', async (_why, breakIt) => {
    await connect();
    google.calls = [];
    breakIt();
    expect((await post('/gmail/callback', await approve())).status).toBeGreaterThanOrEqual(400);
    expect(google.calls.some((c) => c.endsWith('/revoke'))).toBe(false); // it would end all of this account's access
    google.before = null;
    await startServer(); // makes it use the saved connection, not an access token in memory
    expect((await get(acc('/threads'))).status).toBe(200);
  });

  it('cancels access if a new account cannot be saved, without affecting others', async () => {
    const first = await connect();
    const second = secondAccount();
    google.user = second;
    const started = await approve();
    google.giveRefreshToken = false;
    expect((await post('/gmail/callback', started)).status).toBe(502);
    expect([...google.accessTokens.values()]).not.toContain(second);
    expect((await get(acc('/threads', first))).status).toBe(200);
  });

  it('lists missing settings by name, and only connects from the configured address', async () => {
    await startServer('too-short', { clientId: '', clientSecret: '' });
    expect((await get('/gmail/status')).body.missing).toEqual(['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GMAIL_TOKEN_KEY']);
    expect((await post('/gmail/connect')).status).toBe(409);
    await startServer();
    origin = origin.replace('127.0.0.1', 'localhost');
    const r = await post('/gmail/connect');
    expect(r.status).toBe(409);
    expect(r.body.error).toMatch(/http:\/\/127\.0\.0\.1/);
  });
});

describe('keeping the connection', () => {
  it('works after a restart, and simultaneous requests share one token refresh', async () => {
    await connect();
    await startServer();
    google.calls = [];
    const replies = await Promise.all([get(acc('/threads')), get(acc('/labels')), get(acc(`/threads/${T1}`))]);
    expect(replies.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(google.calls.filter((c) => c.endsWith('/token'))).toHaveLength(1);
  });

  it('gets a new access token if the old one stops working early', async () => {
    await connect();
    await get(acc('/labels'));
    google.accessTokens.clear();
    expect((await get(acc('/labels'))).status).toBe(200);
    expect((await status()).connected).toBe(true);
  });

  it('asks to reconnect when Google ends access, without logging you out of the app', async () => {
    await connect();
    google.endAccess(google.user);
    const r = await get(acc('/threads'));
    expect(r.status).toBe(409); // not 401, which would mean being logged out of this app
    expect(await status()).toMatchObject({ connected: false, needsReconnect: true });
    google.calls = [];
    expect((await get(acc('/threads'))).status).toBe(409);
    expect(google.calls).toEqual([]); // doesn't keep trying
    await connect();
    expect(await status()).toMatchObject({ connected: true, needsReconnect: false });
  });

  it('asks to reconnect if the encryption key changes', async () => {
    await connect();
    await startServer('cd'.repeat(32));
    expect(await status()).toMatchObject({ connected: false, needsReconnect: true, email: null });
    expect((await get(acc('/threads'))).status).toBe(409);
    await connect();
    expect((await get(acc('/threads'))).status).toBe(200);
  });

  it('retries a brief failure once, and a temporary problem does not end the connection', async () => {
    await connect();
    await get(acc('/labels'));
    let failures = 1;
    google.before = (url) => {
      if (url.pathname.endsWith('/labels') && failures-- > 0) throw new TypeError('fetch failed');
    };
    expect((await get(acc('/labels'))).status).toBe(200);
    for (const [reply, expected] of [
      [() => new Response('oops', { status: 500 }), 502],
      [() => Response.json({ error: { errors: [{ reason: 'userRateLimitExceeded' }] } }, { status: 403 }), 503],
      [() => Response.json({ error: { errors: [{ reason: 'accessNotConfigured' }] } }, { status: 403 }), 502],
      [() => new Promise<never>(() => {}) as never, 502],
    ] as [() => Response, number][]) {
      google.before = (url) => (url.pathname.endsWith('/labels') ? Promise.race([reply(), new Promise<never>((_, no) => setTimeout(() => no(new Error('timeout')), 400))]) : undefined);
      expect((await get(acc('/labels'))).status).toBe(expected);
    }
    google.before = null;
    expect((await status()).connected).toBe(true);
  });

  it('disconnecting removes access and always deletes the saved connection', async () => {
    const id = await connect();
    expect((await disconnect()).body).toEqual({ revoked: true });
    expect(google.refreshTokens.size).toBe(0);
    expect((await get(acc('/threads'))).status).toBe(404);
    expect((await disconnect()).status).toBe(404);

    expect(await connect()).not.toBe(id); // IDs are never reused
    google.revokeWorks = false;
    expect((await disconnect()).body).toEqual({ revoked: false });
    expect((await db.query('SELECT 1 FROM gmail_accounts')).rowCount).toBe(0);
  });

  it.each([
    ['/threads', 'disconnected'], ['/token', 'disconnected'], ['/threads', 'reconnected'], ['/token', 'reconnected'],
  ])('throws away a slow %s request if its account is %s in the meantime', async (slowPath, change) => {
    google.revokeWorks = false; // the hardest case: the old tokens still work
    const id = await connect();
    const other = await connect(secondAccount());
    await startServer(); // no access tokens yet
    let release = () => {};
    const released = new Promise<void>((r) => (release = r));
    let reached = () => {};
    const waiting = new Promise<void>((r) => (reached = r));
    let held = false;
    google.before = async (url) => {
      if (!held && url.pathname.endsWith(slowPath)) {
        held = true;
        reached();
        await released;
      }
    };
    const slow = get(acc('/threads', id));
    await waiting;
    if (change === 'disconnected') await disconnect(id);
    else expect(await connect(first)).toBe(id);
    release();

    expect((await slow).status).toBe(409);
    expect((await get(acc('/threads', id))).status).toBe(change === 'disconnected' ? 404 : 200);
    expect(await subjects(other)).toEqual(['Second account']);
  });
});

describe('reading email', () => {
  beforeEach(async () => void (await connect()));

  it('shows only the chosen label, without drafts, and can search all mail', async () => {
    const { body } = await get(acc('/threads'));
    expect(body.labelFound).toBe(true);
    expect(body.threads).toHaveLength(2);
    expect(body.threads[0]).toMatchObject({
      id: T1, subject: 'Interview for Backend Engineer', from: 'Asha Rao <asha@acmepay.example>', messageCount: 3, unread: true, job: null,
    });
    const found = (await get(acc('/threads?q=receipt'))).body.threads;
    expect(found.map((t: { subject: string }) => t.subject)).toEqual(['Your receipt']);
  });

  it('lets you change the label, matching it in any letter case, and says if it does not exist', async () => {
    expect((await get(acc('/labels'))).body).toEqual(['Jobs', 'Receipts']);
    await request('PUT', acc('/label'), { label: 'receipts' });
    expect((await get(acc('/threads'))).body.threads).toHaveLength(1);
    await request('PUT', acc('/label'), { label: 'INBOX' }); // Gmail's own labels would show the whole inbox
    expect((await get(acc('/threads'))).body).toMatchObject({ labelFound: false, threads: [] });
    expect((await request('PUT', acc('/label'), { label: '  ' })).status).toBe(400);
  });

  it('shows long lists one page at a time and skips conversations deleted in the meantime', async () => {
    google.user.threads = Array.from({ length: 20 }, (_, i) => ({
      labels: ['Label_1'],
      thread: { id: `a${i}`, messages: [message(`a${i}`, 'x@example.com', `Email ${i}`, part('text/plain', 'x'))] },
    }));
    google.before = (url) => (url.pathname.endsWith('/threads/a3') ? Response.json({}, { status: 404 }) : undefined);
    const first = (await get(acc('/threads'))).body;
    expect(first.threads).toHaveLength(14);
    const second = (await get(acc(`/threads?pageToken=${first.nextPageToken}`))).body;
    expect(second.threads.map((t: { subject: string }) => t.subject)).toEqual([15, 16, 17, 18, 19].map((i) => `Email ${i}`));
    expect(second.nextPageToken).toBeNull();
  });

  it('shows a conversation as text, with real link addresses, attachment names and no drafts', async () => {
    const { body } = await get(acc(`/threads/${T1}`));
    expect(body.messages).toHaveLength(3);
    expect(JSON.stringify(body)).not.toContain('UNSENT DRAFT');
    expect(body.messages[2]).toMatchObject({
      text: 'Great! Please choose a time (https://calendar.example/book?id=1).\nAsha & team',
      attachments: ['Job description.pdf'],
      truncated: false,
    });
  });

  it('makes hostile email harmless and shows where links really go', async () => {
    const { body } = await get(acc('/threads/18c0000000000002'));
    const text: string = body.messages[0].text;
    expect(text).toContain('https://google.com (https://evil.example/login)');
    expect(text).toContain('Click here\n5 < 6'); // a new paragraph starts on its own line
    expect(text).toContain('5 < 6 &#9999999999; <b>not bold</b>');
    expect(text).not.toMatch(/hacked|tracker|javascript:|hidden title|color:red/);
    expect(body.messages[0].from).toBe('Globex elpoeP <jobs@globex.example>'); // no text-direction tricks
  });

  it('rejects invalid conversation IDs and says when one is gone, without calling anything else', async () => {
    google.calls = [];
    for (const bad of ['..%2Fprofile', 'x', 'a'.repeat(33)]) expect((await get(acc(`/threads/${bad}`))).status).toBe(400);
    expect(google.calls).toEqual([]);
    expect((await get(acc('/threads/ffff'))).status).toBe(404);
  });

  it('never changes anything in Gmail and stores no email content', async () => {
    const jobId = await addJob(1);
    await get(acc('/threads'));
    await get(acc(`/threads/${T1}`));
    await request('PUT', acc(`/threads/${T1}/job`), { jobId });
    expect(google.calls.filter((c) => c.includes('/gmail/')).every((c) => c.startsWith('GET '))).toBe(true);
    const stored = JSON.stringify((await db.query('SELECT * FROM gmail_accounts, gmail_thread_jobs')).rows);
    expect(stored).not.toMatch(/Interview|Asha|acmepay|Friday/i);
  });
});

describe('links to jobs and tasks', () => {
  beforeEach(async () => void (await connect()));

  it('links a conversation to one job, shows it on that job, and can change or remove the link', async () => {
    const [a, b] = [await addJob(1), await addJob(2)];
    const link = (jobId: number | null) => request('PUT', acc(`/threads/${T1}/job`), { jobId });
    expect((await link(a)).body.job).toMatchObject({ id: a, company: 'AcmePay' });
    expect((await get(acc('/threads'))).body.threads[0].job.id).toBe(a);
    expect((await get(acc(`/threads/${T1}`))).body.job.id).toBe(a);
    await link(b);
    expect((await get(`/gmail/jobs/${a}/threads`)).body.threads).toEqual([]);
    expect((await get(`/gmail/jobs/${b}/threads`)).body.threads).toMatchObject([{ id: T1, subject: 'Interview for Backend Engineer' }]);
    expect((await link(999_999)).status).toBe(400);
    expect((await link(null)).body.job).toBeNull();
    expect((await get(`/gmail/jobs/${b}/threads`)).body.threads).toEqual([]);
  });

  it('turns an email into a task that links back to it', async () => {
    const jobId = await addJob(1);
    const created = await post('/todos', { title: 'Send availability', jobId, gmail: { accountId: acct, threadId: T1 } });
    expect(created).toMatchObject({ status: 201, body: { gmail_account_id: acct, gmail_thread_id: T1, job_id: jobId } });
    await post('/todos', { title: 'Unrelated' });
    expect((await get(`/todos?gmailAccountId=${acct}&gmailThreadId=${T1}`)).body).toHaveLength(1);
    expect((await get(`/todos?gmailThreadId=${T1}`)).status).toBe(400); // an ID alone doesn't say which account
    const edited = await request('PATCH', `/todos/${created.body.id}`, { title: 'Renamed', done: true });
    expect(edited.body).toMatchObject({ title: 'Renamed', gmail_thread_id: T1 });
    expect((await post('/todos', { title: 'x', gmail: { accountId: acct, threadId: '../profile' } })).status).toBe(400);
  });

  it('keeps email, links and tasks separate when two accounts use the same conversation ID', async () => {
    const a = acct;
    const b = await connect(secondAccount());
    const [jobA, jobB] = [await addJob(1), await addJob(2)];
    await request('PUT', acc(`/threads/${T1}/job`, a), { jobId: jobA });
    expect((await get(acc(`/threads/${T1}`, b))).body.job).toBeNull();
    await request('PUT', acc(`/threads/${T1}/job`, b), { jobId: jobB });
    await post('/todos', { title: 'Task A', gmail: { accountId: a, threadId: T1 } });
    await post('/todos', { title: 'Task B', gmail: { accountId: b, threadId: T1 } });

    const [readA, readB] = await Promise.all([get(acc(`/threads/${T1}`, a)), get(acc(`/threads/${T1}`, b))]);
    expect(readA.body).toMatchObject({ accountId: a, subject: 'Interview for Backend Engineer', job: { id: jobA } });
    expect(readB.body).toMatchObject({ accountId: b, subject: 'Second account', job: { id: jobB } });
    expect((await get(acc('/threads', b))).body.threads).toMatchObject([{ accountId: b, job: { id: jobB } }]);
    for (const [id, title] of [[a, 'Task A'], [b, 'Task B']])
      expect((await get(`/todos?gmailAccountId=${id}&gmailThreadId=${T1}`)).body.map((t: { title: string }) => t.title)).toEqual([title]);
  });

  it('keeps links and tasks when an account is disconnected, and restores them when it is added again', async () => {
    const a = acct;
    const b = await connect(secondAccount());
    const jobId = await addJob(1);
    await request('PUT', acc(`/threads/${T1}/job`, a), { jobId });
    const task = (await post('/todos', { title: 'Task', gmail: { accountId: a, threadId: T1 } })).body.id;
    const taskLink = async () => {
      const t = (await get('/todos')).body.find((x: { id: number }) => x.id === task);
      return [t.gmail_account_id, t.gmail_thread_id];
    };

    await disconnect(a);
    expect(await taskLink()).toEqual([null, null]); // the task itself stays, and never points to the other account
    expect((await get(acc('/threads', b))).body.threads[0].job).toBeNull();
    expect((await get(`/gmail/jobs/${jobId}/threads`)).body).toEqual({ threads: [], problems: [] });
    expect((await post('/todos', { title: 'x', gmail: { accountId: a, threadId: T1 } })).status).toBe(409);

    const again = await connect(first);
    expect(again).not.toBe(a);
    expect((await get(acc('/threads', again))).body.threads[0].job.id).toBe(jobId);
    expect(await taskLink()).toEqual([again, T1]);
  });

  it('keeps jobs that have linked email when their company is removed', async () => {
    const board = (await db.query(`INSERT INTO boards (provider, board_token, name) VALUES ('lever', 'gmailco', 'GmailCo') RETURNING id`)).rows[0].id;
    const add = async (id: string) =>
      (await db.query(
        `INSERT INTO jobs (provider, board_token, external_id, board_id, company, title, apply_url, posting_url)
         VALUES ('lever', 'gmailco', $1, $2, 'GmailCo', 'Dev', 'https://x.example', 'https://x.example') RETURNING id`, [id, board])).rows[0].id;
    const linked = await add('linked');
    await add('untouched');
    await request('PUT', acc(`/threads/${T1}/job`), { jobId: linked });
    expect((await request('DELETE', `/boards/${board}`)).body).toEqual({ deletedJobs: 1, keptJobs: 1 });
    expect((await get(`/gmail/jobs/${linked}/threads`)).body.threads).toHaveLength(1);
  });
});

describe('several accounts', () => {
  it('gives each account its own label, email and status', async () => {
    const a = await connect();
    const b = await connect(secondAccount());
    await request('PUT', acc('/label', a), { label: 'Receipts' });
    expect(await accounts()).toEqual([
      { id: a, email: 'candidate@example.com', label: 'Receipts', connected: true, needsReconnect: false, canSend: false },
      { id: b, email: SECOND, label: 'Jobs', connected: true, needsReconnect: false, canSend: false },
    ]);
    expect(await Promise.all([subjects(a), subjects(b)])).toEqual([['Your receipt'], ['Second account']]);
    expect((await request('PUT', acc('/label', 999), { label: 'x' })).status).toBe(404);
    expect((await get(acc('/threads', 999))).status).toBe(404);
  });

  it('ending or disconnecting one account does not affect the others, and reconnecting keeps its ID', async () => {
    const second = secondAccount();
    const a = await connect();
    const b = await connect(second);
    google.endAccess(first);
    expect((await get(acc('/threads', a))).status).toBe(409);
    expect(await subjects(b)).toEqual(['Second account']);
    expect((await accounts()).map((x: { needsReconnect: boolean }) => x.needsReconnect)).toEqual([true, false]);

    expect(await connect(first)).toBe(a);
    expect((await accounts()).map((x: { needsReconnect: boolean }) => x.needsReconnect)).toEqual([false, false]);
    expect((await disconnect(b)).body).toEqual({ revoked: true });
    expect([...google.refreshTokens.values()]).toEqual([first]);
    expect((await get(acc('/threads', a))).status).toBe(200);
  });

  it('shows a job’s email from every account, newest first, even if one account has a problem', async () => {
    const a = await connect();
    const b = await connect(secondAccount());
    const jobId = await addJob(1);
    for (const id of [a, b]) await request('PUT', acc(`/threads/${T1}/job`, id), { jobId });
    const both = (await get(`/gmail/jobs/${jobId}/threads`)).body;
    expect(both.problems).toEqual([]);
    expect(both.threads.map((t: { accountId: number }) => t.accountId)).toEqual([b, a]);

    google.endAccess(first);
    await startServer();
    const one = (await get(`/gmail/jobs/${jobId}/threads`)).body;
    expect(one.threads.map((t: { accountId: number }) => t.accountId)).toEqual([b]);
    expect(one.problems).toEqual([{ accountId: a, error: 'This Gmail account needs to be reconnected.' }]);
  });

  it('updating the database keeps an existing connection, its label and its links', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'jobsearch-migrations-'));
    const all = fileURLToPath(new URL('../migrations', import.meta.url));
    const old = createPool(TEST_URL.replace(/[^/]+$/, 'jobsearch_gmail_upgrade_test'));
    const admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    try {
      await admin.query('DROP DATABASE IF EXISTS jobsearch_gmail_upgrade_test WITH (FORCE)');
      await admin.query('CREATE DATABASE jobsearch_gmail_upgrade_test');
      for (const f of readdirSync(all).filter((x) => x < '006')) copyFileSync(path.join(all, f), path.join(dir, f));
      await migrate(old, dir);
      await old.query(`INSERT INTO gmail_account (id, account_hash, token_enc, needs_reconnect) VALUES (1, 'hash', 'token', TRUE)`);
      await old.query(`INSERT INTO settings (key, value) VALUES ('gmail_label', '"My \\"job\\" mail"')`);
      await old.query(`INSERT INTO todos (title, gmail_account_hash, gmail_thread_id) VALUES ('Task', 'hash', 'abc')`);
      expect(await migrate(old, all)).toContain('006_gmail_accounts.sql');
      expect((await old.query('SELECT account_hash, token_enc, needs_reconnect, label FROM gmail_accounts')).rows).toEqual([
        { account_hash: 'hash', token_enc: 'token', needs_reconnect: true, label: 'My "job" mail' },
      ]);
      expect((await old.query('SELECT 1 FROM todos t JOIN gmail_accounts g ON g.account_hash = t.gmail_account_hash')).rowCount).toBe(1);
    } finally {
      await old.end();
      await admin.query('DROP DATABASE IF EXISTS jobsearch_gmail_upgrade_test WITH (FORCE)');
      await admin.end();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('replies', () => {
  const reviewReply = (body: object = {}, thread = T1, id = acct) =>
    post(acc(`/threads/${thread}/replies`, id), { messageId: ASHA, latestMessageId: ASHA, text: 'Friday at 3 pm works.', ...body });
  const send = (id: string, as = cookie) => request('POST', `/gmail/replies/${id}/send`, {}, as);
  const stateOf = async (id: string) => (await get(`/gmail/replies/${id}`)).body.state;
  const t1 = () => first.threads.find((t) => t.thread.id === T1)!.thread;
  const sendCalls = () => google.calls.filter((c) => c.startsWith('POST') && c.endsWith('/messages/send')).length;
  const rows = async () => (await db.query('SELECT id, state, settled_by FROM gmail_replies ORDER BY started_at')).rows;
  const makeOlder = () => db.query("UPDATE gmail_replies SET started_at = now() - interval '3 minutes'");
  /** Reviews and sends a reply that Gmail accepts, but the app never hears back. */
  async function unclear() {
    const { id } = (await reviewReply()).body;
    google.afterSend = () => { throw new Error('connection dropped'); };
    expect((await send(id)).body).toEqual({ state: 'pending', newConversation: false });
    google.afterSend = null;
    return id as string;
  }

  describe('permission', () => {
    it('asks to send only when replies are turned on, and only for that account', async () => {
      const url = new URL((await post('/gmail/connect', { replies: true })).body.url);
      expect(url.searchParams.get('scope')).toBe(`${READONLY} ${SEND}`);
      const a = await connect(first, true);
      const b = await connect(secondAccount());
      expect((await accounts()).map((x: { id: number; canSend: boolean }) => [x.id, x.canSend])).toEqual([[a, true], [b, false]]);
      const refused = await reviewReply({ messageId: T1, latestMessageId: T1 }, T1, b);
      expect(refused).toMatchObject({ status: 409, body: { error: expect.stringContaining('turned off') } });
    });

    it('connects as read-only if sending is not allowed, and says so', async () => {
      google.scopes = [READONLY];
      const r = await post('/gmail/callback', await approve(cookie, true));
      expect(r).toMatchObject({ status: 200, body: { canSend: false, repliesRefused: true } });
      acct = r.body.id;
      expect((await get(acc('/threads'))).status).toBe(200);
      expect((await reviewReply()).status).toBe(409);
    });

    it('reconnecting without replies turns them off again', async () => {
      await connect(first, true);
      await connect(first);
      expect((await status()).canSend).toBe(false);
      expect((await reviewReply()).status).toBe(409);
    });

    it('turns replies off if Google says they are not allowed, but keeps reading email', async () => {
      google.scopes = [READONLY];
      await connect(first, true);
      await db.query('UPDATE gmail_accounts SET can_send = TRUE'); // out of date
      const { id } = (await reviewReply()).body;
      expect((await send(id)).status).toBe(409);
      expect(await stateOf(id)).toBe('not_sent');
      expect(await status()).toMatchObject({ canSend: false, connected: true });
      expect((await get(acc('/threads'))).status).toBe(200);
    });
  });

  describe('sending', () => {
    beforeEach(() => connect(first, true));

    it('sends nothing until it is approved, then sends exactly what was reviewed from the right account', async () => {
      const b = await connect(secondAccount(), true);
      acct = b - 1;
      const review = (await reviewReply({ text: '  Hi Asha,\r\n\r\nनमस्ते 👋\nTo: someone@evil.example  ' })).body;
      expect(review).toEqual({
        id: expect.any(String), from: 'candidate@example.com', to: 'asha@acmepay.example', subject: 'Re: Interview for Backend Engineer',
        text: 'Hi Asha,\n\nनमस्ते 👋\nTo: someone@evil.example', warnings: [],
      });
      expect(sendCalls()).toBe(0);
      expect(await rows()).toEqual([]);

      expect((await send(review.id)).body).toEqual({ state: 'sent', newConversation: false });
      expect(google.sent).toHaveLength(1);
      const { user, threadId, email } = google.sent[0];
      expect([user, threadId]).toEqual([first, T1]);
      const [head, body] = email.split('\r\n\r\n');
      expect(head.split('\r\n')).toEqual([
        'From: candidate@example.com', 'To: asha@acmepay.example', 'Subject: Re: Interview for Backend Engineer',
        `In-Reply-To: <${ASHA}@mail.example>`, `References: <${ASHA}@mail.example>`, `X-Reply-ID: ${review.id}`,
        'MIME-Version: 1.0', 'Content-Type: text/plain; charset="UTF-8"', 'Content-Transfer-Encoding: base64',
      ]);
      expect(Buffer.from(body, 'base64').toString()).toBe(review.text.replace(/\n/g, '\r\n'));
      expect(await rows()).toEqual([{ id: review.id, state: 'sent', settled_by: 'google' }]);
      const thread = (await get(acc(`/threads/${T1}`))).body;
      expect(thread.pendingReply).toBeNull();
      expect(thread.messages.at(-1)).toMatchObject({ sent: true, text: review.text });
    });

    it('never lets the request choose the recipient, subject or sender, and refuses empty or very long replies', async () => {
      for (const extra of [{ to: 'x@evil.example' }, { subject: 'x' }, { from: 'x@evil.example' }, { cc: 'x@evil.example' }])
        expect((await reviewReply(extra)).status).toBe(400);
      expect((await reviewReply({ text: ' \n ' })).status).toBe(400);
      expect((await reviewReply({ text: 'x'.repeat(20_001) })).status).toBe(400);
    });

    it('sends only once, however many times and however quickly it is approved', async () => {
      const { id } = (await reviewReply()).body;
      const results = await Promise.all([send(id), send(id), send(id)]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409]);
      expect((await send(id)).status).toBe(409);
      expect(sendCalls()).toBe(1);
    });

    it('a review only works in the login session that made it, for 10 minutes, until a newer review replaces it', async () => {
      const other = (await request('POST', '/auth/login', { password: PASSWORD }, '')).cookie;
      const old = (await reviewReply()).body;
      expect((await send(old.id, other)).status).toBe(409);
      const { id } = (await reviewReply()).body;
      expect((await send(old.id)).status).toBe(409);
      const now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 11 * 60_000);
      try {
        expect((await send(id)).status).toBe(409);
      } finally {
        clock.mockRestore();
      }
      expect((await send(id)).status).toBe(409);
      expect([sendCalls(), await rows(), await stateOf(id)]).toEqual([0, [], 'none']);
    });

    it('a review from before another reply was sent cannot be used, even if Gmail does not show that reply yet', async () => {
      const other = (await request('POST', '/auth/login', { password: PASSWORD }, '')).cookie;
      const body = { messageId: ASHA, latestMessageId: ASHA, text: 'Second' };
      const second = (await request('POST', acc(`/threads/${T1}/replies`), body, other)).body;
      expect((await send((await reviewReply()).body.id)).status).toBe(200);
      t1().messages!.pop(); // Gmail hasn't caught up yet
      expect((await send(second.id, other)).status).toBe(409);
      expect(sendCalls()).toBe(1);
    });

    it('asks for another review if a new message arrives before or after the first one', async () => {
      const { id } = (await reviewReply()).body;
      t1().messages!.push(message('18c0000000000099', 'Asha Rao <asha@acmepay.example>', 'Re: Interview', part('text/plain', 'The time has changed.')));
      expect((await send(id)).status).toBe(409);
      expect([sendCalls(), await stateOf(id)]).toEqual([0, 'not_sent']);
      expect((await reviewReply()).status).toBe(409); // the page still shows the old messages
      expect((await reviewReply({ latestMessageId: '18c0000000000099' })).status).toBe(200);
    });

    it('says when Gmail starts a new conversation instead', async () => {
      google.sendToThread = '18c0000000000abc';
      expect((await send((await reviewReply()).body.id)).body).toEqual({ state: 'sent', newConversation: true });
    });

    it.each([400, 403, 404, 413, 429])('a clear refusal (%i) means it was not sent, so it can be reviewed again', async (code) => {
      const { id } = (await reviewReply()).body;
      google.before = (url) => (url.pathname.endsWith('/send') ? Response.json({ error: {} }, { status: code }) : undefined);
      expect((await send(id)).status).toBeGreaterThanOrEqual(400);
      expect([sendCalls(), await stateOf(id)]).toEqual([1, 'not_sent']);
      google.before = null;
      expect((await reviewReply()).status).toBe(200);
    });

    it('tries once more with a new access token if Google refused the old one', async () => {
      const { id } = (await reviewReply()).body;
      let refused = false;
      google.before = (url) => {
        if (refused || !url.pathname.endsWith('/send')) return;
        refused = true;
        return Response.json({}, { status: 401 });
      };
      expect((await send(id)).body.state).toBe('sent');
      expect([sendCalls(), google.sent.length]).toEqual([2, 1]);
    });

    it('a problem before sending means it was not sent', async () => {
      const { id } = (await reviewReply()).body;
      google.before = (url) => { if (url.pathname.includes('/threads/')) throw new Error('offline'); };
      expect((await send(id)).status).toBe(502);
      expect([sendCalls(), await stateOf(id)]).toEqual([0, 'not_sent']);
    });

    it('still counts as sent if the account is disconnected before Google answers', async () => {
      const { id } = (await reviewReply()).body;
      google.afterSend = async () => void (await disconnect());
      expect((await send(id)).body.state).toBe('sent');
      expect(await rows()).toEqual([{ id, state: 'sent', settled_by: 'google' }]);
    });

    it('stores no recipients, subjects or text', async () => {
      await send((await reviewReply()).body.id);
      const stored = JSON.stringify((await db.query('SELECT * FROM gmail_replies')).rows);
      expect(stored).not.toMatch(/Friday|asha|acmepay|candidate|Interview/i);
    });
  });

  describe('when it is unclear whether a reply was sent', () => {
    beforeEach(() => connect(first, true));

    it.each([
      ['the connection dropped', () => { throw new Error('dropped'); }],
      ['Google had a problem', () => Response.json({}, { status: 500 })],
      ['Google timed out', () => Response.json({}, { status: 408 })],
      ['the answer made no sense', () => new Response('<html>', { status: 200 })],
    ])('never retries, and blocks other replies in that conversation even after a restart (%s)', async (_why, answer) => {
      const { id } = (await reviewReply()).body;
      google.afterSend = answer;
      expect((await send(id)).body.state).toBe('pending');
      expect([sendCalls(), google.sent.length]).toEqual([1, 1]);
      await startServer();
      expect((await get(acc(`/threads/${T1}`))).body.pendingReply).toMatchObject({ id, sending: false });
      const latest = t1().messages!.at(-1)!.id;
      expect((await reviewReply({ latestMessageId: latest })).body.error).toContain("hasn't been confirmed");
      expect(sendCalls()).toBe(1);
      const tricky = '18c0000000000002'; // other conversations still work
      expect((await reviewReply({ messageId: tricky, latestMessageId: tricky }, tricky)).status).toBe(200);
    });

    it('shows that a reply is still being sent, and it cannot be settled yet', async () => {
      const { id } = (await reviewReply()).body;
      let finish!: () => void;
      let started!: () => void;
      const begun = new Promise<void>((r) => (started = r));
      google.afterSend = () => {
        started();
        return new Promise<void>((r) => (finish = r));
      };
      const sending = send(id);
      await begun;
      await makeOlder();
      expect(await stateOf(id)).toBe('sending');
      expect((await get(acc(`/threads/${T1}`))).body.pendingReply.sending).toBe(true);
      expect((await post(`/gmail/replies/${id}/check`)).status).toBe(409);
      expect((await request('PUT', `/gmail/replies/${id}`, { sent: false })).status).toBe(409);
      finish();
      expect((await sending).body.state).toBe('sent');
    });

    it('finds it in Gmail by its ID, but only in mail sent from this account', async () => {
      const id = await unclear();
      const copy = t1().messages!.at(-1)!;
      copy.labelIds = ['INBOX'];
      expect((await post(`/gmail/replies/${id}/check`)).body.state).toBe('pending');
      copy.labelIds = ['SENT'];
      expect((await post(`/gmail/replies/${id}/check`)).body.state).toBe('sent');
      expect(await rows()).toEqual([{ id, state: 'sent', settled_by: 'google' }]);
    });

    it('not finding it proves nothing: only you can say it was not sent, after waiting, and Gmail is checked again first', async () => {
      const id = await unclear();
      const copy = t1().messages!.pop()!;
      const notSent = () => request('PUT', `/gmail/replies/${id}`, { sent: false });
      expect((await post(`/gmail/replies/${id}/check`)).body.state).toBe('pending');
      expect(await notSent()).toMatchObject({ status: 409, body: { error: expect.stringContaining('2 minutes') } });
      await makeOlder();
      google.before = () => { throw new Error('offline'); };
      expect((await notSent()).status).toBe(502);
      google.before = null;
      expect(await stateOf(id)).toBe('pending');

      t1().messages!.push(copy); // it had only been delayed
      expect((await notSent()).body.state).toBe('sent');
      t1().messages!.pop();

      const other = await unclear();
      t1().messages!.pop();
      await makeOlder();
      expect((await request('PUT', `/gmail/replies/${other}`, { sent: false })).body.state).toBe('not_sent');
      expect((await reviewReply()).status).toBe(200);
      expect((await rows()).find((r) => r.id === other)).toMatchObject({ state: 'not_sent', settled_by: 'user' });
    });

    it('you can confirm it was sent, and the first answer stays', async () => {
      const id = await unclear();
      expect((await request('PUT', `/gmail/replies/${id}`, { sent: true })).body.state).toBe('sent');
      expect((await request('PUT', `/gmail/replies/${id}`, { sent: false })).body.state).toBe('sent');
      expect((await request('PUT', `/gmail/replies/${NO_REPLY}`, { sent: true })).status).toBe(404);
    });

    it('stays blocked after disconnecting and reconnecting, and does not block the same conversation ID in another account', async () => {
      const id = await unclear();
      await disconnect();
      expect((await post(`/gmail/replies/${id}/check`)).status).toBe(409);
      await connect(first, true);
      expect((await get(acc(`/threads/${T1}`))).body.pendingReply.id).toBe(id);
      await connect(secondAccount(), true);
      expect((await get(acc(`/threads/${T1}`))).body.pendingReply).toBeNull();
      expect((await reviewReply({ messageId: T1, latestMessageId: T1 })).status).toBe(200);
    });
  });

  describe('who it goes to', () => {
    const ME = 'candidate@example.com';
    const email = (headers: Record<string, string | string[]>, labelIds: string[] = []): GmailMessage => ({
      id: '1',
      labelIds,
      payload: {
        headers: Object.entries({ From: 'Asha <asha@acmepay.example>', Subject: 'Hi', 'Message-ID': '<1@x.example>', ...headers }).flatMap(([name, v]) =>
          [v].flat().map((value) => ({ name, value })),
        ),
      },
    });

    it('reads only a single, ordinary address', () => {
      for (const ok of ['a.b+c@x.example', '<a.b+c@x.example>', 'Asha <a.b+c@x.example>', '"Rao, Asha \\"HR\\"" <a.b+c@x.example>', '=?UTF-8?B?4KSG?=\r\n <a.b+c@x.example>'])
        expect(singleAddress(ok), ok).toBe('a.b+c@x.example');
      for (const bad of [
        '', 'Asha', 'a@x', 'a@x.example, b@x.example', '<a@x.example> <b@x.example>', 'Group: a@x.example;', 'a@x.example <b@x.example>',
        'a@x.example\r\nBcc: b@x.example', '<a@x.example\r\n>', 'a b@x.example', 'аsha@x.example', 'a\u202e@x.example', '"unfinished <a@x.example>',
        'Rao, Asha <a@x.example>', `${'a'.repeat(65)}@x.example`,
      ])
        expect(singleAddress(bad), bad).toBeNull();
      const start = Date.now();
      for (const slow of ['"' + '\\'.repeat(50_000), ' '.repeat(50_000) + '<', 'a.'.repeat(50_000), 'a@' + 'a-'.repeat(50_000)]) singleAddress(slow);
      expect(Date.now() - start).toBeLessThan(500);
    });

    it('uses the Reply-To address, with a warning if it is different', () => {
      expect(replyEnvelope(email({ 'Reply-To': 'ASHA@acmepay.example' }), ME)).toMatchObject({ to: 'ASHA@acmepay.example', warnings: [] });
      const other = replyEnvelope(email({ 'Reply-To': 'x@evil.example' }), ME);
      expect(other.to).toBe('x@evil.example');
      expect(other.warnings[0]).toMatch(/asha@acmepay\.example.*x@evil\.example/);
      expect(replyEnvelope(email({ From: 'Jobs <no-reply@x.example>' }), ME).warnings).toHaveLength(1);
    });

    it('refuses your own messages, unclear addresses and missing message IDs instead of guessing', () => {
      for (const bad of [
        email({}, ['SENT']), email({ From: ['a@x.example', 'b@x.example'] }), email({ 'Reply-To': 'a@x.example, b@x.example' }),
        email({ 'Reply-To': ['a@x.example', 'b@x.example'] }), email({ 'Reply-To': 'not an address' }),
        email({ 'Message-ID': '' }), email({ 'Message-ID': '<a@x>\r\n <b@x>' }),
      ])
        expect(() => replyEnvelope(bad, ME)).toThrow();
      expect(() => replyEnvelope(email({}), 'me@x.example\r\nBcc: b@x.example')).toThrow();
    });

    it('cannot be tricked into adding headers, and keeps every line a safe length', () => {
      const envelope = replyEnvelope(
        email({
          Subject: 'Offer\r\nBcc: spy@evil.example 🎉' + ' नौकरी'.repeat(100),
          References: Array.from({ length: 60 }, (_, i) => `<${i}@x.example>`).join(' ') + '\r\nBcc: spy@evil.example',
        }),
        ME,
      );
      expect(envelope.subject).not.toMatch(/[\r\n]/);
      expect(envelope.references).toHaveLength(20);
      expect([envelope.references[0], envelope.references[19]]).toEqual(['<0@x.example>', '<1@x.example>']);
      const lines = Buffer.from(buildReply(NO_REPLY, envelope, '.\nBcc: spy@evil.example'), 'base64url').toString().split('\r\n');
      expect(lines.filter((l) => /^(bcc|cc|to):/i.test(l))).toEqual(['To: asha@acmepay.example']);
      expect(Math.max(...lines.map((l) => l.length))).toBeLessThanOrEqual(998);
      const start = lines.findIndex((l) => l.startsWith('Subject: '));
      const pieces = lines.slice(start, start + 200).join('\n').split('\nIn-Reply-To')[0].match(/(?<==\?UTF-8\?B\?)[^?]+/g)!;
      expect(pieces.map((p) => Buffer.from(p, 'base64').toString()).join('')).toBe(envelope.subject);
    });

    it('adds "Re:" once, and encodes a plain subject that looks encoded', () => {
      expect(replyEnvelope(email({ Subject: 'RE: Hi' }), ME).subject).toBe('RE: Hi');
      expect(replyEnvelope(email({ Subject: '' }), ME).subject).toBe('Re:');
      const raw = Buffer.from(buildReply(NO_REPLY, replyEnvelope(email({ Subject: '=?UTF-8?Q?x?=' }), ME), 'x'), 'base64url').toString();
      expect(raw).toContain('Subject: =?UTF-8?B?');
    });
  });
});

describe('privacy', () => {
  it('needs a login for every Gmail route', async () => {
    await connect();
    for (const [method, path] of [
      ['GET', '/status'], ['POST', '/connect'], ['POST', '/callback'], ['DELETE', '/accounts/1'], ['GET', '/accounts/1/labels'], ['PUT', '/accounts/1/label'],
      ['GET', '/accounts/1/threads'], ['GET', `/accounts/1/threads/${T1}`], ['PUT', `/accounts/1/threads/${T1}/job`],
      ['GET', '/jobs/1/threads'], ['POST', `/accounts/1/threads/${T1}/replies`], ['POST', `/replies/${NO_REPLY}/send`],
      ['GET', `/replies/${NO_REPLY}`], ['POST', `/replies/${NO_REPLY}/check`], ['PUT', `/replies/${NO_REPLY}`],
    ])
      expect((await request(method, `/gmail${path}`, method === 'GET' ? undefined : {}, '')).status, path).toBe(401);
    expect((await status()).connected).toBe(true);
  });

  it('never logs email, addresses, searches, tokens or codes, even when something fails', async () => {
    const logged: string[] = [];
    const spies = (['log', 'error', 'warn'] as const).map((m) => vi.spyOn(console, m).mockImplementation((...a) => void logged.push(a.join(' '))));
    const secrets: string[] = [];
    const replies: string[] = [];
    try {
      const back = await approve();
      secrets.push(back.code, back.state);
      acct = (await post('/gmail/callback', back)).body.id;
      await connect(google.user, true);
      secrets.push(...google.refreshTokens.keys(), ...google.accessTokens.keys());
      await get(acc('/threads?q=secretsearch'));
      await get(acc(`/threads/${T1}`));
      const reviewed = await post(acc(`/threads/${T1}/replies`), { messageId: ASHA, latestMessageId: ASHA, text: 'secretreply' });
      google.afterSend = () => { throw new Error('LEAK secretreply'); };
      const sendResult = await post(`/gmail/replies/${reviewed.body.id}/send`);
      expect(sendResult.body.state).toBe('pending');
      replies.push(JSON.stringify(sendResult.body));
      google.before = () => Response.json({ error: { message: 'LEAK candidate@example.com', errors: [{ reason: 'other' }] } }, { status: 403 });
      replies.push(JSON.stringify((await get(acc('/threads'))).body));
      google.before = () => { throw new Error('LEAK refresh-token'); };
      replies.push(JSON.stringify((await get(acc('/threads'))).body));
      google.before = null;
      await post('/gmail/callback', { state: 'LEAK-state', code: 'LEAK-code' });
      await disconnect();
      await new Promise((r) => setTimeout(r, 20));
    } finally {
      spies.forEach((s) => s.mockRestore());
    }
    const text = logged.join('\n');
    expect(text).toMatch(/POST \/api\/gmail\/callback 200/);
    for (const secret of [...secrets, 'secretsearch', 'secretreply', 'candidate', 'Asha', 'Interview', 'LEAK', CLIENT.clientSecret]) expect(text).not.toContain(secret);
    expect(replies.join()).not.toMatch(/LEAK|candidate/);
  });
});

describe('encryption', () => {
  it('gives different results each time, and rejects the wrong key or changed data', () => {
    const [a, b] = [encrypt('secret', TOKEN_KEY), encrypt('secret', TOKEN_KEY)];
    expect(a).not.toBe(b);
    expect(decrypt(a, TOKEN_KEY)).toBe('secret');
    expect(() => decrypt(a, 'cd'.repeat(32))).toThrow();
    const [v, iv, tag, data] = a.split('.');
    const flip = (s: string) => {
      const bytes = Buffer.from(s, 'base64url');
      bytes[0] ^= 1;
      return bytes.toString('base64url');
    };
    for (const changed of [[v, flip(iv), tag, data], [v, iv, flip(tag), data], [v, iv, tag, flip(data)], [v, iv, tag.slice(0, 8), data], ['v2', iv, tag, data]])
      expect(() => decrypt(changed.join('.'), TOKEN_KEY)).toThrow();
  });
});

describe('email content', () => {
  const view = (payload: GmailPart) => toThreadView({ id: 'a', messages: [message('a', 'x@example.com', 'S', payload)] }).messages[0];

  it('uses the plain-text version if there is one, otherwise the HTML version', () => {
    const html = part('text/html', '<b>html</b>');
    expect(view({ mimeType: 'multipart/alternative', parts: [part('text/plain', 'plain'), html] }).text).toBe('plain');
    expect(view({ mimeType: 'multipart/alternative', parts: [part('text/plain', '  '), { mimeType: 'multipart/related', parts: [html] }] }).text).toBe('html');
  });

  it('reads UTF-8 and older character sets, and copes with unknown ones', () => {
    expect(view(part('text/plain', 'नमस्ते ₹')).text).toBe('नमस्ते ₹');
    const latin = (charset: string) =>
      view(part('text/plain', Buffer.from([0x63, 0x61, 0x66, 0xe9]), { headers: [{ name: 'Content-Type', value: `text/plain; charset="${charset}"` }] })).text;
    expect(latin('iso-8859-1')).toBe('café');
    expect(latin('not-a-charset')).toMatch(/^caf/);
  });

  it('copes with very nested, very long, incomplete and empty email', () => {
    let nested = part('text/plain', 'deep');
    for (let i = 0; i < 1000; i++) nested = { mimeType: 'multipart/mixed', parts: [nested] };
    expect(view(nested)).toMatchObject({ text: '', truncated: true });
    expect(view(part('text/plain', 'x'.repeat(300_000)))).toMatchObject({ truncated: true });
    expect(view({ mimeType: 'text/plain', body: { attachmentId: 'big' } })).toMatchObject({ text: '', truncated: true });
    expect(summarise({ id: 'a' })).toBeNull();
    expect(toThreadView({ id: 'a', messages: [{ id: 'm' }] }).messages[0]).toMatchObject({ from: '', date: null, text: '' });
    const many = { id: 'a', messages: Array.from({ length: 60 }, (_, i) => message(`m${i}`, 'x', 'S', part('text/plain', `${i}`))) };
    expect(toThreadView(many)).toMatchObject({ omittedMessages: 10 });
  });

  it('converts hostile HTML quickly and without crashing', () => {
    const started = Date.now();
    for (const s of ['<', '<a', '<a ', '<script>', '<style', '<!--', '<a href="', "<a href='x ", '&#x1', '&lt;a', '<a href="https://x">y', '</td', ' \n'])
      for (const convert of [htmlToText, emailHtmlToText]) convert(s.repeat(200_000));
    expect(Date.now() - started).toBeLessThan(5000);
    expect(decodeEntities('&#9999999999;&#xFFFFFFFF;&#0;&#65;')).toBe('&#9999999999;&#xFFFFFFFF;&#0;A');
    expect(htmlToText('a\0b')).toBe('ab');
  });
});
