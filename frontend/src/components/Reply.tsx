import { useEffect, useRef, useState } from 'react';
import { api, fmtDate, type Answer, type PendingReply, type ReplyReview, type ReplyState } from '../api';

type Outcome = { kind: 'sent'; newConversation: boolean } | { kind: 'pending' };

/**
 * Write → review → send. The server builds the email during the review and sends exactly that, so the review shows
 * what will really go out. If it's unclear whether a reply was sent, this never offers to send it again.
 */
export function ReplyForm({
  accountId,
  threadId,
  messageId,
  latestMessageId,
  onDone,
  onReload,
  onCancel,
}: {
  accountId: number;
  threadId: string;
  messageId: string;
  latestMessageId: string;
  onDone: (outcome: Outcome) => void;
  /** Loads the conversation again, e.g. because a new message arrived. The draft is kept. */
  onReload: () => Promise<void>;
  onCancel: () => void;
}) {
  const [text, setText] = useState('');
  const [answers, setAnswers] = useState<Answer[]>([]);
  const [review, setReview] = useState<ReplyReview | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  /** Set when the app couldn't find out what happened. Only checking again is allowed. */
  const [unknown, setUnknown] = useState<{ id: string; error: string } | null>(null);
  const box = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    box.current?.focus();
    api<Answer[]>('GET', '/answers')
      .then((all) => setAnswers(all.filter((a) => a.answer.trim())))
      .catch(() => {}); // saved answers are optional
  }, []);

  // If you leave with a draft, the browser asks first. Drafts aren't saved anywhere.
  useEffect(() => {
    if (!text.trim()) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [text]);

  async function startReview() {
    setBusy(true);
    setErr(null);
    try {
      setReview(await api<ReplyReview>('POST', `/gmail/accounts/${accountId}/threads/${threadId}/replies`, { messageId, latestMessageId, text }));
    } catch (e) {
      setErr((e as Error).message);
      await onReload(); // show any new messages before another review
    }
    setBusy(false);
  }

  /** After an error, asks the server what really happened. An error alone doesn't mean the reply wasn't sent. */
  async function findOut(id: string, error: string) {
    try {
      let { state } = await api<{ state: ReplyState }>('GET', `/gmail/replies/${id}`);
      for (let i = 0; state === 'sending' && i < 30; i++) {
        await new Promise((r) => setTimeout(r, 2000));
        ({ state } = await api<{ state: ReplyState }>('GET', `/gmail/replies/${id}`));
      }
      setUnknown(null);
      if (state === 'sent') return onDone({ kind: 'sent', newConversation: false });
      if (state === 'pending' || state === 'sending') return onDone({ kind: 'pending' });
      setReview(null); // not sent: you can review it again
      setErr(`Your reply wasn't sent. ${error}`);
      await onReload();
    } catch {
      setUnknown({ id, error });
    }
  }

  async function send() {
    if (!review || busy) return;
    setBusy(true);
    setErr(null);
    try {
      const r = await api<{ state: 'sent' | 'pending'; newConversation: boolean }>('POST', `/gmail/replies/${review.id}/send`);
      onDone(r.state === 'sent' ? { kind: 'sent', newConversation: r.newConversation } : { kind: 'pending' });
    } catch (e) {
      await findOut(review.id, (e as Error).message);
    }
    setBusy(false);
  }

  if (unknown) {
    return (
      <div className="card form">
        <div className="error">
          The app couldn't confirm whether your reply was sent. <strong>Don't send it again yet.</strong>
        </div>
        <div>
          <button
            className="primary"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              await findOut(unknown.id, unknown.error);
              setBusy(false);
            }}
          >
            {busy ? 'Checking…' : 'Check what happened'}
          </button>
        </div>
      </div>
    );
  }

  if (review) {
    return (
      <div className="card form reply-review">
        <strong>Check your reply before sending</strong>
        <dl>
          <dt>From</dt>
          <dd>{review.from}</dd>
          <dt>To</dt>
          <dd>{review.to}</dd>
          <dt>Subject</dt>
          <dd>{review.subject}</dd>
        </dl>
        {review.warnings.map((w) => (
          <div key={w} className="flag">
            ⚠ {w}
          </div>
        ))}
        <div className="mail-text reply-text">{review.text}</div>
        <span className="muted small">This goes to one person only, without attachments. It can't be unsent.</span>
        <div className="row-gap wrap">
          <button className="primary" disabled={busy} onClick={send}>
            {busy ? 'Sending…' : 'Send reply'}
          </button>
          <button disabled={busy} onClick={() => setReview(null)}>
            Edit
          </button>
        </div>
      </div>
    );
  }

  return (
    <form
      className="card form"
      onSubmit={(e) => {
        e.preventDefault();
        if (!busy) void startReview();
      }}
    >
      <strong>Reply</strong>
      <textarea
        ref={box}
        aria-label="Reply"
        rows={8}
        maxLength={20_000}
        placeholder="Write your reply. You'll check it before anything is sent."
        value={text}
        onChange={(e) => setText(e.target.value)}
      />
      {answers.length > 0 && (
        <select
          aria-label="Add a saved answer"
          value=""
          onChange={(e) => {
            const answer = answers.find((a) => a.id === Number(e.target.value))?.answer;
            if (answer) setText((t) => (t.trim() ? `${t.trimEnd()}\n\n${answer}` : answer));
          }}
        >
          <option value="">Add a saved answer…</option>
          {answers.map((a) => (
            <option key={a.id} value={a.id}>
              {a.question}
            </option>
          ))}
        </select>
      )}
      {err && <div className="error">{err}</div>}
      <div className="row-gap wrap">
        <button className="primary" disabled={busy || !text.trim()}>
          {busy ? 'Please wait…' : 'Review reply'}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            if (!text.trim() || confirm('Discard this reply?')) onCancel();
          }}
        >
          Cancel
        </button>
        <span className="muted small">Drafts aren't saved.</span>
      </div>
    </form>
  );
}

