import pg from 'pg';

// Postgres returns bigint (int8) as a string by default. Our bigints are ids and
// counters far below 2^53, so read them as numbers. PGlite does the same.
pg.types.setTypeParser(pg.types.builtins.INT8, (value) => Number(value));

/**
 * Real PostgreSQL driver (node-postgres), used when DATABASE_URL is set.
 * @param {string} url
 * @returns {Promise<import('./index.js').Db>}
 */
export async function openPgDb(url) {
  const pool = new pg.Pool({ connectionString: url });
  // Fail fast if the server is not reachable.
  const probe = await pool.connect();
  probe.release();

  return {
    driver: 'pg',
    ...wrap(pool),
    async transaction(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await fn(wrap(client));
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

/**
 * @param {pg.Pool | pg.PoolClient} conn
 * @returns {import('./index.js').Queryable}
 */
function wrap(conn) {
  return {
    async query(sql, params = []) {
      const result = await conn.query(sql, /** @type {any[]} */ (params));
      return { rows: result.rows, rowCount: result.rowCount ?? result.rows.length };
    },
    async exec(sql) {
      await conn.query(sql);
    },
  };
}
