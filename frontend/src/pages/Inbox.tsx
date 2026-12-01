import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, fmtDate, type GmailAccount, type GmailStatus, type ThreadSummary, type ThreadView, type Todo } from '../api';
import { PendingReplyNotice, ReplyForm } from '../components/Reply';
import { JobPicker, TodoForm, TodoItem, type LinkedJob } from '../components/Todos';
import { EMPTY_FEED, mergeFeeds, type Feed } from '../mail';
import { takeOAuthReturn } from '../oauth';

export interface MailRoute {
  accountId: number;
  threadId: string;
}

const nameOf = (a: GmailAccount | undefined) => a?.email ?? 'Unknown account';

export function InboxPage({ route }: { route: MailRoute | null }) {
  const [status, setStatus] = useState<GmailStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [only, setOnly] = useState<number | null>(null); // null = all accounts
  const [showAccounts, setShowAccounts] = useState(false);

  const load = useCallback(async () => {
    try {
      setStatus(await api<GmailStatus>('GET', '/gmail/status'));
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    }
  }, []);

  useEffect(() => {
    const back = takeOAuthReturn();
    if (!back) {
      void load();
      return;
    }
    if (!back.code || !back.state) {
      setMsg({ ok: false, text: back.error === 'access_denied' ? 'You cancelled connecting Gmail.' : 'Google could not complete the sign-in. Please try again.' });
      void load();
      return;
    }
    setBusy(true);
    api<{ email: string; added: boolean; canSend: boolean; repliesRefused: boolean }>('POST', '/gmail/callback', { code: back.code, state: back.state })
      .then((r) => {
        const connected = r.added ? `${r.email} connected` : `${r.email} was already added, so its connection was renewed`;
        const access = r.repliesRefused ? "Google didn't allow replies, so it's read-only" : r.canSend ? 'Replies are on' : 'It is read-only';
        setMsg({ ok: !r.repliesRefused, text: `${connected}. ${access}.` });
      })
      .catch((e) => setMsg({ ok: false, text: e.message }))
      .finally(() => {
        setBusy(false);
        void load();
      });
  }, [load]);

  async function connect(replies: boolean) {
    setBusy(true);
    setMsg(null);
    try {
      const { url } = await api<{ url: string }>('POST', '/gmail/connect', { replies });
      location.assign(url);
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
      setBusy(false);
    }
  }

  async function disconnect(account: GmailAccount) {
    if (!confirm(`Disconnect ${nameOf(account)}? Its job links and tasks will be kept, and other accounts won't change.`)) return;
    setBusy(true);
    setMsg(null);
    try {
      const { revoked } = await api<{ revoked: boolean }>('DELETE', `/gmail/accounts/${account.id}`);
      if (route?.accountId === account.id) location.hash = 'inbox';
      setMsg(
        revoked
          ? { ok: true, text: `${nameOf(account)} disconnected, and Google confirmed that access was removed.` }
          : {
              ok: false,
              text: `The saved connection for ${nameOf(account)} was deleted, but Google did not confirm that access was removed. Sign in to that Google account and remove this app at myaccount.google.com/connections.`,
            },
      );
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    }
    setBusy(false);
    await load();
  }

  const accounts = status?.accounts ?? [];
  const connected = accounts.filter((a) => a.connected);
  const broken = accounts.filter((a) => a.needsReconnect);
  // If the chosen account is no longer connected, go back to showing all of them.
  const chosen = connected.find((a) => a.id === only);

  return (
    <div className="page">
      <div className="row-between">
        <h1>Inbox</h1>
        {accounts.length > 0 && status?.missing.length === 0 && (
          <button onClick={() => setShowAccounts((s) => !s)}>
            {showAccounts ? 'Hide accounts' : `Manage accounts (${accounts.length})`}
          </button>
        )}
      </div>
      {msg && <div className={msg.ok ? 'ok-msg' : 'error'}>{msg.text}</div>}

      {!status ? (
        !msg && <div className="muted">Loading…</div>
      ) : status.missing.length > 0 ? (
        <div className="card form">
          <strong>Gmail isn't set up yet</strong>
          <span>
            Follow <strong>Connect Gmail</strong> in README.md, then add these settings to <code>.env</code> and restart the app:
          </span>
          <ul>
            {status.missing.map((name) => (
              <li key={name}>
                <code>{name}</code>
              </li>
            ))}
          </ul>
          <span className="small">
            Use this exact redirect URL in Google: <code>{status.redirectUri}</code>
          </span>
        </div>
      ) : accounts.length === 0 ? (
        <div className="card form">
          <strong>Connect Gmail</strong>
          <span>
            Accounts start as read-only, so the app can't send, delete or change anything. You can turn on replies later. Google's permission covers each whole
            mailbox, but the app shows only the labels you choose, conversations you link to jobs, and your search results. Email isn't
            saved in the app's database. You can add more accounts later.
          </span>
          <div>
            <button className="primary" disabled={busy} onClick={() => connect(false)}>
              {busy ? 'Please wait…' : 'Connect a Google account'}
            </button>
          </div>
        </div>
      ) : (
        <>
          {broken.length > 0 && !showAccounts && (
            <div className="error">
              {broken.length === 1 ? `${nameOf(broken[0])} needs` : `${broken.length} accounts need`} to be reconnected. Select{' '}
              <strong>Manage accounts</strong>.
            </div>
          )}
          {showAccounts && (
            <div className="card">
              {accounts.map((a) => (
                <AccountRow key={a.id} account={a} busy={busy} onChanged={load} onConnect={connect} onDisconnect={() => disconnect(a)} />
              ))}
              <div className="account-add row-gap wrap">
                <button className="primary" disabled={busy} onClick={() => connect(false)}>
                  Add a Google account
                </button>
                <span className="muted small">Google will ask which account to use. New accounts are read-only.</span>
              </div>
            </div>
          )}
          {route ? (
            <Conversation
              key={`${route.accountId}/${route.threadId}`}
              route={route}
              account={accounts.find((a) => a.id === route.accountId)}
              onError={load}
            />
          ) : connected.length > 0 ? (
            <ThreadList accounts={connected} chosen={chosen} onChoose={setOnly} onError={load} />
          ) : null}
        </>
      )}
    </div>
  );
}

