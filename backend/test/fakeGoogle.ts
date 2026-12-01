/** A fake Google sign-in and Gmail API with made-up email, for tests and the demo. Nothing here contacts Google. */
import { createHash, randomBytes } from 'node:crypto';
import type { GmailMessage, GmailPart, GmailThread } from '../src/gmail/google.js';
import type { Fetcher } from '../src/providers/index.js';

export const READONLY = 'https://www.googleapis.com/auth/gmail.readonly';
export const SEND = 'https://www.googleapis.com/auth/gmail.send';
export const CLIENT = { clientId: 'fake-client-id', clientSecret: 'fake-client-secret' };
export const TOKEN_KEY = 'ab'.repeat(32);

const b64 = (s: string | Buffer) => Buffer.from(s as string).toString('base64url');
export const part = (mimeType: string, content: string | Buffer, extra: Partial<GmailPart> = {}): GmailPart => ({
  mimeType,
  body: { data: b64(content) },
  ...extra,
});

let clock = Date.UTC(2026, 10, 30, 9);
export function message(id: string, from: string, subject: string, payload: GmailPart, labelIds: string[] = []): GmailMessage {
  clock += 3_600_000;
  const headers = [
    { name: 'From', value: from },
    { name: 'To', value: 'candidate@example.com' },
    { name: 'Subject', value: subject },
    { name: 'Message-ID', value: `<${id}@mail.example>` },
    ...(payload.headers ?? []),
  ];
  return { id, labelIds, internalDate: String(clock), payload: { ...payload, headers } };
}

export interface FakeAccount {
  email: string;
  labels: { id: string; name: string; type: string }[];
  /** In list order, with the IDs of the labels each one has. */
  threads: { thread: GmailThread; labels: string[] }[];
}

export class FakeGoogle {
  /** The account that approves the next sign-in. */
  user: FakeAccount;
  /** The permissions the user allows, from those the app asks for. */
  scopes = [READONLY, SEND];
  /** Emails accepted for sending, decoded. Nothing is really sent. */
  sent: { user: FakeAccount; threadId: string; email: string }[] = [];
  /** Runs after an email is accepted but before the app is told. It can throw, or return a different response. */
  afterSend: (() => Promise<Response | void> | Response | void) | null = null;
  /** Set this to put sent emails in a different conversation. */
  sendToThread: string | null = null;
  giveRefreshToken = true;
  revokeWorks = true;
  /** Runs before every request. It can wait, throw (like a network error) or return a response to use instead. */
  before: ((url: URL) => Promise<Response | void> | Response | void) | null = null;
  calls: string[] = [];
  private codes = new Map<string, { user: FakeAccount; scopes: string[]; challenge: string; redirectUri: string }>();
  readonly refreshTokens = new Map<string, FakeAccount>();
  readonly accessTokens = new Map<string, FakeAccount>();
  /** What each token allows. */
  private allowed = new Map<string, string[]>();

  constructor(user: FakeAccount) {
    this.user = user;
  }

  /** What Google's permission page does once the user approves. Returns the address it sends them back to. */
  approve(authUrl: string): URL {
    const p = new URL(authUrl).searchParams;
    if (p.get('client_id') !== CLIENT.clientId || p.get('response_type') !== 'code' || ![READONLY, `${READONLY} ${SEND}`].includes(p.get('scope') ?? ''))
      throw new Error('Unexpected sign-in request');
    if (p.get('code_challenge_method') !== 'S256' || !p.get('code_challenge') || !p.get('state')) throw new Error('Missing PKCE or state');
    const redirectUri = p.get('redirect_uri')!;
    const code = `code-${randomBytes(8).toString('hex')}`;
    const scopes = this.scopes.filter((s) => !s.includes('/gmail.') || p.get('scope')!.split(' ').includes(s));
    this.codes.set(code, { user: this.user, scopes, challenge: p.get('code_challenge')!, redirectUri });
    const back = new URL(redirectUri);
    back.search = new URLSearchParams({ state: p.get('state')!, code, scope: scopes.join(' ') }).toString();
    return back;
  }

