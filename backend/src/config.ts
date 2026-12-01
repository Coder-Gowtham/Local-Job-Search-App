import path from 'node:path';

function int(name: string, fallback: number): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

export const config = {
  port: int('PORT', 8080),
  // These defaults are only for running the code outside Docker. They keep development away from the real
  // database and résumé files; docker-compose.yml sets the real values.
  databaseUrl: process.env.DATABASE_URL ?? 'postgres://test:test-only@127.0.0.1:5434/jobsearch_dev',
  defaultSyncIntervalMinutes: int('SYNC_INTERVAL_MINUTES', 10),
  requestTimeoutMs: int('REQUEST_TIMEOUT_MS', 20000),
  syncOnStartup: process.env.SYNC_ON_STARTUP !== 'false',
  gmail: {
    clientId: (process.env.GOOGLE_CLIENT_ID ?? '').trim(),
    clientSecret: (process.env.GOOGLE_CLIENT_SECRET ?? '').trim(),
    tokenKey: (process.env.GMAIL_TOKEN_KEY ?? '').trim(),
    publicUrl: process.env.PUBLIC_URL || 'http://localhost:8080',
  },
  dataDir: process.env.DATA_DIR ?? path.resolve(process.cwd(), '..', 'data', 'dev'),
  publicDir: process.env.PUBLIC_DIR ?? path.resolve(process.cwd(), 'public'),
  migrationsDir: process.env.MIGRATIONS_DIR ?? path.resolve(process.cwd(), 'migrations'),
};
