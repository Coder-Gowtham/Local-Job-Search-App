import { randomUUID } from 'node:crypto';
import type { Db } from '../db.js';
import { HttpError } from '../routes/util.js';
import { GoogleError, type GmailThread } from './google.js';
import { cleanText, visible } from './message.js';
import { buildReply, CannotReply, ORIGINAL_HEADERS, rawHeaders, REPLY_ID_HEADER, replyEnvelope, type Envelope } from './reply.js';
import type { GmailService } from './service.js';

const REVIEW_MS = 10 * 60_000;
/** How long to wait before accepting that an unconfirmed reply wasn't sent, in case it's only delayed. */
const SETTLE_WAIT_MS = 2 * 60_000;

const NO_PERMISSION = 'Replies are turned off for this account. Turn them on under Manage accounts.';
const UNCONFIRMED = "An earlier reply in this conversation hasn't been confirmed yet. Check that one first.";
const CHANGED = 'This conversation has changed since you opened it. Read the latest messages, then review your reply again.';

/**
 * What you approved. It's kept only in memory, so the recipient and text are never saved in the database. Sending
 * uses exactly this, not anything the browser sends with the approval.
 */
interface Review {
  id: string;
  accountId: number;
  threadId: string;
  seen: string; // the messages in the conversation when it was reviewed
  sendsBefore: number;
  raw: string;
  expiresAt: number;
}

export type ReplyState = 'none' | 'sending' | 'pending' | 'sent' | 'not_sent';

const messagesIn = (thread: GmailThread) => visible(thread).map((m) => m.id).join(' ');

/**
 * Sends a reply only after it has been reviewed. Gmail has no protection against sending twice, so each review works
 * once, a send is never retried if it might have worked, and an unclear result blocks the conversation until it's settled.
 */
export class ReplyService {
  /** The latest review for each login session. */
  private reviews = new Map<string, Review>();
  /** Replies being sent now. Any other pending one has an unclear result, for example because the app restarted. */
  private sending = new Set<string>();
  /** How many sends have started in each conversation. A review made before the latest one can't be used. */
  private sends = new Map<string, number>();

  constructor(
    private db: Db,
    private gmail: GmailService,
  ) {}

  /** Returns exactly what would be sent, for the user to check. Sends nothing. */
  async review(
    sessionId: string,
    accountId: number,
    threadId: string,
    input: { messageId: string; latestMessageId: string; text: string },
  ): Promise<Omit<Envelope, 'inReplyTo' | 'references'> & { id: string; text: string }> {
    const sendsBefore = this.sends.get(`${accountId}/${threadId}`) ?? 0; // before any waiting
    const text = Buffer.from(cleanText(input.text).trim()).toString(); // exactly what the recipient will get
    if (!text) throw new HttpError(400, 'Write a reply first');

    const { envelope, seen } = await this.gmail.call(accountId, async (token, account) => {
      if (!account.canSend) throw new HttpError(409, NO_PERMISSION);
      if (await this.pending(account.hash, threadId)) throw new HttpError(409, UNCONFIRMED);
      const thread = await this.gmail.google.thread(token, threadId, 'metadata', ORIGINAL_HEADERS);
      const messages = visible(thread);
      const original = messages.find((m) => m.id === input.messageId);
      if (!original || messages[messages.length - 1].id !== input.latestMessageId) throw new HttpError(409, CHANGED);
      try {
        return { envelope: replyEnvelope(original, account.secret.email), seen: messagesIn(thread) };
      } catch (err) {
        if (err instanceof CannotReply) throw new HttpError(409, err.message);
        throw err;
      }
    });

    const now = Date.now();
    for (const [key, r] of this.reviews) if (r.expiresAt <= now) this.reviews.delete(key);
    const id = randomUUID();
    this.reviews.set(sessionId, {
      id, accountId, threadId, seen, sendsBefore, raw: buildReply(id, envelope, text), expiresAt: now + REVIEW_MS,
    });
    const { from, to, subject, warnings } = envelope;
    return { id, from, to, subject, warnings, text };
  }

  /**
   * Sends a reviewed reply. 'pending' means it might have been sent. If this throws, use `state` to find out what
   * happened, because the error may have come before, during or after sending.
   */
  async send(sessionId: string, id: string): Promise<{ state: 'sent' | 'pending'; newConversation: boolean }> {
    const review = this.reviews.get(sessionId);
    if (!review || review.id !== id) throw new HttpError(409, 'This review has expired or was already used. Please review your reply again.');
    this.reviews.delete(sessionId); // each review works once, even if sending fails
    if (review.expiresAt <= Date.now()) throw new HttpError(409, 'This review has expired. Please review your reply again.');
    const key = `${review.accountId}/${review.threadId}`;
    const sends = this.sends.get(key) ?? 0;
    if (sends !== review.sendsBefore) throw new HttpError(409, CHANGED);
    // Nothing above waits, so two requests can't both get this far with the same or an older review.
    this.sends.set(key, sends + 1);
    this.sending.add(id);
    try {
      return await this.sendNow(review);
    } finally {
      this.sending.delete(id);
    }
  }

