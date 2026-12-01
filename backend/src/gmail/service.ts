import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Db } from '../db.js';
import type { Fetcher } from '../providers/index.js';
import { HttpError } from '../routes/util.js';
import { decrypt, encrypt, isValidKey } from './crypto.js';
import { AUTH_URL, GoogleClient, GoogleError, SCOPE, SEND_SCOPE } from './google.js';
import { summarise, toThreadView, type ThreadSummary, type ThreadView } from './message.js';

export interface GmailConfig {
  clientId: string;
  clientSecret: string;
  /** 64 hex characters (32 bytes), kept outside the database. */
  tokenKey: string;
  /** The app's exact address, e.g. http://localhost:8080. Google sends the user back here. */
  publicUrl: string;
  timeoutMs?: number;
  /** For tests only. */
  fetcher?: Fetcher;
  authUrl?: string;
}

const ATTEMPT_MS = 10 * 60_000;
const PAGE_SIZE = 15; // each conversation uses 40 units of Gmail's limit of 6,000 per minute for each account
const PARALLEL = 4;
const RECONNECT = 'This Gmail account needs to be reconnected.';

const sha256 = (s: string) => createHash('sha256').update(s).digest();
const randomToken = () => randomBytes(32).toString('base64url');

interface Account {
  id: number;
  hash: string;
  stored: string;
  label: string;
  needsReconnect: boolean;
  /** Whether Google allowed sending for this connection. */
  canSend: boolean;
  /** null if it can't be decrypted, e.g. because the key changed */
  secret: { refreshToken: string; email: string } | null;
}
export type UsableAccount = Account & { secret: NonNullable<Account['secret']> };

/**
 * One account's access token, kept only in memory. Reconnecting or disconnecting the account replaces this object.
 * Work that started earlier still holds the old one, so it can't change the new one and its result is thrown away.
 */
interface Connection {
  access: { token: string; expiresAt: number } | null;
  refreshing: Promise<string> | null;
}

/** Runs `fn` on every item, a few at a time, keeping the order. */
async function mapLimited<T, R>(items: T[], fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, items.length) }, worker));
  return results;
}

