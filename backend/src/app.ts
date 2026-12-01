import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { authRouter, requireLogin } from './auth.js';
import type { Db } from './db.js';
import { GmailService, type GmailConfig } from './gmail/service.js';
import { boardsRouter } from './routes/boards.js';
import { gmailRouter } from './routes/gmail.js';
import { jobsRouter } from './routes/jobs.js';
import { meRouter } from './routes/me.js';
import { todosRouter } from './routes/todos.js';
import { errorHandler } from './routes/util.js';
import { apiHeaders, checkHost, checkSameOrigin, securityHeaders } from './security.js';
import type { Scheduler, SyncDeps } from './sync.js';

export interface AppDeps {
  db: Db;
  sync: SyncDeps;
  scheduler?: Scheduler;
  dataDir: string;
  defaultIntervalMinutes: number;
  publicDir?: string;
  gmail?: GmailConfig;
}

export function createApp(deps: AppDeps) {
  const app = express();
  app.disable('x-powered-by');

  // Minimal access log: method, path (no query string), status. No bodies or personal data.
  // The path is read now because Express changes req.path while a router handles the request.
  app.use((req, res, next) => {
    const start = Date.now();
    const { method, path: requestPath } = req;
    res.on('finish', () => {
      if (requestPath.startsWith('/api/') && method !== 'GET') {
        console.log(`${method} ${requestPath} ${res.statusCode} ${Date.now() - start}ms`);
      }
    });
    next();
  });

  // Order matters: request checks, then public routes, then login, and only then reading request bodies.
  app.use(securityHeaders, checkHost);
  app.use('/api', apiHeaders, checkSameOrigin);

  app.get('/api/health', async (_req, res) => {
    try {
      await deps.db.query('SELECT 1');
      res.json({ ok: true });
    } catch {
      res.status(503).json({ ok: false });
    }
  });
  app.use('/api/auth', authRouter(deps.db));
  app.use('/api', requireLogin(deps.db)); // everything below needs a login
  app.use(express.json({ limit: '1mb' }));
  app.use('/api/boards', boardsRouter(deps));
  app.use('/api/jobs', jobsRouter(deps));
  app.use('/api/todos', todosRouter(deps));
  const gmail = deps.gmail ?? { clientId: '', clientSecret: '', tokenKey: '', publicUrl: 'http://localhost:8080' };
  app.use('/api/gmail', gmailRouter(deps, new GmailService(deps.db, gmail)));
  app.use('/api', meRouter(deps));
  app.use('/api', (_req, res) => res.status(404).json({ error: 'Not found' }));

  if (deps.publicDir && fs.existsSync(deps.publicDir)) {
    // index.html must not be cached (it points at content-hashed assets, which can be cached forever).
    app.use(
      express.static(deps.publicDir, {
        setHeaders: (res, file) => {
          if (file.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
          else if (file.includes(`${path.sep}assets${path.sep}`)) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        },
      }),
    );
    app.get('*', (_req, res) => {
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(path.join(deps.publicDir!, 'index.html'));
    });
  }
  app.use(errorHandler);
  return app;
}
