import { emailHtmlToText } from '../providers/text.js';
import type { GmailMessage, GmailPart, GmailThread } from './google.js';

// Email is untrusted: these limits keep very large or deeply nested messages from slowing the app down.
const MAX_DEPTH = 20;
const MAX_HTML = 1_000_000;
const MAX_TEXT = 200_000;
const MAX_MESSAGES = 50;
const MAX_ATTACHMENTS = 50;

export interface ThreadSummary {
  id: string;
  subject: string;
  from: string;
  date: string | null;
  messageCount: number;
  unread: boolean;
}
export interface MessageView {
  id: string;
  from: string;
  to: string;
  cc: string;
  date: string | null;
  text: string;
  /** True if some of the text isn't shown: it was too long, or Gmail didn't include it. */
  truncated: boolean;
  attachments: string[];
  /** Sent from this account, so it can't be replied to here. */
  sent: boolean;
}
export interface ThreadView { id: string; subject: string; messages: MessageView[]; omittedMessages: number }

/** Removes control characters, including those that reverse text direction to disguise names, links or file types. */
export function cleanText(s: string): string {
  return s.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f؜‎‏‪-‮⁦-⁩]/g, '');
}
export const cleanLine = (s: string) => cleanText(s).replace(/\s+/g, ' ').trim().slice(0, 1000);

function header(part: GmailPart | undefined, name: string): string {
  const found = part?.headers?.find((h) => h.name?.toLowerCase() === name);
  return cleanLine(found?.value ?? '');
}

function decodeBody(part: GmailPart): string {
  const bytes = Buffer.from(part.body?.data ?? '', 'base64url');
  // Google doesn't say which character set it returns, so try UTF-8 strictly, then the one the email declares.
  const declared = /charset\s*=\s*"?([\w.:-]{1,40})/i.exec(header(part, 'content-type'))?.[1];
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    try {
      return new TextDecoder(declared ?? 'windows-1252').decode(bytes);
    } catch {
      return bytes.toString('utf8'); // unknown character set name
    }
  }
}

function readContent(root: GmailPart | undefined): { text: string; truncated: boolean; attachments: string[] } {
  let truncated = false;
  const attachments: string[] = [];

  function listAttachments(part: GmailPart, depth: number): void {
    if (depth > MAX_DEPTH || attachments.length >= MAX_ATTACHMENTS) return;
    if (part.filename) attachments.push(cleanLine(part.filename).slice(0, 200));
    else for (const child of part.parts ?? []) listAttachments(child, depth + 1);
  }

  function textOf(part: GmailPart, depth: number): string {
    if (part.filename) return '';
    if (depth > MAX_DEPTH) {
      truncated = true;
      return '';
    }
    const type = (part.mimeType ?? '').toLowerCase();
    const children = part.parts ?? [];
    if (type === 'multipart/alternative') {
      // Versions of the same content: use plain text if there is any, otherwise the last (richest) version.
      const plainFirst = [...children.filter((c) => c.mimeType?.toLowerCase() === 'text/plain'), ...[...children].reverse()];
      for (const child of new Set(plainFirst)) {
        const text = textOf(child, depth + 1);
        if (text.trim()) return text;
      }
      return '';
    }
    if (children.length) return children.map((c) => textOf(c, depth + 1)).filter((t) => t.trim()).join('\n\n');
    if (type !== 'text/plain' && type !== 'text/html') return '';
    if (!part.body?.data) {
      if (part.body?.attachmentId) truncated = true; // long text that Gmail sends separately
      return '';
    }
    const body = decodeBody(part);
    if (type === 'text/plain') return body;
    if (body.length > MAX_HTML) truncated = true;
    return emailHtmlToText(body.slice(0, MAX_HTML));
  }

  let text = '';
  if (root) {
    listAttachments(root, 0);
    text = cleanText(textOf(root, 0)).trim();
  }
  if (text.length > MAX_TEXT) {
    truncated = true;
    text = text.slice(0, MAX_TEXT);
  }
  return { text, truncated, attachments };
}

function isoDate(m: GmailMessage): string | null {
  const d = new Date(Number(m.internalDate || NaN));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** Messages to show: no drafts, spam or deleted ones. */
export const visible = (t: GmailThread) =>
  (t.messages ?? []).filter((m) => !m.labelIds?.some((l) => l === 'DRAFT' || l === 'TRASH' || l === 'SPAM'));

export function summarise(thread: GmailThread): ThreadSummary | null {
  const messages = visible(thread);
  const last = messages[messages.length - 1];
  if (!last) return null;
  return {
    id: thread.id,
    subject: header(messages[0].payload, 'subject') || '(no subject)',
    from: header(last.payload, 'from'),
    date: isoDate(last),
    messageCount: messages.length,
    unread: messages.some((m) => m.labelIds?.includes('UNREAD')),
  };
}

export function toThreadView(thread: GmailThread): ThreadView {
  const all = visible(thread);
  const shown = all.slice(-MAX_MESSAGES); // the most recent ones
  return {
    id: thread.id,
    subject: header(all[0]?.payload, 'subject') || '(no subject)',
    omittedMessages: all.length - shown.length,
    messages: shown.map((m) => ({
      id: m.id,
      from: header(m.payload, 'from'),
      to: header(m.payload, 'to'),
      cc: header(m.payload, 'cc'),
      date: isoDate(m),
      sent: !!m.labelIds?.includes('SENT'),
      ...readContent(m.payload),
    })),
  };
}
