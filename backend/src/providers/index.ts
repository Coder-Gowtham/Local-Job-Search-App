import { fetchAshby } from './ashby.js';
import { fetchGreenhouse } from './greenhouse.js';
import { fetchLever } from './lever.js';
import type { BoardRef, FeedResult, FetchOptions, ProviderId, Region } from './types.js';

export * from './types.js';

export function fetchBoard(ref: BoardRef, company: string, opts: FetchOptions): Promise<FeedResult> {
  switch (ref.provider) {
    case 'greenhouse':
      return fetchGreenhouse(ref.boardToken, company, opts);
    case 'lever':
      return fetchLever(ref.boardToken, ref.region, company, opts);
    case 'ashby':
      return fetchAshby(ref.boardToken, company, opts);
  }
}

const TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const ASHBY_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,99}$/; // Ashby names can contain spaces

function boardRef(provider: ProviderId, token: string, region: Region): BoardRef | null {
  if (provider !== 'ashby') return TOKEN_RE.test(token) ? { provider, boardToken: token, region } : null;
  // Ashby ignores letter case, so one spelling is saved to stop the same board being added twice. It has no regions.
  return ASHBY_NAME_RE.test(token) ? { provider, boardToken: token.toLowerCase(), region: 'global' } : null;
}

/**
 * Accepts a careers URL, an API URL, "provider:token", or a bare token (with a provider hint).
 * Returns null if it cannot be recognised as a supported board.
 */
export function parseBoardInput(raw: string, providerHint?: ProviderId): BoardRef | null {
  const input = raw.trim();
  if (!input) return null;

  const prefixed = /^(?:(greenhouse|lever)(-eu)?|(ashby)):([^\s/]+)$/i.exec(input);
  if (prefixed) {
    return boardRef((prefixed[1] ?? prefixed[3]).toLowerCase() as ProviderId, prefixed[4], prefixed[2] ? 'eu' : 'global');
  }

  let url: URL | null = null;
  try {
    url = new URL(/^https?:\/\//i.test(input) ? input : `https://${input}`);
  } catch {
    url = null;
  }

  if (url && url.hostname.includes('.')) {
    const host = url.hostname.toLowerCase();
    const parts = url.pathname.split('/').filter(Boolean);
    const region: Region = /\.eu\./.test(host) ? 'eu' : 'global';
    let token: string | undefined;
    let provider: ProviderId | undefined;

    if (/(^|\.)greenhouse\.io$/.test(host)) {
      provider = 'greenhouse';
      if (host.startsWith('boards-api')) {
        // /v1/boards/{token}/jobs
        const i = parts.indexOf('boards');
        token = i >= 0 ? parts[i + 1] : undefined;
      } else if (parts[0] === 'embed') {
        token = url.searchParams.get('for') ?? undefined;
      } else {
        token = parts[0];
      }
    } else if (/(^|\.)lever\.co$/.test(host)) {
      provider = 'lever';
      if (host.startsWith('api')) {
        const i = parts.indexOf('postings');
        token = i >= 0 ? parts[i + 1] : undefined;
      } else {
        token = parts[0];
      }
    } else if (host === 'jobs.ashbyhq.com' || host === 'api.ashbyhq.com') {
      provider = 'ashby';
      // /{name}/{job} or /posting-api/job-board/{name}
      const part = host === 'jobs.ashbyhq.com' ? parts[0] : parts[0] === 'posting-api' && parts[1] === 'job-board' ? parts[2] : undefined;
      try {
        token = part && decodeURIComponent(part);
      } catch {
        return null; // invalid % encoding
      }
    } else if (url.searchParams.get('gh_jid') || url.searchParams.get('for')) {
      // Company-hosted page that embeds a Greenhouse board, e.g. ?for=acme
      const forParam = url.searchParams.get('for');
      if (forParam) {
        provider = 'greenhouse';
        token = forParam;
      }
    }
    const ref = provider && token ? boardRef(provider, token, region) : null;
    if (ref) return ref;
    if (provider || /[/.]/.test(input)) return null;
  }

  return providerHint ? boardRef(providerHint, input, 'global') : null;
}
