// Test helpers: a fresh, migrated database per test.
import assert from 'node:assert/strict';
import { openDb } from '../src/db/index.js';
import { migrate } from '../src/db/migrate.js';

/**
 * Drivers to run the database tests against. PGlite always; real Postgres only
 * when TEST_DATABASE_URL is set. That database is WIPED before each test, so
 * point it at a throwaway test database, never a real one.
 * @type {Array<{ name: 'pglite' | 'pg', url?: string }>}
 */
export const drivers = [
  { name: 'pglite' },
  ...(process.env.TEST_DATABASE_URL ? [{ name: /** @type {'pg'} */ ('pg'), url: process.env.TEST_DATABASE_URL }] : []),
];

/**
 * @param {{ name: 'pglite' | 'pg', url?: string }} driver
 * @param {{ migrated?: boolean }} [options]
 */
export async function freshDb(driver, { migrated = true } = {}) {
  const db = await openDb({ driver: driver.name, url: driver.url });
  if (driver.name === 'pg') {
    await db.exec('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  }
  if (migrated) await migrate(db);
  return db;
}

/**
 * Assert that a promise fails with a given Postgres error code.
 * 23505 unique_violation · 23503 foreign_key_violation · 23514 check_violation · 23001 restrict_violation
 * @param {Promise<unknown>} promise
 * @param {string} code
 */
export async function rejectsWithCode(promise, code) {
  await assert.rejects(promise, (/** @type {any} */ error) => {
    assert.equal(error.code, code, `expected Postgres error ${code}, got ${error.code}: ${error.message}`);
    return true;
  });
}

/**
 * Insert a minimal customer and return its id.
 * @param {import('../src/db/index.js').Queryable} db
 * @param {{ sfId?: string | null, source?: 'salesforce' | 'portal' }} [values]
 */
export async function insertCustomer(db, { sfId = null, source = 'salesforce' } = {}) {
  const { rows } = await db.query(
    `INSERT INTO customers (sf_id, name, created_by, created_source)
     VALUES ($1, 'Acme', 'sales.user@client.example', $2) RETURNING id`,
    [sfId, source],
  );
  return rows[0].id;
}
