import { createApp } from './app.js';
import { config } from './config.js';
import { createPool, migrate } from './db.js';
import { ensureSeeded } from './profile.js';
import { Scheduler, type SyncDeps } from './sync.js';

async function main() {
  const db = createPool(config.databaseUrl);
  const applied = await migrate(db, config.migrationsDir);
  if (applied.length) console.log(`Applied migrations: ${applied.join(', ')}`);
  await ensureSeeded(db, config.dataDir);

  const sync: SyncDeps = { db, timeoutMs: config.requestTimeoutMs, log: (m) => console.log(m) };
  const scheduler = new Scheduler(sync, config.defaultSyncIntervalMinutes);
  const app = createApp({
    db,
    sync,
    scheduler,
    dataDir: config.dataDir,
    defaultIntervalMinutes: config.defaultSyncIntervalMinutes,
    publicDir: config.publicDir,
    gmail: config.gmail,
  });

  const server = app.listen(config.port, () => console.log(`Job search assistant listening on :${config.port}`));
  // Polling runs in this process, independent of whether the dashboard is open.
  void scheduler.start(config.syncOnStartup);

  const shutdown = () => {
    scheduler.stop();
    server.close(() => void db.end().then(() => process.exit(0)));
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((err) => {
  console.error('Fatal:', err.message);
  process.exit(1);
});