  fetcher: Fetcher = async (input, init) => {
    const url = new URL(input);
    this.calls.push(`${init?.method ?? 'GET'} ${url.pathname}`);
    const override = await this.before?.(url);
    if (override) return override;
    if (url.href === 'https://oauth2.googleapis.com/token') return this.token(new URLSearchParams(String(init?.body)));
    if (url.href === 'https://oauth2.googleapis.com/revoke') return this.revoke(new URLSearchParams(String(init?.body)));
    if (url.origin === 'https://gmail.googleapis.com' && (init?.method ?? 'GET') === 'GET') {
      const user = this.accessTokens.get((new Headers(init?.headers).get('authorization') ?? '').replace('Bearer ', ''));
      return user ? this.gmail(user, url) : Response.json({ error: { code: 401 } }, { status: 401 });
    }
    if (url.href === 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send' && init?.method === 'POST') return this.send(init);
    throw new Error(`The app called something it shouldn't: ${init?.method ?? 'GET'} ${url.origin}${url.pathname}`);
  };

  private token(p: URLSearchParams): Response {
    if (p.get('client_id') !== CLIENT.clientId || p.get('client_secret') !== CLIENT.clientSecret)
      return Response.json({ error: 'invalid_client' }, { status: 401 });
    let user: FakeAccount | undefined;
    let refresh_token: string | undefined;
    let scopes: string[] = [];
    if (p.get('grant_type') === 'authorization_code') {
      const saved = this.codes.get(p.get('code') ?? '');
      this.codes.delete(p.get('code') ?? '');
      const challenge = createHash('sha256').update(p.get('code_verifier') ?? '').digest('base64url');
      if (saved && saved.challenge === challenge && saved.redirectUri === p.get('redirect_uri')) ({ user, scopes } = saved);
      if (user && this.giveRefreshToken) {
        refresh_token = `refresh-${randomBytes(8).toString('hex')}`;
        this.refreshTokens.set(refresh_token, user);
        this.allowed.set(refresh_token, scopes);
      }
    } else {
      user = this.refreshTokens.get(p.get('refresh_token') ?? '');
      scopes = this.allowed.get(p.get('refresh_token') ?? '') ?? [];
    }
    if (!user) return Response.json({ error: 'invalid_grant' }, { status: 400 });
    const access_token = `access-${randomBytes(8).toString('hex')}`;
    this.accessTokens.set(access_token, user);
    this.allowed.set(access_token, scopes);
    return Response.json({ access_token, refresh_token, expires_in: 3600, scope: scopes.join(' '), token_type: 'Bearer' });
  }

  /** Like the real one, this ends every token for that account. */
  private revoke(p: URLSearchParams): Response {
    const user = this.refreshTokens.get(p.get('token') ?? '') ?? this.accessTokens.get(p.get('token') ?? '');
    if (!this.revokeWorks || !user) return Response.json({ error: 'invalid_token' }, { status: 400 });
    this.endAccess(user);
    return Response.json({});
  }

  /** Accepts an email if the token allows sending, and adds it to the conversation like Gmail does. */
  private async send(init: RequestInit): Promise<Response> {
    const token = (new Headers(init.headers).get('authorization') ?? '').replace('Bearer ', '');
    const user = this.accessTokens.get(token);
    if (!user) return Response.json({ error: { code: 401 } }, { status: 401 });
    if (!this.allowed.get(token)?.includes(SEND))
      return Response.json({ error: { code: 403, errors: [{ reason: 'insufficientPermissions' }] } }, { status: 403 });
    const { raw, threadId } = JSON.parse(String(init.body)) as { raw: string; threadId: string };
    const email = Buffer.from(raw, 'base64url').toString();
    const [head, body] = email.split('\r\n\r\n');
    const headers = head.replace(/\r\n /g, ' ').split('\r\n').map((line) => {
      const i = line.indexOf(': ');
      return { name: line.slice(0, i), value: line.slice(i + 2) };
    });
    this.sent.push({ user, threadId, email });
    const id = randomBytes(8).toString('hex');
    const saved: GmailMessage = {
      id,
      labelIds: ['SENT'],
      internalDate: String(Date.now()),
      payload: { mimeType: 'text/plain', headers, body: { data: b64(Buffer.from(body, 'base64')) } },
    };
    const target = this.sendToThread ?? threadId;
    const existing = user.threads.find((t) => t.thread.id === target);
    if (existing) existing.thread.messages?.push(saved);
    else user.threads.unshift({ labels: [], thread: { id: target, messages: [saved] } });
    return (await this.afterSend?.()) ?? Response.json({ id, threadId: target, labelIds: ['SENT'] });
  }

  endAccess(user: FakeAccount) {
    for (const tokens of [this.refreshTokens, this.accessTokens]) for (const [t, u] of tokens) if (u === user) tokens.delete(t);
  }

  private gmail(user: FakeAccount, url: URL): Response {
    const path = url.pathname.replace('/gmail/v1/users/me', '');
    const p = url.searchParams;
    if (path === '/profile') return Response.json({ emailAddress: user.email });
    if (path === '/labels') return Response.json({ labels: user.labels });
    if (path === '/threads') {
      const q = p.get('q')?.toLowerCase();
      const label = p.get('labelIds');
      const matches = user.threads.filter(({ thread, labels }) =>
        q ? JSON.stringify(thread.messages?.map((m) => m.payload?.headers)).toLowerCase().includes(q) : labels.includes(label ?? ''),
      );
      const start = Number(p.get('pageToken') ?? 0);
      const end = start + Number(p.get('maxResults'));
      return Response.json({
        threads: matches.slice(start, end).map(({ thread }) => ({ id: thread.id })),
        ...(end < matches.length ? { nextPageToken: String(end) } : {}),
      });
    }
    const found = user.threads.find(({ thread }) => `/threads/${thread.id}` === path)?.thread;
    if (!found) return Response.json({ error: { code: 404 } }, { status: 404 });
    if (p.get('format') === 'full') return Response.json(found);
    // metadata: only the requested headers, and no content
    const wanted = p.getAll('metadataHeaders').map((h) => h.toLowerCase());
    return Response.json({
      ...found,
      messages: found.messages?.map((m) => ({
        ...m,
        payload: { headers: m.payload?.headers?.filter((h) => wanted.includes((h.name ?? '').toLowerCase())) },
      })),
    });
  }
}

/** A second made-up mailbox with 18 newer emails, so it needs two pages. */
export function busyAccount(email: string): FakeAccount {
  const threads = Array.from({ length: 18 }, (_, i) => ({
    labels: ['Label_9'],
    // The first one uses the same conversation ID as an email in sampleAccount().
    thread: { id: i === 0 ? '18c0000000000001' : `19d${String(i).padStart(13, '0')}`, messages: [message(`19d${i}`, 'Initech Careers <careers@initech.example>', `Application update ${i + 1}`, part('text/plain', `This is update number ${i + 1}.`))] },
  }));
  return {
    email,
    labels: [
      { id: 'INBOX', name: 'INBOX', type: 'system' },
      { id: 'Label_8', name: 'Jobs', type: 'user' },
      { id: 'Label_9', name: 'Applications', type: 'user' },
    ],
    threads: threads.reverse(), // newest first, like Gmail
  };
}

/** A made-up mailbox with job emails, an unrelated email and one that tries various tricks. */
export function sampleAccount(email = 'candidate@example.com'): FakeAccount {
  return {
    email,
    labels: [
      { id: 'INBOX', name: 'INBOX', type: 'system' },
      { id: 'Label_1', name: 'Jobs', type: 'user' },
      { id: 'Label_2', name: 'Receipts', type: 'user' },
    ],
    threads: [
      {
        labels: ['INBOX', 'Label_1'],
        thread: {
          id: '18c0000000000001',
          messages: [
            message('18c0000000000001', 'Asha Rao <asha@acmepay.example>', 'Interview for Backend Engineer', part('text/plain', 'Hi,\n\nAre you free for a call on Friday?\n\nAsha')),
            message('18c0000000000011', 'candidate@example.com', 'Re: Interview for Backend Engineer', part('text/plain', 'Yes, any time after 2 pm works for me.'), ['SENT']),
            message('18c0000000000012', 'candidate@example.com', 'Re: Interview for Backend Engineer', part('text/plain', 'UNSENT DRAFT'), ['DRAFT']),
            message(
              '18c0000000000013',
              'Asha Rao <asha@acmepay.example>',
              'Re: Interview for Backend Engineer',
              {
                mimeType: 'multipart/mixed',
                parts: [
                  part('text/html', '<p>Great! Please <a href="https://calendar.example/book?id=1">choose a time</a>.</p><p>Asha &amp; team</p>'),
                  { mimeType: 'application/pdf', filename: 'Job description.pdf', body: { attachmentId: 'a1', size: 1234 } },
                ],
              },
              ['UNREAD'],
            ),
          ],
        },
      },
      {
        labels: ['INBOX', 'Label_1'],
        thread: {
          id: '18c0000000000002',
          messages: [
            message(
              '18c0000000000002',
              'Globex ‮elpoeP‬ <jobs@globex.example>',
              'Tricky email <img src=x onerror=alert(1)>',
              part(
                'text/html',
                '<head><title>hidden title</title></head><style>p{color:red}</style><script>window.hacked = true</script>' +
                  '<img src="https://tracker.example/pixel.gif"><p>Sign in at <a href="https://evil.example/login">https://google.com</a></p>' +
                  '<a href="javascript:alert(1)">Click here</a><p>5 < 6 &#9999999999; &lt;b&gt;not bold&lt;/b&gt;</p>',
                { headers: [{ name: 'Reply-To', value: 'Globex <no-reply@globex-careers.example>' }] },
              ),
            ),
          ],
        },
      },
      {
        labels: ['INBOX', 'Label_2'],
        thread: {
          id: '18c0000000000003',
          messages: [message('18c0000000000003', 'Shop <orders@shop.example>', 'Your receipt', part('text/plain', 'Thanks for your order.'))],
        },
      },
    ],
  };
}
