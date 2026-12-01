// Subtask 1: database schema (design v2 §4).
import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDb } from '../../src/db/index.js';
import { migrate } from '../../src/db/migrate.js';
import { drivers, freshDb, rejectsWithCode, insertCustomer } from '../../test-support/db.js';

const TABLES = ['customers', 'contacts', 'field_state', 'field_history', 'inbound_events', 'outbox', 'sync_state'];

for (const driver of drivers) {
  describe(`schema on ${driver.name}`, () => {
    /** @type {import('../../src/db/index.js').Db} */
    let db;
    beforeEach(async () => { db = await freshDb(driver); });
    afterEach(async () => { await db.close(); });

    // --- migrations ---------------------------------------------------------

    test('migration creates the 7 design tables', async () => {
      const { rows } = await db.query(
        `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`,
      );
      const names = rows.map((r) => r.table_name);
      for (const table of TABLES) assert.ok(names.includes(table), `missing table ${table}`);
    });

    test('running migrations again changes nothing', async () => {
      assert.deepEqual(await migrate(db), []);
      const { rows } = await db.query('SELECT version FROM schema_migrations');
      assert.deepEqual(rows.map((r) => r.version), ['001_initial_schema']);
    });

    // --- identity: sf_id ----------------------------------------------------

    test('a duplicate customer sf_id is rejected', async () => {
      await insertCustomer(db, { sfId: '001A00000Acme' });
      await rejectsWithCode(insertCustomer(db, { sfId: '001A00000Acme' }), '23505');
    });

    test('a duplicate contact sf_id is rejected', async () => {
      const insert = () => db.query(
        `INSERT INTO contacts (sf_id, full_name, created_by, created_source)
         VALUES ('0031A00000Abc', 'Ravi', 'sales.user@client.example', 'salesforce')`,
      );
      await insert();
      await rejectsWithCode(insert(), '23505');
    });

    test('many portal-created records can wait without an sf_id', async () => {
      await insertCustomer(db, { sfId: null, source: 'portal' });
      await insertCustomer(db, { sfId: null, source: 'portal' });
      const { rows } = await db.query('SELECT count(*)::int AS n FROM customers WHERE sf_id IS NULL');
      assert.equal(rows[0].n, 2);
    });

    test('a contact cannot point to a customer that does not exist', async () => {
      await rejectsWithCode(db.query(
        `INSERT INTO contacts (customer_id, full_name, created_by, created_source)
         VALUES (gen_random_uuid(), 'Ravi', 'finance.user@client.example', 'portal')`,
      ), '23503');
    });

    // --- inbound_events: the duplicate rule ----------------------------------

    test('a duplicate event_id is rejected (duplicate webhook rule, §8)', async () => {
      const insert = () => db.query(
        `INSERT INTO inbound_events (event_id, object_type, sf_record_id, occurred_at, changed_by, payload)
         VALUES ('evt_1001', 'contact', '0031A00000Abc', '2026-11-02T11:30:04.000Z',
                 'sales.user@client.example', '{"changedFields":{"phone":"+919876543210"}}')`,
      );
      await insert();
      await rejectsWithCode(insert(), '23505');
    });

    // --- field_history: append-only -----------------------------------------

    async function insertHistory(/** @type {string} */ field = 'city') {
      const customerId = await insertCustomer(db);
      const { rows } = await db.query(
        `INSERT INTO field_history (object_type, record_id, field, value, changed_at, source, changed_by, outcome)
         VALUES ('customer', $1, $2, 'x', clock_timestamp(), 'portal', 'finance.user@client.example', 'applied')
         RETURNING id`,
        [customerId, field],
      );
      return rows[0].id;
    }

    test('history rows can be inserted', async () => {
      const id = await insertHistory('name');
      assert.equal(typeof id, 'number');
    });

    test('history rows cannot be updated, deleted or truncated', async () => {
      const id = await insertHistory('name');
      await rejectsWithCode(db.query(`UPDATE field_history SET value = 'y' WHERE id = $1`, [id]), '23001');
      await rejectsWithCode(db.query('DELETE FROM field_history WHERE id = $1', [id]), '23001');
      // Plain TRUNCATE is already refused because field_state references the table.
      await assert.rejects(db.query('TRUNCATE field_history'));
      // CASCADE would get past that check, so our append-only trigger must stop it.
      await rejectsWithCode(db.query('TRUNCATE field_history CASCADE'), '23001');
      const { rows } = await db.query('SELECT value FROM field_history WHERE id = $1', [id]);
      assert.equal(rows[0].value, 'x');
    });

    // --- only the brief's fields can be stored ------------------------------

    test('unknown fields are rejected in history, state and outbox', async () => {
      // 'city' belongs to contacts, not customers.
      await rejectsWithCode(insertHistory('city'), '23514');
      const customerId = await insertCustomer(db);
      await rejectsWithCode(db.query(
        `INSERT INTO outbox (object_type, record_id, operation, fields)
         VALUES ('customer', $1, 'update', ARRAY['name', 'nickname'])`, [customerId],
      ), '23514');
    });

    test('field_state must point to a real history row', async () => {
      const customerId = await insertCustomer(db);
      await rejectsWithCode(db.query(
        `INSERT INTO field_state (object_type, record_id, field, changed_at, source, changed_by, tiebreak, history_id)
         VALUES ('customer', $1, 'name', clock_timestamp(), 'portal', 'finance.user@client.example', '1', 999999)`,
        [customerId],
      ), '23503');
    });

    test('field_state keeps one row per field and stores sf_value', async () => {
      const historyId = await insertHistory('name');
      const { rows: [h] } = await db.query('SELECT record_id FROM field_history WHERE id = $1', [historyId]);
      const insert = () => db.query(
        `INSERT INTO field_state (object_type, record_id, field, changed_at, source, changed_by, tiebreak, history_id, sf_value, sf_value_at)
         VALUES ('customer', $1, 'name', clock_timestamp(), 'portal', 'finance.user@client.example', $2, $3, 'Acme', clock_timestamp())`,
        [h.record_id, String(historyId), historyId],
      );
      await insert();
      await rejectsWithCode(insert(), '23505');
      const { rows } = await db.query('SELECT sf_value FROM field_state WHERE record_id = $1', [h.record_id]);
      assert.equal(rows[0].sf_value, 'Acme');
    });

    // --- outbox: per-record rules -------------------------------------------

    /** @param {string} recordId @param {string} status */
    const insertJob = (recordId, status) => db.query(
      `INSERT INTO outbox (object_type, record_id, operation, fields, status)
       VALUES ('customer', $1, 'update', ARRAY['name'], $2)`, [recordId, status],
    );

    test('a new outbox job defaults to pending, live priority, zero attempts', async () => {
      const customerId = await insertCustomer(db);
      await insertJob(customerId, 'pending');
      const { rows: [job] } = await db.query('SELECT * FROM outbox WHERE record_id = $1', [customerId]);
      assert.equal(job.status, 'pending');
      assert.equal(job.priority, 0);
      assert.equal(job.attempts, 0);
      assert.ok(job.next_attempt_at instanceof Date);
    });

    test('at most one pending job per record (new edits merge into it)', async () => {
      const customerId = await insertCustomer(db);
      await insertJob(customerId, 'pending');
      await rejectsWithCode(insertJob(customerId, 'pending'), '23505');
    });

    test('at most one in-flight job per record (keeps per-record order)', async () => {
      const customerId = await insertCustomer(db);
      await insertJob(customerId, 'in_flight');
      await rejectsWithCode(insertJob(customerId, 'in_flight'), '23505');
    });

    test('a record can have one pending and one in-flight job, and any number of done jobs', async () => {
      const customerId = await insertCustomer(db);
      await insertJob(customerId, 'in_flight');
      await insertJob(customerId, 'pending');
      await insertJob(customerId, 'done');
      await insertJob(customerId, 'done');
      const { rows } = await db.query('SELECT count(*)::int AS n FROM outbox WHERE record_id = $1', [customerId]);
      assert.equal(rows[0].n, 4);
    });

    test('an outbox job must name at least one field', async () => {
      const customerId = await insertCustomer(db);
      await rejectsWithCode(db.query(
        `INSERT INTO outbox (object_type, record_id, operation, fields)
         VALUES ('customer', $1, 'update', ARRAY[]::text[])`, [customerId],
      ), '23514');
    });

    // --- transactions -------------------------------------------------------

    test('a failed transaction leaves nothing behind', async () => {
      await assert.rejects(db.transaction(async (tx) => {
        await insertCustomer(tx, { sfId: '001A00000Rollback' });
        throw new Error('boom');
      }), /boom/);
      const { rows } = await db.query(`SELECT count(*)::int AS n FROM customers WHERE sf_id = '001A00000Rollback'`);
      assert.equal(rows[0].n, 0);
    });

    test('sync_state stores and updates a value by key', async () => {
      await db.query(`INSERT INTO sync_state (key, value) VALUES ('reconcile_watermark', '2026-11-02T11:00:00Z')`);
      await db.query(`UPDATE sync_state SET value = '2026-11-02T12:00:00Z' WHERE key = 'reconcile_watermark'`);
      const { rows } = await db.query(`SELECT value FROM sync_state WHERE key = 'reconcile_watermark'`);
      assert.equal(rows[0].value, '2026-11-02T12:00:00Z');
    });
  });
}

// --- durability on disk (foundation for the restart test, subtask 10) --------

test('pglite: data written to disk is still there after close and reopen', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'sync-db-'));
  try {
    let db = await openDb({ driver: 'pglite', dataDir: dir });
    await migrate(db);
    const customerId = await insertCustomer(db, { sfId: null, source: 'portal' });
    await db.query(
      `INSERT INTO outbox (object_type, record_id, operation, fields) VALUES ('customer', $1, 'create', ARRAY['name'])`,
      [customerId],
    );
    await db.close();

    db = await openDb({ driver: 'pglite', dataDir: dir });
    assert.deepEqual(await migrate(db), [], 'schema already there');
    const { rows } = await db.query(`SELECT status FROM outbox WHERE record_id = $1`, [customerId]);
    assert.deepEqual(rows.map((r) => r.status), ['pending']);
    await db.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
