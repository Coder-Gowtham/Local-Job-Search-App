import { fetchGreenhouse } from './greenhouse.js';
import { fetchLever } from './lever.js';
import type { BoardRef, FeedResult, FetchOptions, ProviderId, Region } from './types.js';

export * from './types.js';

export function fetchBoard(ref: BoardRef, company: string, opts: FetchOptions): Promise<FeedResult> {
  return ref.provider === 'greenhouse'
    ? fetchGreenhouse(ref.boardToken, company, opts)
    : fetchLever(ref.boardToken, ref.region, company, opts);
}

const TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/**
 * Accepts a careers URL, an API URL, "provider:token", or a bare token (with a provider hint).
 * Returns null if it cannot be recognised as a supported Greenhouse or Lever board.
 */
export function parseBoardInput(raw: string, providerHint?: ProviderId): BoardRef | null {
  const input = raw.trim();
  if (!input) return null;

  const prefixed = /^(greenhouse|lever)(-eu)?:([^\s/]+)$/i.exec(input);
  if (prefixed) {
    const token = prefixed[3];
    return TOKEN_RE.test(token)
      ? { provider: prefixed[1].toLowerCase() as ProviderId, boardToken: token, region: prefixed[2] ? 'eu' : 'global' }
      : null;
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
    } else if (url.searchParams.get('gh_jid') || url.searchParams.get('for')) {
      // Company-hosted page that embeds a Greenhouse board, e.g. ?for=acme
      const forParam = url.searchParams.get('for');
      if (forParam) {
        provider = 'greenhouse';
        token = forParam;
      }
    }
    if (provider && token && TOKEN_RE.test(token)) return { provider, boardToken: token, region };
    if (provider || /[/.]/.test(input)) return null;
  }

  if (providerHint && TOKEN_RE.test(input)) return { provider: providerHint, boardToken: input, region: 'global' };
  return null;
}
