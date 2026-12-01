/**
 * Runs the app with a fake Google sign-in and made-up email, so you can try the inbox without a Google account.
 * Replies are never really sent. To try an unclear result, include the words "drop connection" in a reply.
 * It uses the temporary database from docker-compose.test.yml and never touches your real data or contacts Google.
 * Run it with `npm run demo:gmail`, then open http://127.0.0.1:8082. Everything is reset each time it starts.
 */
import http from 'node:http';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { createApp } from '../src/app.js';
import { createPool, migrate } from '../src/db.js';
import { ensureSeeded } from '../src/profile.js';
import { busyAccount, CLIENT, FakeGoogle, sampleAccount, TOKEN_KEY } from './fakeGoogle.js';

const SERVER = 'postgres://test:test-only@127.0.0.1:5434'; // only ever the temporary database
const file = (p: string) => fileURLToPath(new URL(p, import.meta.url));

const admin = new pg.Client(`${SERVER}/jobsearch_dev`);
await admin.connect();
await admin.query('DROP DATABASE IF EXISTS jobsearch_gmail_demo WITH (FORCE)');
await admin.query('CREATE DATABASE jobsearch_gmail_demo');
await admin.end();

const db = createPool(`${SERVER}/jobsearch_gmail_demo`);
const dataDir = mkdtempSync(path.join(os.tmpdir(), 'jobsearch-demo-'));
await migrate(db, file('../migrations'));
await ensureSeeded(db, dataDir);
await db.query(
  `INSERT INTO jobs (provider, board_token, external_id, company, title, location, apply_url, posting_url)
   VALUES ('manual', 'manual', 'demo', 'AcmePay (demo)', 'Backend Engineer', 'Bengaluru', 'https://example.com', 'https://example.com')`,
);

// The demo app is on 127.0.0.1, not localhost: cookies are shared across ports, so on localhost logging in to the
// demo would log you out of the real app. The fake permission page is on localhost. Browsers treat the two as
// different sites, as they would Google, so the demo also tests coming back to the app from another site.
const users = [sampleAccount('personal@example.com'), busyAccount('career@example.com')];
const google = new FakeGoogle(users[0]);
google.afterSend = () => {
  const { email } = google.sent[google.sent.length - 1];
  const text = Buffer.from(email.split('\r\n\r\n')[1], 'base64').toString();
  if (text.includes('drop connection')) throw new Error('Pretend the connection dropped after sending');
};
http
  .createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost:8083');
    const user = users[Number(/^\/allow\/(\d)$/.exec(url.pathname)?.[1] ?? NaN)];
    if (!user && url.pathname !== '/cancel') {
      const link = (to: string) => `${to}${url.search}`.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(
        `<!doctype html><title>Demo sign-in</title><h1>Demo sign-in (not Google)</h1><p>The demo is asking to ${url.searchParams.get('scope')?.includes('gmail.send') ? '<b>read and send</b>' : '<b>only read</b>'} made-up email. Choose a mailbox:</p>
         ${users.map((u, i) => `<p><a id="allow${i}" href="${link(`/allow/${i}`)}">Allow ${u.email}</a></p>`).join('')}
         <p><a id="cancel" href="${link('/cancel')}">Cancel</a></p>`,
      );
      return;
    }
    let back: URL;
    if (user) {
      google.user = user;
      back = google.approve(url.href);
    } else {
      back = new URL('http://127.0.0.1:8082/oauth/callback');
      back.search = new URLSearchParams({ error: 'access_denied', state: url.searchParams.get('state') ?? '' }).toString();
    }
    res.writeHead(302, { Location: back.href }).end();
  })
  .listen(8083, '127.0.0.1');

createApp({
  db,
  sync: { db, timeoutMs: 1000, fetcher: () => Promise.reject(new Error('The demo does not sync jobs')) },
  dataDir,
  defaultIntervalMinutes: 10,
  publicDir: file('../../frontend/dist'),
  gmail: {
    ...CLIENT,
    tokenKey: TOKEN_KEY,
    publicUrl: 'http://127.0.0.1:8082',
    authUrl: 'http://localhost:8083/',
    fetcher: google.fetcher,
  },
}).listen(8082, '127.0.0.1', () => console.log('Gmail demo with made-up email: http://127.0.0.1:8082'));