/** Explains what will change on Google's page. The permission goes to whichever account is chosen there. */
function confirmReplies(account: GmailAccount): boolean {
  return confirm(
    account.canSend
      ? `Choose ${nameOf(account)} on Google's page to renew its connection as read-only. The app then won't send from it. Google may still list the old permission. To remove it completely, disconnect the account, then add it again.`
      : `Google will ask to let the app send email. Choose ${nameOf(account)}, because the permission goes to the account you choose. Google's permission covers any email, but this app only sends replies, and only after you check each one.`,
  );
}

function AccountRow({
  account,
  busy,
  onChanged,
  onConnect,
  onDisconnect,
}: {
  account: GmailAccount;
  busy: boolean;
  onChanged: () => Promise<void>;
  onConnect: (replies: boolean) => void;
  onDisconnect: () => void;
}) {
  const [labels, setLabels] = useState<string[] | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    setLabels(null);
    setErr(null);
    if (!account.connected) return;
    let stale = false;
    api<string[]>('GET', `/gmail/accounts/${account.id}/labels`)
      .then((l) => !stale && setLabels(l))
      .catch((e) => {
        if (stale) return;
        setErr(e.message);
        void onChanged();
      });
    return () => {
      stale = true;
    };
  }, [account.id, account.connected, onChanged]);

  async function changeLabel(label: string) {
    setErr(null);
    try {
      await api('PUT', `/gmail/accounts/${account.id}/label`, { label });
      await onChanged();
    } catch (e) {
      setErr((e as Error).message);
    }
  }

  const current = labels?.find((l) => l.toLowerCase() === account.label.toLowerCase());
  return (
    <div className="account">
      <div className="row-between wrap">
        <span className="mail-from">
          <strong>{nameOf(account)}</strong>{' '}
          <span className={account.needsReconnect ? 'pill bad' : 'pill ok'}>{account.needsReconnect ? 'Reconnect needed' : 'Connected'}</span>
          <span className="pill">{account.canSend ? 'Replies on' : 'Read-only'}</span>
        </span>
        <span className="row-gap wrap">
          {account.connected && (
            <label className="small">
              Label{' '}
              <select
                aria-label={`Label for ${nameOf(account)}`}
                value={current ?? ''}
                disabled={!labels}
                onChange={(e) => void changeLabel(e.target.value)}
              >
                {!current && <option value="">{labels ? `${account.label} (not found)` : account.label}</option>}
                {labels?.map((l) => (
                  <option key={l}>{l}</option>
                ))}
              </select>
            </label>
          )}
          {account.needsReconnect && (
            <button className="primary" disabled={busy} onClick={() => onConnect(account.canSend)}>
              Reconnect
            </button>
          )}
          {account.connected && (
            <button disabled={busy} onClick={() => confirmReplies(account) && onConnect(!account.canSend)}>
              {account.canSend ? 'Turn off replies' : 'Turn on replies'}
            </button>
          )}
          <button className="danger" disabled={busy} onClick={onDisconnect}>
            Disconnect
          </button>
        </span>
      </div>
      {account.needsReconnect && (
        <div className="muted small">
          {account.email
            ? `Select Reconnect, then choose ${account.email} on Google's page. `
            : "This account's details can't be read, probably because the encryption key changed. Select Reconnect and choose the same account, or disconnect it. "}
          {account.email &&
            "This can happen if you change your Google password or remove the app's access. If your Google project is in Testing, it also happens every 7 days."}
        </div>
      )}
      {err && <div className="error small">{err}</div>}
    </div>
  );
}

