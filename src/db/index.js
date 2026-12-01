// One small database interface, two drivers, same SQL:
//   - PGlite: Postgres compiled to WebAssembly, installed by `npm install`.
//     Used for tests and the demo, so they run with Node.js alone (brief requirement).
//   - pg: a real PostgreSQL server, chosen when DATABASE_URL is set.

/**
 * @typedef {object} QueryResult
 * @property {any[]} rows
 * @property {number} rowCount  rows returned (SELECT) or rows changed (INSERT/UPDATE/DELETE)
 */

/**
 * @typedef {object} Queryable
 * @property {(sql: string, params?: unknown[]) => Promise<QueryResult>} query
 * @property {(sql: string) => Promise<void>} exec  runs one or more statements, no parameters
 */

/**
 * @typedef {Queryable & {
 *   driver: 'pglite' | 'pg',
 *   transaction: <T>(fn: (tx: Queryable) => Promise<T>) => Promise<T>,
 *   close: () => Promise<void>,
 * }} Db
 */

/**
 * Open a database.
 * - `{ driver: 'pg', url }` or DATABASE_URL set: real Postgres.
 * - otherwise PGlite: in memory, or on disk when `dataDir` (or PGLITE_DIR) is given.
 * @param {{ driver?: 'pglite' | 'pg', url?: string, dataDir?: string }} [options]
 * @returns {Promise<Db>}
 */
export async function openDb(options = {}) {
  const url = options.url ?? (options.driver === 'pglite' ? undefined : process.env.DATABASE_URL);
  const driver = options.driver ?? (url ? 'pg' : 'pglite');

  if (driver === 'pg') {
    if (!url) throw new Error('The pg driver needs a connection url (or DATABASE_URL)');
    const { openPgDb } = await import('./pg.js');
    return openPgDb(url);
  }
  const { openPgliteDb } = await import('./pglite.js');
  return openPgliteDb(options.dataDir ?? process.env.PGLITE_DIR);
}
