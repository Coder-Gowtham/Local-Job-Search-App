/**
 * Handles coming back from Google's sign-in page. main.tsx imports this before anything else, so the one-time code
 * is removed from the address bar and browser history before the app starts. It's only kept in memory.
 */
export interface OAuthReturn {
  code: string | null;
  state: string | null;
  error: string | null;
}

let pending: OAuthReturn | null = null;

if (location.pathname === '/oauth/callback') {
  const p = new URLSearchParams(location.search);
  pending = { code: p.get('code'), state: p.get('state'), error: p.get('error') };
  history.replaceState(null, '', '/#inbox');
}

/** Returns what Google sent back, once only. */
export function takeOAuthReturn(): OAuthReturn | null {
  const result = pending;
  pending = null;
  return result;
}
