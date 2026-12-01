import { FeedError, fetchJson, isWebUrl, parseDate, type FeedResult, type FetchOptions, type NormalizedJob } from './types.js';
import { htmlToText } from './text.js';

// Ashby Job Postings API (public, no auth): https://developers.ashbyhq.com/docs/public-job-posting-api
// GET /posting-api/job-board/{name} -> { jobs: [...], apiVersion }  (no paging or total is documented)
export function ashbyFeedUrl(name: string): string {
  return `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(name)}`;
}

interface AshbyPlace {
  location?: string | null;
  address?: { postalAddress?: { addressLocality?: string | null; addressCountry?: string | null } | null } | null;
}
interface AshbyJob extends AshbyPlace {
  /** Not in Ashby's documented fields, but real feeds include it. Jobs without one are skipped, never guessed. */
  id?: string;
  title?: string;
  department?: string | null;
  team?: string | null;
  secondaryLocations?: AshbyPlace[] | null;
  publishedAt?: string;
  isListed?: boolean;
  isRemote?: boolean | null;
  workplaceType?: string | null;
  jobUrl?: string;
  applyUrl?: string;
  descriptionPlain?: string;
  descriptionHtml?: string;
}

const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
const countryOf = (p: AshbyPlace | null) => text(p?.address?.postalAddress?.addressCountry);
const isIndia = (country: string) => /^(in|ind|india)$/i.test(country);

/** The location's name. In India, the city and country are added if the name leaves them out (e.g. "Head office"). */
function placeName(p: AshbyPlace | null): string {
  let name = text(p?.location);
  if (!isIndia(countryOf(p))) return name;
  for (const part of [text(p?.address?.postalAddress?.addressLocality), 'India'])
    if (part && !name.toLowerCase().includes(part.toLowerCase())) name = name ? `${name}, ${part}` : part;
  return name;
}

/** Real feeds also set `isRemote` to true for hybrid jobs, so it's used only when `workplaceType` is missing. */
function workplace(j: AshbyJob): string | null {
  const type = text(j.workplaceType).toLowerCase();
  if (type) return type === 'onsite' ? 'on-site' : type;
  return j.isRemote === true ? 'remote' : null;
}

export function normalizeAshby(body: unknown, company: string): FeedResult {
  if (!body || typeof body !== 'object' || !Array.isArray((body as { jobs?: unknown }).jobs)) {
    throw new FeedError('Unexpected Ashby response shape (no jobs array)');
  }
  const out: NormalizedJob[] = [];
  const seen = new Set<string>();
  let skipped = 0;
  for (const j of (body as { jobs: (AshbyJob | null)[] }).jobs) {
    if (j?.isListed === false) continue; // only meant for people with a direct link
    const id = text(j?.id);
    const title = text(j?.title);
    if (!j || !id || !title || !isWebUrl(j.jobUrl) || seen.has(id)) {
      skipped++;
      continue;
    }
    seen.add(id);
    const places: (AshbyPlace | null)[] = [j, ...(Array.isArray(j.secondaryLocations) ? j.secondaryLocations : [])];
    out.push({
      externalId: id,
      company,
      title,
      location: [...new Set(places.map(placeName).filter(Boolean))].join('; '),
      workplaceType: workplace(j),
      // Matching expects the code IN for India. A job that is open in India counts, even if its main location isn't there.
      country: places.some((p) => isIndia(countryOf(p))) ? 'IN' : countryOf(j) || null,
      department: [...new Set([text(j.department), text(j.team)].filter(Boolean))].join(' / ') || null,
      descriptionText: text(j.descriptionPlain) || htmlToText(text(j.descriptionHtml)),
      applyUrl: isWebUrl(j.applyUrl) ? j.applyUrl : j.jobUrl,
      postingUrl: j.jobUrl,
      publishedAt: parseDate(j.publishedAt),
      sourceUpdatedAt: null,
    });
  }
  // There's no total to check against, so this can't detect a list that looks valid but was cut short.
  return {
    jobs: out,
    complete: skipped === 0,
    warning: skipped ? `${skipped} malformed or repeated jobs skipped; missing jobs were not marked inactive` : undefined,
  };
}

export async function fetchAshby(name: string, company: string, opts: FetchOptions) {
  return normalizeAshby(await fetchJson(ashbyFeedUrl(name), opts), company);
}