export class GmailService {
  readonly redirectUri: string;
  readonly google: GoogleClient;
  /** Pending sign-ins, one per login session. Each can be used once and expires after 10 minutes. */
  private attempts = new Map<string, { stateHash: Buffer; verifier: string; scopes: string[]; expiresAt: number }>();
  /** By account ID. An ID always means the same Google account, so tokens can't be mixed up between accounts. */
  private connections = new Map<number, Connection>();
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private db: Db,
    private config: GmailConfig,
  ) {
    this.redirectUri = `${new URL(config.publicUrl).origin}/oauth/callback`;
    this.google = new GoogleClient({ ...config, timeoutMs: config.timeoutMs ?? 20_000 });
  }

  /** Names of the settings that are missing or invalid. Never their values. */
  missingSettings(): string[] {
    const missing: string[] = [];
    if (!this.config.clientId) missing.push('GOOGLE_CLIENT_ID');
    if (!this.config.clientSecret) missing.push('GOOGLE_CLIENT_SECRET');
    if (!isValidKey(this.config.tokenKey)) missing.push('GMAIL_TOKEN_KEY');
    return missing;
  }

  // --- accounts ----------------------------------------------------------------

  private async accounts(id?: number): Promise<Account[]> {
    const { rows } = await this.db.query('SELECT * FROM gmail_accounts WHERE $1::int IS NULL OR id = $1 ORDER BY id', [id ?? null]);
    return rows.map((row) => {
      let secret: Account['secret'] = null;
      try {
        secret = JSON.parse(decrypt(row.token_enc, this.config.tokenKey));
      } catch {
        /* wrong or missing key, or changed data */
      }
      return {
        id: row.id,
        hash: row.account_hash,
        stored: row.token_enc,
        label: row.label,
        needsReconnect: row.needs_reconnect || !secret,
        canSend: row.can_send,
        secret,
      };
    });
  }

  async status() {
    const missing = this.missingSettings();
    return {
      missing,
      redirectUri: this.redirectUri,
      accounts: (await this.accounts()).map((a) => ({
        id: a.id,
        email: a.secret?.email ?? null,
        label: a.label,
        connected: !a.needsReconnect && !missing.length,
        needsReconnect: a.needsReconnect,
        canSend: a.canSend,
      })),
    };
  }

  /** The account, if it can be used to read email. Otherwise throws an error that explains why. */
  async usableAccount(id: number): Promise<UsableAccount> {
    const [account] = await this.accounts(id);
    if (!account) throw new HttpError(404, 'This Gmail account is not connected');
    if (this.missingSettings().length) throw new HttpError(409, 'Gmail is not set up');
    if (account.needsReconnect || !account.secret) throw new HttpError(409, RECONNECT);
    return { ...account, secret: account.secret };
  }

  async setLabel(id: number, label: string): Promise<void> {
    const { rowCount } = await this.db.query('UPDATE gmail_accounts SET label = $2 WHERE id = $1', [id, label]);
    if (!rowCount) throw new HttpError(404, 'This Gmail account is not connected');
  }

  /** Google said this connection can't send. A newer connection is never changed by mistake. */
  async sendingRefused(account: UsableAccount): Promise<void> {
    await this.db.query('UPDATE gmail_accounts SET can_send = FALSE WHERE id = $1 AND token_enc = $2', [account.id, account.stored]);
  }

  /** Connecting and disconnecting run one at a time, so they can't undo each other halfway through. */
  private oneAtATime<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn);
    this.queue = run.catch(() => {});
    return run;
  }

  // --- connecting --------------------------------------------------------------

  /**
   * Starts a sign-in for this login session and returns the Google page to open. Used to add and to reconnect
   * accounts. It asks for permission to send only if `replies` is true.
   */
  startConnect(sessionId: string, openedAt: string, replies: boolean): string {
    const missing = this.missingSettings();
    if (missing.length) throw new HttpError(409, `Add these settings first: ${missing.join(', ')}`);
    const origin = new URL(this.redirectUri).origin;
    // Login cookies are separate for localhost and 127.0.0.1, so you must come back to the address you started from.
    if (openedAt !== origin) throw new HttpError(409, `Open the app at ${origin} to connect Gmail`);

    const now = Date.now();
    for (const [key, a] of this.attempts) if (a.expiresAt <= now) this.attempts.delete(key);
    const state = randomToken();
    const verifier = randomToken();
    const scopes = replies ? [SCOPE, SEND_SCOPE] : [SCOPE];
    this.attempts.set(sessionId, { stateHash: sha256(state), verifier, scopes, expiresAt: now + ATTEMPT_MS });

    const url = new URL(this.config.authUrl ?? AUTH_URL);
    url.search = new URLSearchParams({
      client_id: this.config.clientId,
      redirect_uri: this.redirectUri,
      response_type: 'code',
      scope: scopes.join(' '),
      access_type: 'offline', // asks for a refresh token
      prompt: 'select_account consent', // always ask which account to use
      state,
      code_challenge: sha256(verifier).toString('base64url'),
      code_challenge_method: 'S256',
    }).toString();
    return url.toString();
  }

  /**
   * Finishes a sign-in. It must have been started from the same login session, and each one works only once.
   * Choosing a new account adds it. Choosing a saved one reconnects it, keeping its ID, label and links. Replies are
   * on only if they were asked for and Google allowed them this time. If not, the account is still saved as read-only.
   */
  finishConnect(
    sessionId: string,
    state: string,
    code: string,
  ): Promise<{ id: number; email: string; added: boolean; canSend: boolean; repliesRefused: boolean }> {
    return this.oneAtATime(async () => {
      const attempt = this.attempts.get(sessionId);
      this.attempts.delete(sessionId);
      if (!attempt || attempt.expiresAt <= Date.now() || !timingSafeEqual(attempt.stateHash, sha256(state)))
        throw new HttpError(400, 'This Gmail sign-in has expired or was not started here. Please try again.');

      const tokens = await this.safely(() => this.google.exchangeCode(code, attempt.verifier, this.redirectUri));
      // Google lets people untick permissions, so check what was actually granted. Without this one, the new
      // tokens can't read email. They aren't cancelled, because that could end a working connection (see cleanUp).
      if (!tokens.scopes.includes(SCOPE)) throw new HttpError(400, 'Gmail read access was not allowed. Try again and allow it.');

      const asked = attempt.scopes.includes(SEND_SCOPE);
      const canSend = asked && tokens.scopes.includes(SEND_SCOPE);

      let hash: string | null = null;
      try {
        const email = await this.safely(() => this.google.emailAddress(tokens.accessToken));
        hash = sha256(email.toLowerCase()).toString('hex');
        if (!tokens.refreshToken) throw new HttpError(502, 'Google did not return a lasting connection. Please try again.');
        const { rows } = await this.db.query(
          `INSERT INTO gmail_accounts (account_hash, token_enc, can_send) VALUES ($1, $2, $3)
           ON CONFLICT (account_hash) DO UPDATE SET token_enc = $2, can_send = $3, needs_reconnect = FALSE, connected_at = now()
           RETURNING id, (xmax = 0) AS added`,
          [hash, encrypt(JSON.stringify({ refreshToken: tokens.refreshToken, email }), this.config.tokenKey), canSend],
        );
        this.connections.delete(rows[0].id); // after saving, so work that used the old connection is thrown away
        return { id: rows[0].id, email, added: rows[0].added, canSend, repliesRefused: asked && !canSend };
      } catch (err) {
        await this.cleanUp(tokens.refreshToken ?? tokens.accessToken, hash);
        throw err;
      }
    });
  }

  /**
   * Cancels access from a failed sign-in, but only if it can't belong to a saved account. Cancelling any one of an
   * account's tokens can end all of this app's access to that account, including a connection that works.
   */
  private async cleanUp(token: string, hash: string | null): Promise<void> {
    try {
      const { rowCount } = await this.db.query('SELECT 1 FROM gmail_accounts WHERE $1::text IS NULL OR account_hash = $1 LIMIT 1', [hash]);
      if (!rowCount) await this.google.revoke(token);
    } catch {
      /* can't tell which accounts are saved, so leave access alone */
    }
  }

  /** Always deletes the saved connection. Returns whether Google also confirmed that access was removed. */
  disconnect(id: number): Promise<{ revoked: boolean }> {
    return this.oneAtATime(async () => {
      const [account] = await this.accounts(id);
      if (!account) throw new HttpError(404, 'This Gmail account is not connected');
      await this.db.query('DELETE FROM gmail_accounts WHERE id = $1', [id]);
      this.connections.delete(id); // after deleting, for the same reason as in finishConnect
      return { revoked: !!account.secret && (await this.google.revoke(account.secret.refreshToken)) };
    });
  }

  // --- calling Gmail -----------------------------------------------------------

  /** Turns Google errors into clear responses. Not 401: the dashboard treats that as being logged out of this app. */
  private async safely<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (!(err instanceof GoogleError)) throw err;
      const status = { unauthorized: 409, invalid_grant: 409, not_found: 404, rate_limited: 503, setup: 502, unavailable: 502, no_permission: 409, rejected: 409 }[err.kind];
      throw new HttpError(status, err.message);
    }
  }

  private accessToken(connection: Connection, refreshToken: string): Promise<string> {
    if (connection.access && connection.access.expiresAt > Date.now() + 60_000) return Promise.resolve(connection.access.token);
    if (connection.refreshing) return connection.refreshing; // simultaneous requests share one refresh

    const run = this.google.refresh(refreshToken).then((tokens) => {
      connection.access = { token: tokens.accessToken, expiresAt: Date.now() + tokens.expiresInSeconds * 1000 };
      return tokens.accessToken;
    });
    const done = () => {
      connection.refreshing = null;
    };
    run.then(done, done);
    connection.refreshing = run;
    return run;
  }

  /** Calls Gmail for one account. If Google has ended access, only that account is marked as needing to be reconnected. */
  async call<T>(id: number, fn: (accessToken: string, account: UsableAccount) => Promise<T>): Promise<T> {
    // Get the connection before reading the account. If the account changes in between, the check at the end catches it.
    let connection = this.connections.get(id);
    if (!connection) {
      connection = { access: null, refreshing: null };
      this.connections.set(id, connection);
    }
    const current = connection;
    let account: UsableAccount;
    try {
      account = await this.usableAccount(id);
    } catch (err) {
      if (this.connections.get(id) === current) this.connections.delete(id); // don't keep entries for accounts that can't be used
      throw err;
    }

    const attempt = async () => {
      const token = await this.accessToken(current, account.secret.refreshToken);
      try {
        return await fn(token, account);
      } catch (err) {
        if (err instanceof GoogleError && err.kind === 'unauthorized' && current.access?.token === token) current.access = null;
        throw err;
      }
    };
    let result: T;
    try {
      try {
        result = await attempt();
      } catch (err) {
        if (!(err instanceof GoogleError && err.kind === 'unauthorized')) throw err;
        result = await attempt(); // the access token may have just ended: try once with a new one
      }
    } catch (err) {
      if (err instanceof GoogleError && (err.kind === 'unauthorized' || err.kind === 'invalid_grant')) {
        // Matching the stored token means a newer connection is never marked by mistake.
        await this.db.query('UPDATE gmail_accounts SET needs_reconnect = TRUE WHERE id = $1 AND token_enc = $2', [id, account.stored]);
        throw new HttpError(409, RECONNECT);
      }
      return this.safely(() => Promise.reject(err));
    }
    // Never show email from an account that was disconnected or reconnected in the meantime.
    if (this.connections.get(id) !== current) throw new HttpError(409, 'This Gmail connection changed. Please try again.');
    return result;
  }

  // --- reading -----------------------------------------------------------------

  /** The labels the user created, sorted by name. Gmail's own labels, such as Inbox, aren't included. */
  async userLabels(id: number): Promise<string[]> {
    const labels = await this.call(id, (token) => this.google.labels(token));
    return labels.filter((l) => l.type === 'user').map((l) => l.name).sort((a, b) => a.localeCompare(b));
  }

  /** Conversations with the account's label or, if `q` is given, matching that search across all its mail except spam and bin. */
  list(id: number, q: string | undefined, pageToken: string | undefined) {
    return this.call(id, async (token, account) => {
      let by: { labelId: string } | { q: string };
      if (q) by = { q };
      else {
        const wanted = account.label.toLowerCase();
        const label = (await this.google.labels(token)).find((l) => l.type === 'user' && l.name.toLowerCase() === wanted);
        if (!label) return { labelFound: false, threads: [] as ThreadSummary[], nextPageToken: null };
        by = { labelId: label.id };
      }
      const { ids, nextPageToken } = await this.google.listThreads(token, by, PAGE_SIZE, pageToken);
      return { labelFound: true, threads: await this.summaries(token, ids), nextPageToken };
    });
  }

  /** Summaries in the same order, leaving out conversations that are no longer in Gmail. */
  private async summaries(token: string, threadIds: string[]): Promise<ThreadSummary[]> {
    const found = await mapLimited(threadIds, async (threadId) => {
      try {
        return summarise(await this.google.thread(token, threadId, 'metadata'));
      } catch (err) {
        if (err instanceof GoogleError && err.kind === 'not_found') return null;
        throw err;
      }
    });
    return found.filter((t): t is ThreadSummary => t !== null);
  }

  summariesOf(id: number, threadIds: string[]): Promise<ThreadSummary[]> {
    return this.call(id, (token) => this.summaries(token, threadIds));
  }

  read(id: number, threadId: string): Promise<ThreadView> {
    return this.call(id, async (token) => toThreadView(await this.google.thread(token, threadId, 'full')));
  }
}
