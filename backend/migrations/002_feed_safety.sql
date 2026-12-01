-- How many complete-but-empty feeds in a row a board has returned (jobs are closed only on the second).
ALTER TABLE boards ADD COLUMN empty_feed_streak INTEGER NOT NULL DEFAULT 0;

-- Keep the latest error after a board recovers, and record when it was resolved (NULL = still current).
ALTER TABLE boards ADD COLUMN last_error_resolved_at TIMESTAMPTZ;
