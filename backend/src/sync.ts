import { withTransaction, type Db } from './db.js';
import { scoreJob } from './matching.js';
import { getProfile, type Profile } from './profile.js';
import { fetchBoard, type FeedResult, type Fetcher, type ProviderId, type Region } from './providers/index.js';

export interface BoardRow {
  id: number;
  provider: ProviderId;
  board_token: string;
  region: Region;
  name: string;
  enabled: boolean;
  initial_sync_done: boolean;
  empty_feed_streak: number;
}

export interface BoardSyncResult {
  boardId: number;
  name: string;
  ok: boolean;
  error?: string;
  warning?: string;
  fetched: number;
  newJobs: number;
  deactivated: number;
}

export interface SyncSummary {
  skipped?: 'already_running';
  runId?: number;
  results: BoardSyncResult[];
}

export interface SyncDeps {
  db: Db;
  timeoutMs: number;
  fetcher?: Fetcher;
  log?: (msg: string) => void;
}

export function scoreColumns(job: Parameters<typeof scoreJob>[0], profile: Profile) {
  const m = scoreJob(job, profile);
  return [m.score, JSON.stringify(m.reasons), JSON.stringify(m.flags), m.locationClass, m.recommendedResume] as const;
}

/** Upserts one successfully fetched feed in a single transaction. */
async function applyFeed(
  db: Db,
  board: BoardRow,
  feed: FeedResult,
  profile: Profile,
): Promise<{ newJobs: number; deactivated: number; warning?: string }> {
  const { jobs, complete } = feed;
  return withTransaction(db, async (client) => {
    let newJobs = 0;
    const seenIds: string[] = [];
    for (const j of jobs) {
      seenIds.push(j.externalId);
      const s = scoreColumns(j, profile);
      // first_seen_at, seen_by_user_at and initial_import are only set on insert; application status lives elsewhere.
      const { rows } = await client.query(
        `INSERT INTO jobs (provider, board_token, external_id, board_id, company, title, location, workplace_type, country,
                           department, description_text, apply_url, posting_url, published_at, source_updated_at,
                           initial_import, match_score, match_reasons, match_flags, location_class, recommended_resume)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)
         ON CONFLICT (provider, board_token, external_id) DO UPDATE SET
           board_id = EXCLUDED.board_id, company = EXCLUDED.company, title = EXCLUDED.title, location = EXCLUDED.location,
           workplace_type = EXCLUDED.workplace_type, country = EXCLUDED.country, department = EXCLUDED.department,
           description_text = EXCLUDED.description_text, apply_url = EXCLUDED.apply_url, posting_url = EXCLUDED.posting_url,
           published_at = COALESCE(EXCLUDED.published_at, jobs.published_at), source_updated_at = EXCLUDED.source_updated_at,
           last_seen_at = now(), is_active = TRUE, inactive_since = NULL,
           match_score = EXCLUDED.match_score, match_reasons = EXCLUDED.match_reasons, match_flags = EXCLUDED.match_flags,
           location_class = EXCLUDED.location_class, recommended_resume = EXCLUDED.recommended_resume
         RETURNING (xmax = 0) AS inserted`,
        [
          board.provider, board.board_token, j.externalId, board.id, j.company || board.name, j.title, j.location,
          j.workplaceType, j.country, j.department, j.descriptionText, j.applyUrl, j.postingUrl, j.publishedAt,
          j.sourceUpdatedAt, !board.initial_sync_done, ...s,
        ],
      );
      if (rows[0].inserted) newJobs++;
    }
    let deactivated = 0;
    let warning = feed.warning;
    // An empty feed may be a provider glitch, so it must be seen on two successful checks in a row before closing jobs.
    const emptyStreak = complete && jobs.length === 0 ? board.empty_feed_streak + 1 : 0;
    if (emptyStreak === 1) {
      const open = await client.query(
        'SELECT 1 FROM jobs WHERE provider = $1 AND board_token = $2 AND is_active LIMIT 1',
        [board.provider, board.board_token],
      );
      if (open.rowCount) warning ??= 'Feed was unexpectedly empty; jobs stay open unless the next check is empty too';
    }
    if (complete && emptyStreak !== 1) {
      const res = await client.query(
        `UPDATE jobs SET is_active = FALSE, inactive_since = now()
         WHERE provider = $1 AND board_token = $2 AND is_active AND NOT (external_id = ANY($3::text[]))`,
        [board.provider, board.board_token, seenIds],
      );
      deactivated = res.rowCount ?? 0;
    }
    // A clean success keeps the latest error for reference and records when it was resolved.
    await client.query(
      `UPDATE boards SET last_checked_at = now(), last_success_at = now(), last_job_count = $2,
              initial_sync_done = TRUE, empty_feed_streak = $3,
              last_error = COALESCE($4::text, last_error),
              last_error_at = CASE WHEN $4::text IS NOT NULL THEN now() ELSE last_error_at END,
              last_error_resolved_at = CASE
                WHEN $4::text IS NOT NULL OR last_error IS NULL THEN NULL
                ELSE COALESCE(last_error_resolved_at, now()) END
       WHERE id = $1`,
      [board.id, jobs.length, emptyStreak, warning ? `Warning: ${warning}` : null],
    );
    return { newJobs, deactivated, warning };
  });
}