  private async sendNow({ id, accountId, threadId, seen, raw }: Review): Promise<{ state: 'sent' | 'pending'; newConversation: boolean }> {
    const { hash } = await this.gmail.usableAccount(accountId);
    // Saved before contacting Google, so a crash partway through can't be mistaken for "never sent".
    await this.db.query('INSERT INTO gmail_replies (id, account_hash, thread_id) VALUES ($1, $2, $3)', [id, hash, threadId]).catch((err) => {
      throw err.code === '23505' ? new HttpError(409, UNCONFIRMED) : err;
    });

    const { google } = this.gmail;
    const result: { maybeSent: boolean; threadId: string | null } = { maybeSent: false, threadId: null };
    try {
      await this.gmail.call(accountId, async (token, account) => {
        if (!account.canSend) throw new HttpError(409, NO_PERMISSION);
        if (messagesIn(await google.thread(token, threadId, 'metadata')) !== seen) throw new HttpError(409, CHANGED);
        result.maybeSent = true;
        try {
          result.threadId = await google.send(token, threadId, raw);
        } catch (err) {
          // Only a clear refusal from Google proves that nothing was sent. That also makes it safe for `call` to
          // try again with a new access token if Google refused the old one.
          if (err instanceof GoogleError && err.kind !== 'unavailable') result.maybeSent = false;
          if (err instanceof GoogleError && err.kind === 'no_permission') await this.gmail.sendingRefused(account);
          throw err;
        }
      });
    } catch (err) {
      // `call` can also fail after Google accepted the reply, for example if the account was disconnected meanwhile.
      if (result.threadId === null) {
        if (result.maybeSent) return { state: 'pending', newConversation: false };
        await this.settle(id, 'not_sent', 'google');
        throw err;
      }
    }
    // If saving this fails, the reply stays pending, and checking Gmail can still find it.
    await this.settle(id, 'sent', 'google').catch(() => console.error('Could not record that a reply was sent'));
    return { state: 'sent', newConversation: result.threadId !== threadId };
  }

  private async settle(id: string, state: 'sent' | 'not_sent', by: 'google' | 'user'): Promise<void> {
    await this.db.query(
      `UPDATE gmail_replies SET state = $2, settled_by = $3, settled_at = now() WHERE id = $1 AND state = 'pending'`,
      [id, state, by],
    );
  }

  /** What happened to a reply. 'none' means that sending never started. */
  async state(id: string): Promise<ReplyState> {
    if (this.sending.has(id)) return 'sending';
    const { rows } = await this.db.query('SELECT state FROM gmail_replies WHERE id = $1', [id]);
    // Check again: it may have started while the database was being read.
    return this.sending.has(id) ? 'sending' : (rows[0]?.state ?? 'none');
  }

  /** The reply that stops anything else being sent in this conversation, if there is one. */
  async pending(hash: string, threadId: string): Promise<{ id: string; startedAt: string; sending: boolean } | null> {
    const { rows } = await this.db.query(
      `SELECT id, started_at FROM gmail_replies WHERE account_hash = $1 AND thread_id = $2 AND state = 'pending'`,
      [hash, threadId],
    );
    return rows[0] ? { id: rows[0].id, startedAt: rows[0].started_at, sending: this.sending.has(rows[0].id) } : null;
  }

  private async unclear(id: string) {
    if (this.sending.has(id)) throw new HttpError(409, 'This reply is still being sent. Wait a moment and try again.');
    const { rows } = await this.db.query(
      `SELECT r.thread_id, r.state, r.started_at, a.id AS account_id
       FROM gmail_replies r LEFT JOIN gmail_accounts a USING (account_hash) WHERE r.id = $1`,
      [id],
    );
    if (!rows[0]) throw new HttpError(404, 'Reply not found');
    return rows[0] as { thread_id: string; state: ReplyState; started_at: Date; account_id: number | null };
  }

  /** Looks for an unconfirmed reply in Gmail. Not finding it doesn't prove that it wasn't sent, so it stays pending. */
  async check(id: string): Promise<ReplyState> {
    const reply = await this.unclear(id);
    if (reply.state !== 'pending') return reply.state;
    if (reply.account_id === null) throw new HttpError(409, 'Reconnect this Gmail account first');
    const found = await this.gmail.call(reply.account_id, async (token) => {
      const thread = await this.gmail.google.thread(token, reply.thread_id, 'metadata', [REPLY_ID_HEADER]);
      return (thread.messages ?? []).some((m) => m.labelIds?.includes('SENT') && rawHeaders(m, REPLY_ID_HEADER).some((v) => v.trim() === id));
    });
    if (found) await this.settle(id, 'sent', 'google');
    return this.state(id);
  }

  /** Records what the user found in Gmail. Before accepting "not sent", it waits long enough and checks Gmail itself. */
  async resolve(id: string, sent: boolean): Promise<ReplyState> {
    const reply = await this.unclear(id);
    if (reply.state !== 'pending') return reply.state;
    if (!sent) {
      if (Date.now() - reply.started_at.getTime() < SETTLE_WAIT_MS)
        throw new HttpError(409, 'Wait at least 2 minutes after sending, in case the reply is only delayed, then check Gmail again.');
      const state = await this.check(id);
      if (state !== 'pending') return state;
    }
    await this.settle(id, sent ? 'sent' : 'not_sent', 'user');
    return this.state(id);
  }
}
