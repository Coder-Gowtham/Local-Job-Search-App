-- The connected Gmail account. token_enc holds the refresh token and email address, encrypted with AES-256-GCM.
-- The key (GMAIL_TOKEN_KEY) is kept outside the database. Email content is never stored.
CREATE TABLE gmail_account (
  id              INTEGER PRIMARY KEY CHECK (id = 1),
  account_hash    TEXT NOT NULL,
  token_enc       TEXT NOT NULL,
  needs_reconnect BOOLEAN NOT NULL DEFAULT FALSE,
  connected_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Links a conversation to at most one job. Gmail IDs only make sense within one account, so each link records
-- which account it belongs to. Links are kept after disconnecting and work again if that account is reconnected.
CREATE TABLE gmail_thread_jobs (
  account_hash TEXT NOT NULL,
  thread_id    TEXT NOT NULL,
  job_id       INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account_hash, thread_id)
);
CREATE INDEX gmail_thread_jobs_job_idx ON gmail_thread_jobs (job_id);

ALTER TABLE todos
  ADD COLUMN gmail_account_hash TEXT,
  ADD COLUMN gmail_thread_id TEXT,
  ADD CONSTRAINT todos_gmail_both CHECK ((gmail_account_hash IS NULL) = (gmail_thread_id IS NULL));
