-- Several Gmail accounts, each with its own label. IDs are never reused, and an ID always means the same Google
-- account. account_hash stays the same if an account is removed and added again, so links use it instead of the ID.
CREATE TABLE gmail_accounts (
  id              SERIAL PRIMARY KEY,
  account_hash    TEXT NOT NULL UNIQUE,
  token_enc       TEXT NOT NULL,
  needs_reconnect BOOLEAN NOT NULL DEFAULT FALSE,
  label           TEXT NOT NULL DEFAULT 'Jobs',
  connected_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Keep an existing connection and its label.
INSERT INTO gmail_accounts (account_hash, token_enc, needs_reconnect, label, connected_at)
SELECT account_hash, token_enc, needs_reconnect,
       COALESCE((SELECT value #>> '{}' FROM settings WHERE key = 'gmail_label'), 'Jobs'), connected_at
FROM gmail_account;

DROP TABLE gmail_account;
DELETE FROM settings WHERE key = 'gmail_label';