function ThreadList({
  accounts,
  chosen,
  onChoose,
  onError,
}: {
  accounts: GmailAccount[];
  chosen: GmailAccount | undefined;
  onChoose: (id: number | null) => void;
  onError: () => void;
}) {
  const [input, setInput] = useState('');
  const [query, setQuery] = useState('');
  const [feeds, setFeeds] = useState<Record<number, Feed>>({});
  const latest = useRef(0);

  // Reload only when the accounts shown or their labels change, not every time the status is refreshed.
  const shownKey = JSON.stringify((chosen ? [chosen] : accounts).map((a) => [a.id, a.label]));
  const shownIds = useMemo(() => (JSON.parse(shownKey) as [number, string][]).map(([id]) => id), [shownKey]);

  /** Loads one account separately, so a slow or failing account doesn't hold up the others. */
  const loadOne = useCallback(
    async (id: number, request: number, pageToken: string | null) => {
      const update = (change: (f: Feed) => Feed) => {
        if (request === latest.current) setFeeds((all) => ({ ...all, [id]: change(all[id] ?? EMPTY_FEED) }));
      };
      update((f) => ({ ...f, loading: true, error: null }));
      const params = new URLSearchParams();
      if (query) params.set('q', query);
      if (pageToken) params.set('pageToken', pageToken);
      try {
        const r = await api<{ labelFound: boolean; threads: ThreadSummary[]; nextPageToken: string | null }>(
          'GET',
          `/gmail/accounts/${id}/threads?${params}`,
        );
        update((f) => {
          const known = new Set(f.threads.map((t) => t.id));
          return {
            threads: [...f.threads, ...r.threads.filter((t) => !known.has(t.id))],
            next: r.nextPageToken,
            labelFound: r.labelFound,
            loading: false,
            error: null,
          };
        });
      } catch (e) {
        update((f) => ({ ...f, loading: false, error: (e as Error).message }));
        if (request === latest.current) onError();
      }
    },
    [query, onError],
  );

  const loadAll = useCallback(() => {
    const request = ++latest.current; // replies to anything older are ignored
    setFeeds({});
    for (const id of shownIds) void loadOne(id, request, null);
  }, [shownIds, loadOne]);
  useEffect(() => loadAll(), [loadAll]);

  const shown = shownIds.map((id) => ({ id, account: accounts.find((a) => a.id === id), feed: feeds[id] ?? EMPTY_FEED }));
  const threads = mergeFeeds(shown.map((s) => s.feed));
  const loading = shown.some((s) => s.feed.loading);
  const more = shown.filter((s) => s.feed.next && !s.feed.error);
  const noLabel = query ? [] : shown.filter((s) => !s.feed.labelFound);

  return (
    <>
      <form
        className="row-gap wrap"
        onSubmit={(e) => {
          e.preventDefault();
          if (input.trim() === query) loadAll();
          else setQuery(input.trim());
        }}
      >
        {accounts.length > 1 && (
          <select
            aria-label="Account"
            value={chosen?.id ?? ''}
            onChange={(e) => onChoose(e.target.value ? Number(e.target.value) : null)}
          >
            <option value="">All accounts</option>
            {accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {nameOf(a)}
              </option>
            ))}
          </select>
        )}
        <input
          className="grow"
          maxLength={500}
          aria-label="Search mail"
          placeholder={`Search ${chosen ? 'this account' : accounts.length > 1 ? 'all accounts' : 'all mail'}, e.g. from:greenhouse.io`}
          value={input}
          onChange={(e) => setInput(e.target.value)}
        />
        <button disabled={loading}>{input.trim() ? 'Search' : 'Refresh'}</button>
        {query && (
          <button
            type="button"
            onClick={() => {
              setInput('');
              setQuery('');
            }}
          >
            Clear search
          </button>
        )}
      </form>
      {query && <div className="muted small">Search results from all mail, except spam and deleted email</div>}
      {shown.map(
        ({ id, account, feed }) =>
          feed.error && (
            <div key={id} className="error row-between">
              <span>
                {nameOf(account)}: {feed.error}
              </span>
              <button onClick={() => void loadOne(id, latest.current, feed.threads.length ? feed.next : null)}>Try again</button>
            </div>
          ),
      )}
      {noLabel.map(({ id, account }) => (
        <div key={id} className="card">
          {nameOf(account)} doesn't have a label called <strong>{account?.label}</strong>. Create it in Gmail and add it to your job emails, or
          choose another label under <strong>Manage accounts</strong>. A Gmail filter can add it automatically.
        </div>
      ))}
      {threads.length > 0 && (
        <div className="card">
          {threads.map((t) => (
            <ThreadRow
              key={`${t.accountId}/${t.id}`}
              thread={t}
              account={accounts.length > 1 ? nameOf(accounts.find((a) => a.id === t.accountId)) : undefined}
            />
          ))}
        </div>
      )}
      {loading && <div className="muted">Loading…</div>}
      {!loading && threads.length === 0 && more.length === 0 && shown.some((s) => !s.feed.error && (query || s.feed.labelFound)) && (
        <div className="empty">No conversations found.</div>
      )}
      {more.length > 0 && !loading && (
        <div className="row-gap wrap">
          <button onClick={() => more.forEach(({ id, feed }) => void loadOne(id, latest.current, feed.next))}>Show more</button>
          {shown.length > 1 && <span className="muted small">Older email, including from your other accounts, appears as you load more.</span>}
        </div>
      )}
    </>
  );
}

