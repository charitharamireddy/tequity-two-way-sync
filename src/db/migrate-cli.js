// npm run migrate
// Uses DATABASE_URL (real Postgres) if set, otherwise PGlite in PGLITE_DIR (default ./data/pgdata).
import { openDb } from './index.js';
import { migrate } from './migrate.js';

const db = await openDb({ dataDir: process.env.PGLITE_DIR ?? './data/pgdata' });
try {
  const applied = await migrate(db);
  console.log(applied.length ? `Applied: ${applied.join(', ')}` : 'Database is up to date.');
} finally {
  await db.close();
}
