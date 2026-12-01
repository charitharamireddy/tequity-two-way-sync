// Subtask 3: applying a merge to the database (design v2 §7, §8).
import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { applyChange, applyChangeInTx, RecordNotFoundError } from '../../src/merge/applyChange.js';
import { drivers, freshDb, insertCustomer } from '../../test-support/db.js';

const SALES = 'sales.user@client.example';
const FINANCE = 'finance.user@client.example';

for (const driver of drivers) {
  describe(`applyChange on ${driver.name}`, () => {
    /** @type {import('../../src/db/index.js').Db} */
    let db;
    /** @type {string} */
    let contactId;

    beforeEach(async () => {
      db = await freshDb(driver);
      const customerId = await insertCustomer(db, { sfId: '001A00000Acme' });
      const { rows } = await db.query(
        `INSERT INTO contacts (sf_id, customer_id, full_name, created_by, created_source)
         VALUES ('0031A00000Abc', $1, 'Ravi', $2, 'salesforce') RETURNING id`, [customerId, SALES],
      );
      contactId = rows[0].id;
    });
    afterEach(async () => { await db.close(); });

    /** The webhook handler stores the event first; tests do the same so history can link to it. */
    async function sfChange(/** @type {string} */ eventId, /** @type {string} */ occurredAt, /** @type {Record<string,string|null>} */ fields) {
      await db.query(
        `INSERT INTO inbound_events (event_id, object_type, sf_record_id, occurred_at, changed_by, payload)
         VALUES ($1, 'contact', '0031A00000Abc', $2, $3, $4)`,
        [eventId, occurredAt, SALES, JSON.stringify({ changedFields: fields })],
      );
      return applyChange(db, {
        objectType: 'contact', recordId: contactId, source: 'salesforce',
        changedBy: SALES, changedAt: occurredAt, eventId, fields,
      });
    }

    function portalChange(/** @type {Record<string,string|null>} */ fields) {
      return applyChange(db, { objectType: 'contact', recordId: contactId, source: 'portal', changedBy: FINANCE, fields });
    }

    async function contact() {
      const { rows } = await db.query('SELECT * FROM contacts WHERE id = $1', [contactId]);
      return rows[0];
    }

    async function history(/** @type {string} */ field) {
      const { rows } = await db.query(
        `SELECT value, source, changed_by, outcome, event_id FROM field_history
          WHERE record_id = $1 AND field = $2 ORDER BY id`, [contactId, field],
      );
      return rows;
    }

    test('an applied change updates the record, field_state and history', async () => {
      const { results } = await sfChange('evt_900', '2026-11-02T11:00:00.000Z', { city: 'Pune' });
      assert.equal(results[0].outcome, 'applied');
      assert.equal((await contact()).city, 'Pune');

      const { rows: [state] } = await db.query(
        `SELECT source, changed_by, tiebreak, history_id, sf_value FROM field_state WHERE record_id = $1 AND field = 'city'`,
        [contactId],
      );
      assert.equal(state.source, 'salesforce');
      assert.equal(state.tiebreak, 'evt_900');
      assert.equal(state.history_id, results[0].historyId);
      assert.equal(state.sf_value, null, 'sf_value belongs to the loop rule, not to applyChange');
      assert.deepEqual(await history('city'), [
        { value: 'Pune', source: 'salesforce', changed_by: SALES, outcome: 'applied', event_id: 'evt_900' },
      ]);
    });

    test("the brief's scenario: sales Pune, finance Noida, sales phone; city stays Noida", async () => {
      await sfChange('evt_900', '2026-11-02T11:00:00.000Z', { city: 'Pune', phone: '+919000000000' });
      await portalChange({ city: 'Noida' });
      await sfChange('evt_1001', '2026-11-02T11:30:04.000Z', { phone: '+919876543210' });

      const row = await contact();
      assert.equal(row.city, 'Noida', 'the finance correction survives the later phone edit');
      assert.equal(row.phone, '+919876543210');
      // "Who changed the city?"
      assert.deepEqual((await history('city')).map((h) => [h.value, h.changed_by, h.outcome]), [
        ['Pune', SALES, 'applied'],
        ['Noida', FINANCE, 'applied'],
      ]);
    });

    test('a late, older webhook is kept in history but does not change the value (design §8)', async () => {
      await sfChange('evt_1001', '2026-11-02T11:30:04.000Z', { phone: '+919876543210' });
      const { results } = await sfChange('evt_0999', '2026-11-02T11:20:00.000Z', { phone: '+918111111111', email: 'ravi@client.example' });

      assert.deepEqual(results.map((r) => [r.field, r.outcome]), [['phone', 'superseded'], ['email', 'applied']]);
      const row = await contact();
      assert.equal(row.phone, '+919876543210');
      assert.equal(row.email, 'ravi@client.example');
      assert.deepEqual((await history('phone')).map((h) => [h.value, h.outcome]), [
        ['+919876543210', 'applied'],
        ['+918111111111', 'superseded'],
      ]);
    });

    test('every change adds exactly one history row per field, whatever the outcome', async () => {
      await sfChange('evt_1', '2026-11-02T11:30:00.000Z', { phone: 'A', city: 'Pune' }); // 2 applied
      await sfChange('evt_2', '2026-11-02T11:20:00.000Z', { phone: 'B' });             // superseded
      await sfChange('evt_3', '2026-11-02T11:30:00.000Z', { phone: 'A' });             // duplicate (re-sent)
      const { rows } = await db.query(
        `SELECT outcome, count(*)::int AS n FROM field_history WHERE record_id = $1 GROUP BY outcome ORDER BY outcome`,
        [contactId],
      );
      assert.deepEqual(rows, [{ outcome: 'applied', n: 2 }, { outcome: 'duplicate', n: 1 }, { outcome: 'superseded', n: 1 }]);
    });

    test('a portal save takes its time from the database clock, after the lock', async () => {
      const before = Date.now();
      const { changedAt } = await portalChange({ city: 'Noida' });
      const after = Date.now();
      assert.ok(changedAt.getTime() >= before - 1_000 && changedAt.getTime() <= after + 1_000, 'close to now');

      const { rows: [state] } = await db.query(
        `SELECT source, changed_by, tiebreak FROM field_state WHERE record_id = $1 AND field = 'city'`, [contactId],
      );
      assert.equal(state.source, 'portal');
      assert.equal(state.changed_by, FINANCE);
      assert.match(state.tiebreak, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/, 'microsecond tiebreak');
    });

    test('a portal change that carries its own time is refused', async () => {
      await assert.rejects(applyChange(db, {
        objectType: 'contact', recordId: contactId, source: 'portal', changedBy: FINANCE,
        changedAt: '2030-01-01T00:00:00Z', fields: { city: 'Noida' },
      }), /must not carry changedAt/);
    });

    test('two portal saves on the same field: the later one wins', async () => {
      await portalChange({ city: 'Noida' });
      await portalChange({ city: 'Pune' });
      assert.equal((await contact()).city, 'Pune');
      assert.deepEqual((await history('city')).map((h) => h.outcome), ['applied', 'applied']);
    });

    test('concurrent changes to different fields of one record both survive', async () => {
      await Promise.all([
        portalChange({ city: 'Noida' }),
        sfChange('evt_1001', '2026-11-02T11:30:04.000Z', { phone: '+919876543210' }),
        portalChange({ email: 'ravi@client.example' }),
      ]);
      const row = await contact();
      assert.equal(row.city, 'Noida');
      assert.equal(row.phone, '+919876543210');
      assert.equal(row.email, 'ravi@client.example');
    });

    test('concurrent changes to the same field leave one winner and full history', async () => {
      // Different Salesforce edits of the city arriving at the same moment, in any order.
      await Promise.all([
        sfChange('evt_a', '2026-11-02T11:10:00.400Z', { city: 'Pune' }),
        sfChange('evt_b', '2026-11-02T11:10:00.000Z', { city: 'Noida' }),
        sfChange('evt_c', '2026-11-02T11:09:00.000Z', { city: 'Delhi' }),
      ]);
      assert.equal((await contact()).city, 'Pune', 'the newest occurredAt wins');
      assert.equal((await history('city')).length, 3, 'all three are kept');
    });

    test('if anything fails, the whole change is rolled back', async () => {
      // customer_id must be a uuid; the second field fails after the first was written.
      await assert.rejects(portalChange({ city: 'Noida', customer_id: 'not-a-uuid' }));
      assert.equal((await contact()).city, null);
      assert.equal((await history('city')).length, 0);
      const { rows } = await db.query('SELECT count(*)::int AS n FROM field_state WHERE record_id = $1', [contactId]);
      assert.equal(rows[0].n, 0);
    });

    test("a caller's outer transaction rolling back undoes the change too", async () => {
      await assert.rejects(db.transaction(async (tx) => {
        await applyChangeInTx(tx, { objectType: 'contact', recordId: contactId, source: 'portal', changedBy: FINANCE, fields: { city: 'Noida' } });
        throw new Error('webhook handler failed later');
      }), /failed later/);
      assert.equal((await contact()).city, null);
      assert.equal((await history('city')).length, 0);
    });

    test('a change to a record that does not exist writes nothing', async () => {
      await assert.rejects(applyChange(db, {
        objectType: 'contact', recordId: '00000000-0000-0000-0000-000000000000', source: 'portal',
        changedBy: FINANCE, fields: { city: 'Noida' },
      }), RecordNotFoundError);
      const { rows } = await db.query('SELECT count(*)::int AS n FROM field_history');
      assert.equal(rows[0].n, 0);
    });

    test('invalid changes are refused before touching the database', async () => {
      const base = { objectType: /** @type {const} */ ('contact'), recordId: contactId, changedBy: FINANCE };
      await assert.rejects(applyChange(db, { ...base, source: 'portal', fields: { nickname: 'R' } }), /Unknown field/);
      await assert.rejects(applyChange(db, { ...base, source: 'portal', fields: {} }), /at least one field/);
      await assert.rejects(applyChange(db, { ...base, source: 'salesforce', fields: { city: 'Pune' } }), /needs changedAt/);
      await assert.rejects(applyChange(db, { ...base, source: 'salesforce', changedAt: '2026-11-02T11:00:00Z', fields: { city: 'Pune' } }), /needs eventId/);
      await assert.rejects(applyChange(db, { ...base, source: 'portal', fields: { city: /** @type {any} */ (42) } }), /string or null/);
    });
  });
}
