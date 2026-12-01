-- Local login for a single user. Only a salted scrypt hash of the password is stored.
CREATE TABLE auth (
  id            INTEGER PRIMARY KEY CHECK (id = 1),
  password_hash TEXT NOT NULL,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Only a SHA-256 hash of each session token is stored, so a database copy can't be used to log in.
-- Deleting the password (reset) also ends every session.
CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  auth_id    INTEGER NOT NULL DEFAULT 1 REFERENCES auth(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL
);
