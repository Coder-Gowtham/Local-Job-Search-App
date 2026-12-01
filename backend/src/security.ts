import type { RequestHandler } from 'express';

// Only names that always mean this computer. This blocks DNS rebinding, where a malicious site points its own
// domain at 127.0.0.1: the browser still sends that domain as the Host.
const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/i;

export const checkHost: RequestHandler = (req, res, next) => {
  if (!LOCAL_HOST.test(req.headers.host ?? '')) {
    res.status(403).json({ error: 'Open this app at http://localhost or http://127.0.0.1' });
    return;
  }
  next();
};

export const securityHeaders: RequestHandler = (_req, res, next) => {
  res.set({
    // Only this app's own files can run or load. This also blocks javascript: links.
    'Content-Security-Policy':
      "default-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
  });
  next();
};

export const apiHeaders: RequestHandler = (_req, res, next) => {
  res.set({
    'Cache-Control': 'no-store', // keep personal data out of the browser cache
    // API responses aren't pages. A full policy here can stop browsers showing a résumé PDF.
    'Content-Security-Policy': "frame-ancestors 'none'",
  });
  next();
};

/**
 * Accepts API requests only from this app's own page (CSRF protection). SameSite cookies aren't enough: browsers
 * treat every localhost port as the same site and send our cookie to all of them, so another local web server
 * could make requests using it. The Origin must therefore match the exact host and port this request was sent to.
 * Use after checkHost, which makes sure the Host can be trusted for that comparison.
 */
export const checkSameOrigin: RequestHandler = (req, res, next) => {
  const site = req.get('sec-fetch-site');
  const origin = req.get('origin');
  const changesData = req.method !== 'GET' && req.method !== 'HEAD';

  const crossSite = site !== undefined && site !== 'same-origin' && site !== 'none';
  const wrongOrigin = origin !== undefined && origin !== `http://${req.headers.host}`.toLowerCase();
  // Browsers always send Origin here, and other origins can't add this header without a CORS preflight, which we refuse.
  const unproven = changesData && (origin === undefined || req.get('x-app-request') !== '1');

  if (crossSite || wrongOrigin || unproven) {
    res.status(403).json({ error: 'Request blocked: it did not come from this app' });
    return;
  }
  next();
};
