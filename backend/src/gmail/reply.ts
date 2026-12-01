import type { GmailMessage } from './google.js';
import { cleanLine } from './message.js';

/**
 * Works out who a reply goes to and builds the email. The original email is untrusted, so anything unusual is
 * refused instead of guessed, and nothing from it can add extra recipients or headers.
 */
export const REPLY_ID_HEADER = 'X-Reply-ID';
/** The original email's headers needed to write a reply. */
export const ORIGINAL_HEADERS = ['From', 'Reply-To', 'Subject', 'Message-ID', 'References', 'In-Reply-To'];
const MAX_REFERENCES = 20;

/** Why a reply can't be written here. The message is safe to show. */
export class CannotReply extends Error {}

export interface Envelope {
  from: string;
  to: string;
  subject: string;
  inReplyTo: string;
  references: string[];
  warnings: string[];
}

/** Header values exactly as received. They aren't cleaned up, because that could turn one address into another. */
export const rawHeaders = (m: GmailMessage, name: string): string[] =>
  (m.payload?.headers ?? []).filter((h) => h.name?.toLowerCase() === name.toLowerCase()).map((h) => h.value ?? '');

const ADDRESS = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z0-9-]{2,63}$/;
const isAddress = (s: string) => s.length <= 254 && ADDRESS.test(s);

/**
 * The address in a header that holds exactly one, such as `Asha <asha@example.com>`. Returns null for anything else:
 * lists, groups, unusual formats, and addresses with non-English letters, which can look like a different address.
 */
export function singleAddress(value: string): string | null {
  const s = value.replace(/\r?\n[ \t]+/g, ' ').trim();
  if (s.length > 1000 || /[\r\n\0]/.test(s)) return null;
  if (isAddress(s)) return s;
  const named = /^("(?:[^"\\]|\\.)*"|[^"<>,;:@]*)<([^<>]*)>$/.exec(s.replace(/\s+</, '<'));
  return named && isAddress(named[2]) ? named[2] : null;
}

const messageIds = (s: string) => s.slice(0, 20_000).match(/<[\x21-\x3b\x3d\x3f-\x7e]{1,250}>/g) ?? [];

/** Replies go only to the sender (or their Reply-To address), never to everyone, and always come from this account. */
export function replyEnvelope(original: GmailMessage, accountEmail: string): Envelope {
  if (original.labelIds?.includes('SENT')) throw new CannotReply("You can't reply to your own message here. Reply to one you received.");
  if (!isAddress(accountEmail)) throw new CannotReply("This account's address isn't supported for replies. Reply in Gmail instead.");

  const fromHeaders = rawHeaders(original, 'From');
  const replyToHeaders = rawHeaders(original, 'Reply-To').filter((v) => v.trim());
  const sender = fromHeaders.length === 1 ? singleAddress(fromHeaders[0]) : null;
  const replyTo = replyToHeaders.length === 1 ? singleAddress(replyToHeaders[0]) : null;
  const to = replyToHeaders.length ? replyTo : sender;
  if (!to) throw new CannotReply("This email doesn't have one clear reply address. Reply in Gmail instead.");

  const ids = rawHeaders(original, 'Message-ID').flatMap(messageIds);
  if (ids.length !== 1) throw new CannotReply("This email is missing details needed to keep the reply in this conversation. Reply in Gmail instead.");
  let earlier = rawHeaders(original, 'References').flatMap(messageIds);
  if (!earlier.length) {
    const parents = rawHeaders(original, 'In-Reply-To').flatMap(messageIds);
    if (parents.length === 1) earlier = parents;
  }
  const all = [...earlier.filter((id) => id !== ids[0]), ids[0]];
  // Keep the first message and the most recent ones.
  const references = all.length > MAX_REFERENCES ? [all[0], ...all.slice(1 - MAX_REFERENCES)] : all;

  const warnings: string[] = [];
  if (sender?.toLowerCase() !== to.toLowerCase())
    warnings.push(
      sender
        ? `The email came from ${sender}, but replies go to a different address: ${to}. This is sometimes normal, but scammers do it too.`
        : `The sender's address couldn't be read. Replies go to ${to}.`,
    );
  if (/^(no|do[-_.]?not)[-_.]?reply/i.test(to)) warnings.push('This looks like an address that nobody reads.');

  const subject = cleanLine(rawHeaders(original, 'Subject')[0] ?? '');
  return { from: accountEmail, to, subject: /^re:/i.test(subject) ? subject : `Re: ${subject}`.trim(), inReplyTo: ids[0], references, warnings };
}

/** Encodes a header value that isn't plain text, in pieces that never split a character (RFC 2047). */
function headerText(value: string): string {
  if (/^[\x20-\x7e]*$/.test(value) && value.length <= 900 && !value.includes('=?')) return value;
  const pieces: string[] = [];
  let piece = '';
  for (const char of value) {
    if (Buffer.byteLength(piece + char) > 45) {
      pieces.push(piece);
      piece = '';
    }
    piece += char;
  }
  pieces.push(piece);
  return pieces.map((p) => `=?UTF-8?B?${Buffer.from(p).toString('base64')}?=`).join('\r\n ');
}

/** The email as Gmail expects it. The body is base64, so nothing in it can be read as a header. */
export function buildReply(id: string, envelope: Envelope, text: string): string {
  const body = Buffer.from(text.replace(/\n/g, '\r\n')).toString('base64').match(/.{1,76}/g) ?? [];
  const headers: [string, string][] = [
    ['From', envelope.from],
    ['To', envelope.to],
    ['Subject', headerText(envelope.subject)],
    ['In-Reply-To', envelope.inReplyTo],
    ['References', envelope.references.join('\r\n ')],
    [REPLY_ID_HEADER, id],
    ['MIME-Version', '1.0'],
    ['Content-Type', 'text/plain; charset="UTF-8"'],
    ['Content-Transfer-Encoding', 'base64'],
  ];
  const lines = [...headers.map(([name, value]) => `${name}: ${value}`), '', ...body, ''];
  return Buffer.from(lines.join('\r\n')).toString('base64url');
}
