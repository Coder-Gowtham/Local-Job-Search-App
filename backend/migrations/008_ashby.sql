-- Allow Ashby boards and jobs. Existing rows aren't changed.
ALTER TABLE boards
  DROP CONSTRAINT boards_provider_check,
  ADD CONSTRAINT boards_provider_check CHECK (provider IN ('greenhouse', 'lever', 'ashby'));

ALTER TABLE jobs
  DROP CONSTRAINT jobs_provider_check,
  ADD CONSTRAINT jobs_provider_check CHECK (provider IN ('greenhouse', 'lever', 'ashby', 'manual'));
