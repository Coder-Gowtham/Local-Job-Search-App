import type { ThreadSummary } from './api';

/** What's been loaded from one account so far. */
export interface Feed {
  threads: ThreadSummary[];
  next: string | null;
  labelFound: boolean;
  loading: boolean;
  error: string | null;
}

export const EMPTY_FEED: Feed = { threads: [], next: null, labelFound: true, loading: true, error: null };

/**
 * Combines several accounts' conversations, newest first. Accounts load a page at a time, so an account that has
 * more to load may be missing conversations older than the oldest one loaded. The combined list stops at that
 * point, so it never has hidden gaps. Loading more extends it.
 */
export function mergeFeeds(feeds: Feed[]): ThreadSummary[] {
  let cutoff = '';
  for (const feed of feeds) {
    if (!feed.next) continue;
    const dates = feed.threads.map((t) => t.date ?? '').filter(Boolean).sort();
    if (dates.length && dates[0] > cutoff) cutoff = dates[0];
  }
  return feeds
    .flatMap((f) => f.threads)
    .filter((t) => (t.date ?? '') >= cutoff)
    .sort((a, b) => (b.date ?? '').localeCompare(a.date ?? ''));
}
