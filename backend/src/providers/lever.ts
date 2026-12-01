import { FeedError, fetchJson, isWebUrl, type FeedResult, type FetchOptions, type NormalizedJob, type Region } from './types.js';
import { htmlToText } from './text.js';

// Lever Postings API (public, no auth): https://github.com/lever/postings-api
// GET /v0/postings/{site}?mode=json&skip=X&limit=Y -> [posting, ...]. There is no total count in the response.
export const LEVER_PAGE_SIZE = 100;
const MAX_PAGES = 200;

export function leverFeedUrl(site: string, region: Region, skip = 0): string {
  const host = region === 'eu' ? 'api.eu.lever.co' : 'api.lever.co';
  return `https://${host}/v0/postings/${encodeURIComponent(site)}?mode=json&skip=${skip}&limit=${LEVER_PAGE_SIZE}`;
}

interface LeverPosting {
  id?: string;
  text?: string;
  createdAt?: number;
  hostedUrl?: string;
  applyUrl?: string;
  workplaceType?: string;
  country?: string | null;
  categories?: { location?: string; allLocations?: string[]; team?: string; department?: string; commitment?: string };
  descriptionPlain?: string;
  description?: string;
  lists?: { text?: string; content?: string }[];
  additionalPlain?: string;
}

export function normalizeLever(body: unknown, company: string): FeedResult {
  if (!Array.isArray(body)) throw new FeedError('Unexpected Lever response shape (expected an array)');
  const out: NormalizedJob[] = [];
  for (const p of body as LeverPosting[]) {
    if (!p?.id || !p.text || !isWebUrl(p.hostedUrl)) continue;
    const c = p.categories ?? {};
    const locs = c.allLocations?.length ? c.allLocations : c.location ? [c.location] : [];
    const listText = (p.lists ?? [])
      .map((l) => `${l.text ?? ''}\n${htmlToText(l.content ?? '')}`)
      .join('\n\n');
    const descriptionText = [p.descriptionPlain?.trim() || htmlToText(p.description ?? ''), listText, p.additionalPlain ?? '']
      .filter((s) => s && s.trim())
      .join('\n\n')
      .trim();
    out.push({
      externalId: p.id,
      company,
      title: p.text.trim(),
      location: locs.join('; '),
      workplaceType: p.workplaceType && p.workplaceType !== 'unspecified' ? p.workplaceType : null,
      country: p.country ?? null,
      department: [c.department, c.team].filter(Boolean).join(' / ') || null,
      descriptionText,
      applyUrl: isWebUrl(p.applyUrl) ? p.applyUrl : `${p.hostedUrl.replace(/\/$/, '')}/apply`,
      postingUrl: p.hostedUrl,
      // Lever's createdAt is epoch milliseconds (posting creation time); it is the closest thing to a publication date.
      publishedAt: typeof p.createdAt === 'number' ? new Date(p.createdAt) : null,
      sourceUpdatedAt: null,
    });
  }
  const skipped = (body as unknown[]).length - out.length;
  return {
    jobs: out,
    complete: skipped === 0,
    warning: skipped ? `${skipped} malformed postings skipped; missing jobs were not marked inactive` : undefined,
  };
}

export async function fetchLever(site: string, region: Region, company: string, opts: FetchOptions) {
  const { postings, complete } = await fetchAllPages((skip) => fetchJson(leverFeedUrl(site, region, skip), opts));
  const feed = normalizeLever(postings, company);
  if (complete) return feed;
  return {
    ...feed,
    complete: false,
    warning: feed.warning ?? 'The Lever list changed or was cut short while being read; missing jobs were not marked inactive',
  };
}

/**
 * Reads every page. Each page starts on the last posting of the previous one: if that posting is not there, the
 * list shifted between requests and a posting may have been skipped, so the result is not treated as complete.
 * Reading stops only when a page holds nothing but that overlap, so a server that caps pages below our limit is
 * handled too. Any failed request throws, so a partly read feed is never applied.
 */
export async function fetchAllPages(
  fetchPage: (skip: number) => Promise<unknown>,
): Promise<{ postings: unknown[]; complete: boolean }> {
  const postings: unknown[] = [];
  const seen = new Set<string>();
  let complete = true;
  let skip = 0;
  let previousLast: string | undefined;

  for (let n = 0; n < MAX_PAGES; n++) {
    const page = await fetchPage(skip);
    if (!Array.isArray(page)) throw new FeedError('Unexpected Lever response shape (expected an array)');
    const ids = page.map((p) => (typeof p?.id === 'string' && p.id ? (p.id as string) : undefined));

    if (n === 0 && page.length === 0) return { postings, complete };
    if (n > 0 && (previousLast === undefined || ids[0] !== previousLast)) complete = false;

    let added = 0;
    page.forEach((p, i) => {
      const id = ids[i];
      if (id === undefined) {
        complete = false; // malformed posting: cannot be tracked
      } else if (!seen.has(id)) {
        seen.add(id);
        postings.push(p);
        added++;
      } else if (n === 0 || i > 0) {
        complete = false; // a repeat anywhere but the expected overlap
      }
    });

    if (n > 0 && page.length <= 1) return { postings, complete };
    if (added === 0) return { postings, complete: false }; // no progress, e.g. `skip` is being ignored
    previousLast = ids[ids.length - 1];
    skip += page.length - 1;
  }
  return { postings, complete: false };
}
