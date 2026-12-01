import { FeedError, fetchJson, isWebUrl, type FeedResult, type FetchOptions, type NormalizedJob } from './types.js';
import { htmlToText } from './text.js';

// Greenhouse Job Board API (public, no auth): https://developers.greenhouse.io/job-board.html
// GET /v1/boards/{board_token}/jobs?content=true  -> { jobs: [...], meta: { total } }  (not paginated)
// EU-hosted boards (job-boards.eu.greenhouse.io) are served by this same host; there is no EU API host.
export function greenhouseFeedUrl(token: string): string {
  return `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(token)}/jobs?content=true`;
}

interface GhJob {
  id: number | string;
  title?: string;
  updated_at?: string;
  first_published?: string;
  location?: { name?: string };
  absolute_url?: string;
  content?: string;
  company_name?: string;
  departments?: { name?: string }[];
  offices?: { name?: string; location?: string }[];
}

function date(s: unknown): Date | null {
  if (typeof s !== 'string' || !s) return null;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function normalizeGreenhouse(body: unknown, fallbackCompany: string): FeedResult {
  if (!body || typeof body !== 'object' || !Array.isArray((body as { jobs?: unknown }).jobs)) {
    throw new FeedError('Unexpected Greenhouse response shape (no jobs array)');
  }
  const { jobs, meta } = body as { jobs: GhJob[]; meta?: { total?: number } };
  const out: NormalizedJob[] = [];
  let companyName: string | undefined;
  for (const j of jobs) {
    if (j?.id === undefined || !j.title || !isWebUrl(j.absolute_url)) continue;
    companyName ??= j.company_name;
    const officeLocs = (j.offices ?? []).map((o) => o.location || o.name).filter(Boolean);
    const location = j.location?.name || officeLocs.join('; ') || '';
    out.push({
      externalId: String(j.id),
      company: j.company_name || fallbackCompany,
      title: j.title.trim(),
      location,
      workplaceType: /remote/i.test(location) ? 'remote' : null,
      country: null,
      department: j.departments?.map((d) => d.name).filter(Boolean).join(', ') || null,
      descriptionText: htmlToText(j.content ?? ''),
      // Greenhouse's absolute_url is the official hosted posting, which includes the application form.
      applyUrl: j.absolute_url,
      postingUrl: j.absolute_url,
      publishedAt: date(j.first_published),
      sourceUpdatedAt: date(j.updated_at),
    });
  }
  const total = meta?.total;
  const skipped = jobs.length - out.length;
  const complete = skipped === 0 && (typeof total !== 'number' || total === jobs.length);
  return {
    jobs: out,
    complete,
    companyName,
    warning: complete
      ? undefined
      : `Feed looked incomplete (listed ${jobs.length}, meta.total ${total ?? 'n/a'}, malformed ${skipped}); missing jobs were not marked inactive`,
  };
}

export async function fetchGreenhouse(token: string, company: string, opts: FetchOptions) {
  return normalizeGreenhouse(await fetchJson(greenhouseFeedUrl(token), opts), company);
}
