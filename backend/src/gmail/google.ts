import type { Fetcher } from '../providers/index.js';

/**
 * The only code that talks to Google. Errors carry fixed messages and never include anything from a request or
 * response, because those can contain tokens, email addresses or email content.
 */
export const SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';
/** Optional, and asked for only when replies are turned on. The app uses it only for replies, though Google allows any email. */
export const SEND_SCOPE = 'https://www.googleapis.com/auth/gmail.send';
export const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const API_URL = 'https://gmail.googleapis.com/gmail/v1/users/me';

export type GoogleErrorKind = 'unauthorized' | 'invalid_grant' | 'not_found' | 'rate_limited' | 'setup' | 'unavailable' | 'no_permission' | 'rejected';

export class GoogleError extends Error {
  constructor(
    public kind: GoogleErrorKind,
    message: string,
  ) {
    super(message);
  }
}

export interface Tokens { accessToken: string; expiresInSeconds: number; refreshToken?: string; scopes: string[] }

export interface GmailPart {
  mimeType?: string;
  filename?: string;
  headers?: { name?: string; value?: string }[];
  body?: { data?: string; attachmentId?: string; size?: number };
  parts?: GmailPart[];
}
export interface GmailMessage { id: string; labelIds?: string[]; internalDate?: string; payload?: GmailPart }
export interface GmailThread { id: string; messages?: GmailMessage[] }

interface Options { clientId: string; clientSecret: string; fetcher?: Fetcher; timeoutMs: number }

export class GoogleClient {
  constructor(private options: Options) {}

  private async request(url: string, init: RequestInit): Promise<{ status: number; body: any }> {
    try {
      const res = await (this.options.fetcher ?? fetch)(url, {
        ...init,
        redirect: 'error', // never pass a token on to another address
        signal: AbortSignal.timeout(this.options.timeoutMs),
      });
      const text = await res.text();
      let body: unknown = null;
      try {
        body = JSON.parse(text);
      } catch {
        /* not JSON: only the status is used */
      }
      return { status: res.status, body };
    } catch {
      throw new GoogleError('unavailable', "Couldn't reach Google. Check your connection and try again.");
    }
  }

  private async token(params: Record<string, string>): Promise<Tokens> {
    const { status, body } = await this.request(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: this.options.clientId,
        client_secret: this.options.clientSecret,
        ...params,
      }).toString(),
    });
    if (status === 200 && typeof body?.access_token === 'string') {
      return {
        accessToken: body.access_token,
        expiresInSeconds: Number(body.expires_in) || 0,
        refreshToken: typeof body.refresh_token === 'string' ? body.refresh_token : undefined,
        scopes: String(body.scope ?? '').split(' '),
      };
    }
    if (body?.error === 'invalid_grant') throw new GoogleError('invalid_grant', 'Google no longer accepts this connection.');
    if (status >= 400 && status < 500 && status !== 429)
      throw new GoogleError('setup', 'Google rejected the sign-in settings. Check the client ID, client secret and redirect URL.');
    throw new GoogleError('unavailable', 'Google is having a problem. Try again shortly.');
  }

  exchangeCode(code: string, verifier: string, redirectUri: string): Promise<Tokens> {
    return this.token({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirectUri });
  }

  refresh(refreshToken: string): Promise<Tokens> {
    return this.token({ grant_type: 'refresh_token', refresh_token: refreshToken });
  }

  /** Returns whether Google confirmed that access was removed. Never throws. */
  async revoke(token: string): Promise<boolean> {
    try {
      const { status } = await this.request(REVOKE_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token }).toString(),
      });
      return status === 200;
    } catch {
      return false;
    }
  }

  private apiError(status: number, body: any): GoogleError {
    const reason: unknown = body?.error?.errors?.[0]?.reason;
    const limited = status === 429 || (status === 403 && typeof reason === 'string' && /rateLimitExceeded|quotaExceeded/i.test(reason));
    if (status === 401) return new GoogleError('unauthorized', 'Google no longer accepts this connection.');
    if (status === 403 && reason === 'insufficientPermissions')
      return new GoogleError('no_permission', "Google hasn't allowed replies for this account. Turn them on again under Manage accounts.");
    if (status === 404) return new GoogleError('not_found', 'That conversation is no longer in Gmail.');
    if (limited) return new GoogleError('rate_limited', "Gmail's request limit was reached. Wait a minute and try again.");
    if (status === 403) return new GoogleError('setup', 'Google refused access. Check that the Gmail API is turned on in your Google project.');
    return new GoogleError('unavailable', 'Gmail is having a problem. Try again shortly.');
  }

  /**
   * Sends an email and returns the conversation Gmail put it in. It's never retried here, because sending twice would
   * deliver two emails. 'unavailable' means it might have been sent. Any other error means Google refused it.
   */
  async send(accessToken: string, threadId: string, raw: string): Promise<string> {
    const { status, body } = await this.request(`${API_URL}/messages/send`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ raw, threadId }),
    });
    if (status === 200 && typeof body?.id === 'string') return typeof body.threadId === 'string' ? body.threadId : '';
    if (status === 400 || status === 413) throw new GoogleError('rejected', 'Gmail rejected this reply, so it was not sent. Reply in Gmail instead.');
    throw this.apiError(status, body);
  }

  /** Reads from the Gmail API. Reads are safe to repeat, so a brief failure is retried once. */
  private async get(accessToken: string, path: string, params: [string, string][] = [], retry = true): Promise<any> {
    const query = params.length ? `?${new URLSearchParams(params)}` : '';
    let failure: GoogleError;
    try {
      const { status, body } = await this.request(`${API_URL}${path}${query}`, {
        headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
      });
      if (status === 200 && body && typeof body === 'object') return body;
      const error = this.apiError(status, body);
      throw error.kind === 'no_permission' ? new GoogleError('unauthorized', 'Gmail read access was not granted.') : error;
    } catch (err) {
      failure = err as GoogleError;
    }
    if (!retry || failure.kind !== 'unavailable') throw failure;
    return this.get(accessToken, path, params, false);
  }

  async emailAddress(accessToken: string): Promise<string> {
    const { emailAddress } = await this.get(accessToken, '/profile');
    if (typeof emailAddress !== 'string' || !emailAddress) throw new GoogleError('unavailable', 'Google did not return the account address.');
    return emailAddress;
  }

  async labels(accessToken: string): Promise<{ id: string; name: string; type?: string }[]> {
    return (await this.get(accessToken, '/labels')).labels ?? [];
  }

  async listThreads(accessToken: string, by: { labelId: string } | { q: string }, max: number, pageToken?: string) {
    const params: [string, string][] = [['maxResults', String(max)]];
    params.push('labelId' in by ? ['labelIds', by.labelId] : ['q', by.q]);
    if (pageToken) params.push(['pageToken', pageToken]);
    const body = await this.get(accessToken, '/threads', params);
    return {
      ids: ((body.threads ?? []) as { id: string }[]).map((t) => t.id),
      nextPageToken: typeof body.nextPageToken === 'string' ? body.nextPageToken : null,
    };
  }

  /** 'metadata' returns only the named headers, and no content. */
  thread(accessToken: string, id: string, format: 'full' | 'metadata', headerNames = ['From', 'Subject']): Promise<GmailThread> {
    const headers: [string, string][] = format === 'metadata' ? headerNames.map((h) => ['metadataHeaders', h]) : [];
    return this.get(accessToken, `/threads/${encodeURIComponent(id)}`, [['format', format], ...headers]);
  }
}