function ThreadRow({ thread: t, account }: { thread: ThreadSummary; account?: string }) {
  return (
    <a className={t.unread ? 'mail-row unread' : 'mail-row'} href={`#inbox/${t.accountId}/${t.id}`}>
      <span className="row-between">
        <span className="mail-from">
          {t.from || '(unknown sender)'}
          {t.messageCount > 1 && <span className="muted"> ({t.messageCount})</span>}
        </span>
        <span className="muted small nowrap">{fmtDate(t.date)}</span>
      </span>
      <span>{t.subject}</span>
      {(account || t.job) && (
        <span className="small muted">
          {account && `In ${account}`}
          {account && t.job && ' · '}
          {t.job && `Linked to ${t.job.title} at ${t.job.company}`}
        </span>
      )}
    </a>
  );
}

function Conversation({ route, account, onError }: { route: MailRoute; account: GmailAccount | undefined; onError: () => void }) {
  const { accountId, threadId } = route;
  const [thread, setThread] = useState<ThreadView | null>(null);
  const [todos, setTodos] = useState<Todo[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [replyTo, setReplyTo] = useState<string | null>(null); // the message being replied to
  const [replyMsg, setReplyMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const path = `/gmail/accounts/${accountId}/threads/${threadId}`;

  const loadTodos = useCallback(async () => {
    try {
      setTodos(await api<Todo[]>('GET', `/todos?gmailAccountId=${accountId}&gmailThreadId=${threadId}`));
    } catch (e) {
      setErr((e as Error).message);
    }
  }, [accountId, threadId]);

  useEffect(() => {
    let stale = false;
    api<ThreadView>('GET', path)
      .then((t) => !stale && setThread(t))
      .catch((e) => {
        if (stale) return;
        setErr(e.message);
        onError();
      });
    void loadTodos();
    return () => {
      stale = true;
    };
  }, [path, loadTodos, onError]);

  const reload = useCallback(async () => {
    try {
      setThread(await api<ThreadView>('GET', path));
      setErr(null);
    } catch (e) {
      setErr((e as Error).message);
      onError();
    }
  }, [path, onError]);

  async function link(job: LinkedJob | null) {
    setErr(null);
    try {
      const r = await api<{ job: LinkedJob | null }>('PUT', `${path}/job`, { jobId: job?.id ?? null });
      setThread((t) => t && { ...t, job: r.job });
    } catch (e) {
      setErr((e as Error).message);
    }
  }

  return (
    <>
      <div className="row-between">
        <a href="#inbox">← Back to list</a>
        {account?.email && (
          // The address tells Gmail which of the signed-in accounts to open. The link goes only to Google.
          <a
            href={`https://mail.google.com/mail/?authuser=${encodeURIComponent(account.email)}#all/${threadId}`}
            target="_blank"
            rel="noopener noreferrer"
          >
            Open in Gmail ↗
          </a>
        )}
      </div>
      {err && <div className="error">{err}</div>}
      {!thread && !err && <div className="muted">Loading…</div>}
      {thread && (
        <>
          <div>
            <h2>{thread.subject}</h2>
            <span className="muted small">In {nameOf(account)}</span>
          </div>
          <div className="card">
            <JobPicker value={thread.job} onChange={link} />
            {thread.job && (
              <a className="small" href={`#jobs/${thread.job.id}`}>
                Open job
              </a>
            )}
          </div>
          <span className="muted small">
            Shown as plain text, without images. Links aren't clickable: the address each one opens is added in brackets after its text.
            Senders can type fake addresses in their text or fake their name, so check carefully before copying a link or replying.
          </span>
          {thread.omittedMessages > 0 && (
            <div className="muted small">{thread.omittedMessages} earlier messages aren't shown. Open the conversation in Gmail to see them.</div>
          )}
          {thread.messages.map((m) => (
            <Fragment key={m.id}>
              <div className="card">
                <div className="row-between">
                  <strong className="mail-from">{m.from || '(unknown sender)'}</strong>
                  <span className="muted small nowrap">{fmtDate(m.date)}</span>
                </div>
                <div className="muted small mail-from">
                  To: {m.to || '—'}
                  {m.cc && ` · Cc: ${m.cc}`}
                </div>
                <div className="mail-text">{m.text || <span className="muted">(no text)</span>}</div>
                {m.truncated && <div className="flag small">Some of this message isn't shown. Open it in Gmail to read it all.</div>}
                {m.attachments.length > 0 && (
                  <div className="muted small mail-from">Attachments (open them in Gmail): {m.attachments.join(', ')}</div>
                )}
                {account?.connected && account.canSend && !m.sent && !replyTo && !thread.pendingReply && (
                  <div>
                    <button
                      onClick={() => {
                        setReplyTo(m.id);
                        setReplyMsg(null);
                      }}
                    >
                      Reply
                    </button>
                  </div>
                )}
              </div>
              {replyTo === m.id && (
                <ReplyForm
                  accountId={accountId}
                  threadId={threadId}
                  messageId={m.id}
                  latestMessageId={thread.messages[thread.messages.length - 1].id}
                  onReload={reload}
                  onCancel={() => setReplyTo(null)}
                  onDone={(outcome) => {
                    setReplyTo(null);
                    if (outcome.kind === 'sent')
                      setReplyMsg({
                        ok: true,
                        text: outcome.newConversation
                          ? 'Your reply was sent, but Gmail put it in a new conversation. You can find it in Sent.'
                          : 'Your reply was sent.',
                      });
                    void reload();
                  }}
                />
              )}
            </Fragment>
          ))}
          {replyMsg && <div className={replyMsg.ok ? 'ok-msg' : 'error'}>{replyMsg.text}</div>}
          {thread.pendingReply && (
            <PendingReplyNotice
              key={thread.pendingReply.id}
              reply={thread.pendingReply}
              onChanged={async (text) => {
                if (text) setReplyMsg({ ok: true, text });
                await reload();
              }}
            />
          )}
          {account?.connected && !account.canSend && (
            <span className="muted small">
              This account is read-only. To reply here, turn on replies under <strong>Manage accounts</strong>.
            </span>
          )}
          <h3>Tasks from this email</h3>
          <div className="card">
            {todos.map((t) => (
              <TodoItem key={t.id} todo={t} onChanged={loadTodos} />
            ))}
            {/* The key starts a fresh form when the linked job changes, so new tasks use the right job. */}
            <TodoForm key={thread.job?.id ?? 'none'} gmail={route} initial={{ title: thread.subject, job: thread.job }} onSaved={loadTodos} />
          </div>
        </>
      )}
    </>
  );
}

/** Conversations linked to one job from any account, for its detail panel. Shows nothing if no accounts are saved. */
export function JobEmails({ jobId }: { jobId: number }) {
  const [accounts, setAccounts] = useState<GmailAccount[]>([]);
  const [result, setResult] = useState<{ threads: ThreadSummary[]; problems: { accountId: number; error: string }[] } | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let stale = false;
    (async () => {
      const status = await api<GmailStatus>('GET', '/gmail/status');
      if (stale || !status.accounts.length) return;
      setAccounts(status.accounts);
      const r = await api<NonNullable<typeof result>>('GET', `/gmail/jobs/${jobId}/threads`);
      if (!stale) setResult(r);
    })().catch((e) => !stale && setErr(e.message));
    return () => {
      stale = true;
    };
  }, [jobId]);

  if (!result && !err) return null;
  const nameFor = (id: number) => nameOf(accounts.find((a) => a.id === id));
  return (
    <>
      <h3>Email</h3>
      <div className="card">
        {err && <div className="error">{err}</div>}
        {result?.problems.map((p) => (
          <div key={p.accountId} className="error small">
            {nameFor(p.accountId)}: {p.error}
          </div>
        ))}
        {result?.threads.length === 0 && result.problems.length === 0 && (
          <span className="muted small">
            No linked conversations. Open one in the <a href="#inbox">Inbox</a> to link it to this job.
          </span>
        )}
        {result?.threads.map((t) => (
          <ThreadRow key={`${t.accountId}/${t.id}`} thread={t} account={accounts.length > 1 ? nameFor(t.accountId) : undefined} />
        ))}
      </div>
    </>
  );
}