export async function syncBoard(deps: SyncDeps, board: BoardRow, profile: Profile): Promise<BoardSyncResult> {
  const base = { boardId: board.id, name: board.name, fetched: 0, newJobs: 0, deactivated: 0 };
  try {
    const feed = await fetchBoard(
      { provider: board.provider, boardToken: board.board_token, region: board.region },
      board.name,
      { fetcher: deps.fetcher, timeoutMs: deps.timeoutMs },
    );
    const applied = await applyFeed(deps.db, board, feed, profile);
    return { ...base, ok: true, fetched: feed.jobs.length, ...applied };
  } catch (err) {
    const msg = (err as Error).message.slice(0, 500);
    // Existing jobs for this board are left untouched.
    await deps.db.query(
      `UPDATE boards SET last_checked_at = now(), last_error = $2, last_error_at = now(), last_error_resolved_at = NULL,
              empty_feed_streak = 0
       WHERE id = $1`,
      [board.id, msg],
    );
    return { ...base, ok: false, error: msg };
  }
}

let running = false;
export function isSyncRunning() {
  return running;
}

/** Syncs enabled boards (or just `onlyBoardId`). Never runs two syncs at once. */
export async function syncAll(deps: SyncDeps, trigger: string, onlyBoardId?: number): Promise<SyncSummary> {
  if (running) return { skipped: 'already_running', results: [] };
  running = true;
  try {
    const profile = await getProfile(deps.db);
    const { rows: boards } = await deps.db.query<BoardRow>(
      onlyBoardId ? 'SELECT * FROM boards WHERE id = $1' : 'SELECT * FROM boards WHERE enabled ORDER BY id',
      onlyBoardId ? [onlyBoardId] : [],
    );
    const run = await deps.db.query('INSERT INTO sync_runs (trigger) VALUES ($1) RETURNING id', [trigger]);
    const runId: number = run.rows[0].id;
    const results: BoardSyncResult[] = [];
    // Small concurrency so one slow board doesn't hold up the rest.
    const queue = [...boards];
    await Promise.all(
      Array.from({ length: Math.min(3, queue.length) }, async () => {
        for (let b = queue.shift(); b; b = queue.shift()) results.push(await syncBoard(deps, b, profile));
      }),
    );
    const ok = results.filter((r) => r.ok).length;
    const newJobs = results.reduce((n, r) => n + r.newJobs, 0);
    await deps.db.query(
      'UPDATE sync_runs SET finished_at = now(), boards_ok = $2, boards_failed = $3, jobs_new = $4 WHERE id = $1',
      [runId, ok, results.length - ok, newJobs],
    );
    deps.log?.(`sync(${trigger}): ${ok}/${results.length} boards ok, ${newJobs} new jobs`);
    return { runId, results };
  } finally {
    running = false;
  }
}

/** Re-scores every job after the profile/preferences change. */
export async function rescoreAll(db: Db): Promise<number> {
  const profile = await getProfile(db);
  const { rows } = await db.query(
    'SELECT id, title, company, location, workplace_type, country, description_text FROM jobs',
  );
  for (const r of rows) {
    const s = scoreColumns(
      {
        title: r.title, company: r.company, location: r.location, workplaceType: r.workplace_type,
        country: r.country, descriptionText: r.description_text,
      },
      profile,
    );
    await db.query(
      `UPDATE jobs SET match_score=$2, match_reasons=$3, match_flags=$4, location_class=$5, recommended_resume=$6 WHERE id=$1`,
      [r.id, ...s],
    );
  }
  return rows.length;
}

// --- scheduler --------------------------------------------------------------
export async function getIntervalMinutes(db: Db, fallback: number): Promise<number> {
  const { rows } = await db.query("SELECT value FROM settings WHERE key = 'sync_interval_minutes'");
  const v = Number(rows[0]?.value);
  return Number.isFinite(v) && v >= 1 ? v : fallback;
}

export class Scheduler {
  private timer: NodeJS.Timeout | null = null;
  nextRunAt: Date | null = null;

  constructor(
    private deps: SyncDeps,
    private fallbackMinutes: number,
  ) {}

  async start(runNow: boolean) {
    if (runNow) await this.tick('startup');
    else await this.schedule();
  }

  /** Re-reads the interval and schedules the next run (call after the interval setting changes). */
  async schedule() {
    if (this.timer) clearTimeout(this.timer);
    const minutes = await getIntervalMinutes(this.deps.db, this.fallbackMinutes);
    this.nextRunAt = new Date(Date.now() + minutes * 60_000);
    this.timer = setTimeout(() => void this.tick('scheduled'), minutes * 60_000);
    this.timer.unref?.();
  }

  private async tick(trigger: string) {
    try {
      await syncAll(this.deps, trigger);
    } catch (err) {
      this.deps.log?.(`sync failed: ${(err as Error).message}`);
    } finally {
      await this.schedule().catch((e) => this.deps.log?.(`schedule failed: ${(e as Error).message}`));
    }
  }

  stop() {
    if (this.timer) clearTimeout(this.timer);
  }
}
