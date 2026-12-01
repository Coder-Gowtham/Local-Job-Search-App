/**
 * Forgotten password: removes the password and logs out every browser. Nothing else is changed. Run with:
 *   docker compose exec app node dist/reset-password.js
 * Then open the app straight away and create a new password.
 */
import { config } from './config.js';
import { createPool } from './db.js';

const db = createPool(config.databaseUrl);
try {
  const { rowCount } = await db.query('DELETE FROM auth'); // sessions are removed with it
  console.log(
    rowCount
      ? 'Password removed and every browser logged out. Open the app now to create a new password.'
      : 'No password was set. Open the app now to create one.',
  );
} catch (err) {
  console.error('Reset failed:', (err as Error).message);
  process.exitCode = 1;
} finally {
  await db.end();
}
