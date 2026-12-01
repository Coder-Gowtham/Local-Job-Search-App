-- To-do list. due_date is a calendar day with no time or timezone. done_at is NULL while the task is open.
CREATE TABLE todos (
  id         SERIAL PRIMARY KEY,
  title      TEXT NOT NULL CHECK (btrim(title) <> ''),
  notes      TEXT NOT NULL DEFAULT '',
  due_date   DATE,
  done_at    TIMESTAMPTZ,
  job_id     INTEGER REFERENCES jobs(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX todos_job_idx ON todos (job_id);
