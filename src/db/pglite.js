import { mkdir } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

/**
 * PGlite driver. Data lives in memory, or in `dataDir` on disk (needed for the
 * restart test: close the database, open it again, pending jobs are still there).
 * @param {string} [dataDir]
 * @returns {Promise<import('./index.js').Db>}
 */
export async function openPgliteDb(dataDir) {
  // PGlite does not create missing parent folders (e.g. ./data/pgdata).
  if (dataDir) await mkdir(dataDir, { recursive: true });
  const pg = dataDir ? new PGlite(dataDir) : new PGlite();
  await pg.waitReady;

  return {
    driver: 'pglite',
    ...wrap(pg),
    transaction: (fn) => pg.transaction((tx) => fn(wrap(tx))),
    close: () => pg.close(),
  };
}

/**
 * @param {{ query: Function, exec: Function }} conn
 * @returns {import('./index.js').Queryable}
 */
function wrap(conn) {
  return {
    async query(sql, params = []) {
      const result = await conn.query(sql, params);
      // PGlite reports changed rows as affectedRows; pg reports rowCount for both cases.
      return { rows: result.rows, rowCount: result.affectedRows || result.rows.length };
    },
    async exec(sql) {
      await conn.exec(sql);
    },
  };
}