/** Shown when it's unclear whether a reply was sent. Nothing else can be sent in the conversation until this is settled. */
export function PendingReplyNotice({ reply, onChanged }: { reply: PendingReply; onChanged: (message: string | null) => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [notFound, setNotFound] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function run(request: () => Promise<{ state: ReplyState }>) {
    setBusy(true);
    setErr(null);
    try {
      const { state } = await request();
      if (state === 'sent') await onChanged('Your reply was sent.');
      else if (state === 'not_sent') await onChanged("Marked as not sent. You'll need to write and review your reply again.");
      else setNotFound(true);
    } catch (e) {
      setErr((e as Error).message);
    }
    setBusy(false);
  }

  if (reply.sending) {
    return (
      <div className="card row-between wrap">
        <span>A reply is being sent…</span>
        <button onClick={() => void onChanged(null)}>Refresh</button>
      </div>
    );
  }
  const path = `/gmail/replies/${reply.id}`;
  return (
    <div className="card form">
      <div className="error">
        It's unclear whether the reply you sent on {fmtDate(reply.startedAt)} went out. <strong>Don't send it again yet</strong>, or the
        recipient could get it twice.
      </div>
      <div>
        <button className="primary" disabled={busy} onClick={() => run(() => api('POST', `${path}/check`))}>
          {busy ? 'Please wait…' : 'Check Gmail'}
        </button>
      </div>
      {notFound && (
        <>
          <span>
            The app couldn't find it, but that doesn't prove it wasn't sent. Open this account in Gmail and look in <strong>Sent</strong>.
          </span>
          <div className="row-gap wrap">
            <button disabled={busy} onClick={() => run(() => api('PUT', path, { sent: true }))}>
              It's in Sent
            </button>
            <button
              disabled={busy}
              onClick={() => {
                if (confirm("Only continue if you've looked in Sent and the reply isn't there. Mark it as not sent?"))
                  void run(() => api('PUT', path, { sent: false }));
              }}
            >
              It's not in Sent
            </button>
          </div>
        </>
      )}
      {err && <div className="error">{err}</div>}
    </div>
  );
}
