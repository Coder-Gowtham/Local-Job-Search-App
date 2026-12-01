-- Company boards to watch
CREATE TABLE boards (
  id              SERIAL PRIMARY KEY,
  provider        TEXT NOT NULL CHECK (provider IN ('greenhouse', 'lever')),
  board_token     TEXT NOT NULL,
  region          TEXT NOT NULL DEFAULT 'global' CHECK (region IN ('global', 'eu')),
  name            TEXT NOT NULL,
  enabled         BOOLEAN NOT NULL DEFAULT TRUE,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_checked_at TIMESTAMPTZ,
  last_success_at TIMESTAMPTZ,
  last_error      TEXT,
  last_error_at   TIMESTAMPTZ,
  last_job_count  INTEGER,
  initial_sync_done BOOLEAN NOT NULL DEFAULT FALSE,
  UNIQUE (provider, board_token)
);

-- Job postings. Availability (is_active) is independent of application status (applications table).
CREATE TABLE jobs (
  id                SERIAL PRIMARY KEY,
  provider          TEXT NOT NULL CHECK (provider IN ('greenhouse', 'lever', 'manual')),
  board_token       TEXT NOT NULL,
  external_id       TEXT NOT NULL,
  board_id          INTEGER REFERENCES boards(id) ON DELETE SET NULL,
  company           TEXT NOT NULL,
  title             TEXT NOT NULL,
  location          TEXT NOT NULL DEFAULT '',
  workplace_type    TEXT,
  country           TEXT,
  department        TEXT,
  description_text  TEXT NOT NULL DEFAULT '',
  apply_url         TEXT NOT NULL,
  posting_url       TEXT NOT NULL,
  published_at      TIMESTAMPTZ,          -- from the source, when provided
  source_updated_at TIMESTAMPTZ,
  first_seen_at     TIMESTAMPTZ NOT NULL DEFAULT now(),  -- when this app first saw it; never overwritten
  last_seen_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  is_active         BOOLEAN NOT NULL DEFAULT TRUE,
  inactive_since    TIMESTAMPTZ,
  initial_import    BOOLEAN NOT NULL DEFAULT FALSE,     -- came in with a board's first sync
  seen_by_user_at   TIMESTAMPTZ,
  match_score       INTEGER NOT NULL DEFAULT 0,
  match_reasons     JSONB NOT NULL DEFAULT '[]',
  match_flags       JSONB NOT NULL DEFAULT '[]',
  location_class    TEXT,
  recommended_resume TEXT,
  UNIQUE (provider, board_token, external_id)
);
CREATE INDEX jobs_score_idx ON jobs (match_score DESC);
CREATE INDEX jobs_first_seen_idx ON jobs (first_seen_at DESC);

-- My application status per job. Never touched by sync.
CREATE TABLE applications (
  job_id            INTEGER PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
  status            TEXT NOT NULL DEFAULT 'new'
                    CHECK (status IN ('new','shortlisted','ready','applied','interview','rejected','skipped')),
  notes             TEXT NOT NULL DEFAULT '',
  resume_variant    TEXT,
  applied_at        TIMESTAMPTZ,
  status_updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE application_events (
  id          SERIAL PRIMARY KEY,
  job_id      INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  from_status TEXT,
  to_status   TEXT NOT NULL,
  note        TEXT,
  at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Submission attempts: explicit review/approval, then recorded confirmation.
CREATE TABLE submissions (
  id                SERIAL PRIMARY KEY,
  job_id            INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  provider          TEXT NOT NULL,
  state             TEXT NOT NULL CHECK (state IN ('approved','confirmed','cancelled','failed')),
  resume_variant    TEXT,
  approved_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  confirmed_at      TIMESTAMPTZ,
  confirmation_note TEXT,
  result            JSONB NOT NULL DEFAULT '{}'
);

CREATE TABLE sync_runs (
  id            SERIAL PRIMARY KEY,
  trigger       TEXT NOT NULL,
  started_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at   TIMESTAMPTZ,
  boards_ok     INTEGER NOT NULL DEFAULT 0,
  boards_failed INTEGER NOT NULL DEFAULT 0,
  jobs_new      INTEGER NOT NULL DEFAULT 0
);

-- Single-row candidate profile (preferences + facts I provide)
CREATE TABLE profile (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  data       JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE settings (
  key   TEXT PRIMARY KEY,
  value JSONB NOT NULL
);

CREATE TABLE resumes (
  variant     TEXT PRIMARY KEY CHECK (variant IN ('backend','fullstack')),
  filename    TEXT,
  stored_name TEXT,
  mime        TEXT,
  size_bytes  INTEGER,
  summary     TEXT NOT NULL DEFAULT '',
  uploaded_at TIMESTAMPTZ
);
INSERT INTO resumes (variant) VALUES ('backend'), ('fullstack');

CREATE TABLE answers (
  id         SERIAL PRIMARY KEY,
  question   TEXT NOT NULL,
  answer     TEXT NOT NULL DEFAULT '',
  tags       TEXT[] NOT NULL DEFAULT '{}',
  always_show BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
