-- Replies are optional for each account. This records whether Google allowed sending for its saved connection.
ALTER TABLE gmail_accounts ADD COLUMN can_send BOOLEAN NOT NULL DEFAULT FALSE;

-- One row for each attempt to send, saved before Google is contacted. It never holds the recipient, subject or text.
-- 'pending' means it's being sent, or that nobody knows yet whether it was sent (for example, the connection dropped).
-- The id is also added to the email as a header, so the app can look for it in Gmail.
CREATE TABLE gmail_replies (
  id           UUID PRIMARY KEY,
  account_hash TEXT NOT NULL,
  thread_id    TEXT NOT NULL,
  state        TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'sent', 'not_sent')),
  settled_by   TEXT CHECK (settled_by IN ('google', 'user')),
  started_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  settled_at   TIMESTAMPTZ,
  CHECK ((state = 'pending') = (settled_by IS NULL)),
  CHECK ((state = 'pending') = (settled_at IS NULL))
);

-- Nothing else can be sent in a conversation until its pending reply is settled, even after a restart.
CREATE UNIQUE INDEX gmail_replies_one_pending ON gmail_replies (account_hash, thread_id) WHERE state = 'pending';
