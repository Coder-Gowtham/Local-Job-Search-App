export const PROVIDERS = ['greenhouse', 'lever', 'ashby'] as const;
export type ProviderId = (typeof PROVIDERS)[number];
export type Region = 'global' | 'eu';

export interface BoardRef {
  provider: ProviderId;
  boardToken: string;
  region: Region;
}

export interface NormalizedJob {
  externalId: string;
  company: string;
  title: string;
  location: string;
  workplaceType: string | null;
  country: string | null;
  department: string | null;
  descriptionText: string;
  applyUrl: string;
  postingUrl: string;
  publishedAt: Date | null;
  sourceUpdatedAt: Date | null;
}

export interface FeedResult {
  jobs: NormalizedJob[];
  /** True only when we are confident the feed lists every open posting (safe to deactivate missing ones). */
  complete: boolean;
  companyName?: string;
  warning?: string;
}

export type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;

export interface FetchOptions {
  fetcher?: Fetcher;
  timeoutMs: number;
}

/** Feed links are shown as clickable links, so only normal web addresses are accepted (not javascript:, data: etc.). */
export function isWebUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    return ['http:', 'https:'].includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

/** A date from a feed, or null if it's missing or invalid. */
export function parseDate(value: unknown): Date | null {
  if (typeof value !== 'string' || !value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

export class FeedError extends Error {
  constructor(
    message: string,
    public status?: number,
  ) {
    super(message);
  }
}

export async function fetchJson(url: string, opts: FetchOptions): Promise<unknown> {
  const fetcher = opts.fetcher ?? fetch;
  let res: Response;
  try {
    res = await fetcher(url, {
      headers: { Accept: 'application/json', 'User-Agent': 'local-job-search-assistant/0.1' },
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
  } catch (err) {
    const e = err as Error;
    if (e.name === 'TimeoutError' || e.name === 'AbortError') {
      throw new FeedError(`Request timed out after ${opts.timeoutMs} ms`);
    }
    throw new FeedError(`Network error: ${e.message}`);
  }
  if (res.status === 404) throw new FeedError('Board not found (HTTP 404) — check the board identifier', 404);
  if (res.status === 429) throw new FeedError('Rate limited by provider (HTTP 429)', 429);
  if (!res.ok) throw new FeedError(`Provider returned HTTP ${res.status}`, res.status);
  try {
    return await res.json();
  } catch {
    throw new FeedError('Provider returned invalid JSON');
  }
}
