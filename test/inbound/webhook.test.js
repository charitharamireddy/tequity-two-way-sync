// Subtask 4: inbound webhook endpoint (design v2 §5, §8), tested over real HTTP.
import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { startWebServer } from '../../src/server.js';
import { sign } from '../../src/inbound/signature.js';
import { drivers, freshDb } from '../../test-support/db.js';

const SECRET = 'test-webhook-secret';
const SALES = 'sales.user@client.example';
const quietLogger = { error: () => {} };

/** The brief's sample webhook. */
const evt1001 = {
  eventId: 'evt_1001',
  recordId: '0031A00000Abc',
  objectType: 'Contact',
  occurredAt: '2026-11-02T11:30:04.000Z',
  changedBy: SALES,
  changedFields: { phone: '+919876543210' },
};

for (const driver of drivers) {
  describe(`webhook endpoint on ${driver.name}`, () => {
    /** @type {import('../../src/db/index.js').Db} */
    let db;
    /** @type {{ url: string, close: () => Promise<void> }} */
    let server;

    beforeEach(async () => {
      db = await freshDb(driver);
      server = await startWebServer({ db, webhookSecret: SECRET, logger: quietLogger });
    });
    afterEach(async () => {
      await server.close();
      await db.close();
    });

    /**
     * POST a webhook. Signs the exact bytes sent unless a signature is given.
     * @param {object | string} payload
     * @param {{ signature?: string | null, target?: { url: string } }} [options]
     */
    async function post(payload, { signature, target = server } = {}) {
      const raw = typeof payload === 'string' ? payload : JSON.stringify(payload);
      /** @type {Record<string, string>} */
      const headers = { 'content-type': 'application/json' };
      const sig = signature === undefined ? sign(raw, SECRET) : signature;
      if (sig !== null) headers['x-signature'] = sig;
      const res = await fetch(`${target.url}/webhooks/salesforce`, { method: 'POST', headers, body: raw });
      return { status: res.status, body: await res.json() };
    }

    /** @param {string} sql @param {unknown[]} [params] */
    const count = async (sql, params = []) => (await db.query(sql, params)).rows[0].n;
    const eventCount = () => count('SELECT count(*)::int AS n FROM inbound_events');
    const historyCount = () => count('SELECT count(*)::int AS n FROM field_history');

    async function contactBySfId(/** @type {string} */ sfId) {
      const { rows } = await db.query('SELECT * FROM contacts WHERE sf_id = $1', [sfId]);
      return rows[0];
    }

    // --- 1. checks: nothing stored before they pass --------------------------

    test('a bad signature is refused with 401, nothing stored', async () => {
      const res = await post(evt1001, { signature: 'sha256=' + '0'.repeat(64) });
      assert.equal(res.status, 401);
      assert.equal(await eventCount(), 0);
    });

    test('a missing signature is refused with 401', async () => {
      assert.equal((await post(evt1001, { signature: null })).status, 401);
    });

    test('a body changed after signing is refused with 401', async () => {
      const raw = JSON.stringify(evt1001);
      const tampered = raw.replace('+919876543210', '+910000000000');
      assert.equal((await post(tampered, { signature: sign(raw, SECRET) })).status, 401);
      assert.equal(await eventCount(), 0);
    });

    test('invalid payloads are refused with 400, nothing stored', async () => {
      const cases = [
        ['not json', '{oops'],
        ['missing eventId', { ...evt1001, eventId: undefined }],
        ['unknown objectType', { ...evt1001, objectType: 'Opportunity' }],
        ['bad occurredAt', { ...evt1001, occurredAt: 'yesterday' }],
        ['occurredAt without time zone', { ...evt1001, occurredAt: '2026-11-02T11:30:04' }],
        ['no changed fields', { ...evt1001, changedFields: {} }],
        ['unknown field', { ...evt1001, changedFields: { nickname: 'R' } }],
        ['field of the other object', { ...evt1001, changedFields: { status: 'Active' } }],
        ['non-string value', { ...evt1001, changedFields: { phone: 98765 } }],
        ['bad portalId', { ...evt1001, portalId: 'abc' }],
      ];
      for (const [name, payload] of cases) {
        const res = await post(payload);
        assert.equal(res.status, 400, `${name} → ${res.status} ${JSON.stringify(res.body)}`);
      }
      assert.equal(await eventCount(), 0);
      assert.equal(await historyCount(), 0);
    });

    // --- 2. a new record from Salesforce ------------------------------------

    test('a webhook for a new Salesforce contact creates it, with history linked to the event', async () => {
      const res = await post(evt1001);
      assert.equal(res.status, 200);
      assert.equal(res.body.result, 'applied');

      const contact = await contactBySfId('0031A00000Abc');
      assert.equal(contact.phone, '+919876543210');
      assert.equal(contact.created_source, 'salesforce');
      assert.equal(contact.created_by, SALES);

      const { rows } = await db.query('SELECT field, value, event_id, outcome FROM field_history');
      assert.deepEqual(rows, [{ field: 'phone', value: '+919876543210', event_id: 'evt_1001', outcome: 'applied' }]);
      const { rows: [event] } = await db.query('SELECT result, payload FROM inbound_events');
      assert.equal(event.result, 'applied');
      assert.deepEqual(event.payload.changedFields, { phone: '+919876543210' }, 'raw payload kept');
    });

    test('camelCase webhook fields map to our columns', async () => {
      await post({ ...evt1001, changedFields: { fullName: 'Ravi Kumar', email: 'ravi@client.example', city: 'Pune', owner: 'sales.user' } });
      const contact = await contactBySfId('0031A00000Abc');
      assert.equal(contact.full_name, 'Ravi Kumar');
      assert.equal(contact.email, 'ravi@client.example');
      assert.equal(contact.city, 'Pune');
      assert.equal(contact.owner, 'sales.user');
    });

    // --- 3. duplicate: brief demo check 1 -----------------------------------

    test('a duplicate evt_1001 returns 200 and changes nothing (design §8)', async () => {
      assert.equal((await post(evt1001)).status, 200);
      const historyBefore = await historyCount();

      const again = await post(evt1001);
      assert.equal(again.status, 200);
      assert.equal(again.body.result, 'duplicate');
      assert.equal(await historyCount(), historyBefore, 'no new history row');
      assert.equal(await eventCount(), 1);
    });

    test('two copies arriving at the same moment are applied once', async () => {
      const [a, b] = await Promise.all([post(evt1001), post(evt1001)]);
      assert.equal(a.status, 200);
      assert.equal(b.status, 200);
      assert.deepEqual([a.body.result, b.body.result].sort(), ['applied', 'duplicate']);
      assert.equal(await historyCount(), 1);
    });

    // --- 4. out of order: brief demo check 2 --------------------------------

    test('a late evt_0999 (11:20) after evt_1001 (11:30:04) is kept in history but not current', async () => {
      await post(evt1001);
      const late = await post({
        ...evt1001, eventId: 'evt_0999', occurredAt: '2026-11-02T11:20:00.000Z',
        changedFields: { phone: '+918111111111' },
      });
      assert.equal(late.status, 200);
      assert.equal(late.body.result, 'superseded');
      assert.equal((await contactBySfId('0031A00000Abc')).phone, '+919876543210');

      const { rows } = await db.query(`SELECT value, outcome FROM field_history WHERE field = 'phone' ORDER BY id`);
      assert.deepEqual(rows, [
        { value: '+919876543210', outcome: 'applied' },
        { value: '+918111111111', outcome: 'superseded' },
      ]);
    });

    test('an update that arrives before its create: the create fills in only what is newer', async () => {
      // Update at 11:30 arrives first, for a record we have never seen.
      const update = await post({ ...evt1001, eventId: 'evt_2', occurredAt: '2026-11-02T11:30:00.000Z', changedFields: { phone: 'NEW' } });
      assert.equal(update.body.result, 'applied');
      // The create from 11:00 arrives late.
      const create = await post({
        ...evt1001, eventId: 'evt_1', occurredAt: '2026-11-02T11:00:00.000Z',
        changedFields: { fullName: 'Ravi', phone: 'OLD', city: 'Pune' },
      });
      assert.equal(create.body.result, 'mixed');
      const contact = await contactBySfId('0031A00000Abc');
      assert.equal(contact.phone, 'NEW', 'the newer phone stays');
      assert.equal(contact.full_name, 'Ravi');
      assert.equal(contact.city, 'Pune');
    });

    // --- 5. identity: portalId and the customer reference -------------------

    test('portalId links a portal-created record to its new Salesforce id (no duplicate record)', async () => {
      const { rows: [mine] } = await db.query(
        `INSERT INTO contacts (full_name, created_by, created_source)
         VALUES ('Ravi', 'finance.user@client.example', 'portal') RETURNING id`,
      );
      const res = await post({ ...evt1001, recordId: '003NEW', portalId: mine.id });
      assert.equal(res.status, 200);
      assert.equal(res.body.recordId, mine.id);
      const { rows } = await db.query('SELECT id, sf_id, phone FROM contacts');
      assert.deepEqual(rows, [{ id: mine.id, sf_id: '003NEW', phone: '+919876543210' }]);
    });

    test('a portalId already linked to another Salesforce id is refused with 400', async () => {
      const { rows: [mine] } = await db.query(
        `INSERT INTO contacts (sf_id, created_by, created_source) VALUES ('003FIRST', 'f', 'portal') RETURNING id`,
      );
      const res = await post({ ...evt1001, recordId: '003SECOND', portalId: mine.id });
      assert.equal(res.status, 400);
      assert.equal(await eventCount(), 0, 'rolled back, nothing stored');
    });

    test('a contact naming an unknown customer gets a placeholder, filled in later', async () => {
      await post({ ...evt1001, changedFields: { customerId: '001A00000Acme' } });
      const { rows: [placeholder] } = await db.query(`SELECT * FROM customers WHERE sf_id = '001A00000Acme'`);
      assert.equal(placeholder.is_placeholder, true);
      assert.equal((await contactBySfId('0031A00000Abc')).customer_id, placeholder.id, 'stores OUR customer id');

      await post({
        eventId: 'evt_acme', recordId: '001A00000Acme', objectType: 'Customer',
        occurredAt: '2026-11-02T11:31:00.000Z', changedBy: SALES, changedFields: { name: 'Acme Ltd', status: 'Active' },
      });
      const { rows: [customer] } = await db.query(`SELECT * FROM customers WHERE sf_id = '001A00000Acme'`);
      assert.equal(customer.id, placeholder.id, 'same row, not a second customer');
      assert.equal(customer.is_placeholder, false);
      assert.equal(customer.name, 'Acme Ltd');
    });

    test('a contact naming a known customer stores our id for it', async () => {
      await post({
        eventId: 'evt_acme', recordId: '001A00000Acme', objectType: 'Customer',
        occurredAt: '2026-11-02T11:00:00.000Z', changedBy: SALES, changedFields: { name: 'Acme Ltd' },
      });
      await post({ ...evt1001, changedFields: { customerId: '001A00000Acme' } });
      const { rows: [customer] } = await db.query(`SELECT id FROM customers WHERE sf_id = '001A00000Acme'`);
      assert.equal((await contactBySfId('0031A00000Abc')).customer_id, customer.id);
      const { rows } = await db.query('SELECT count(*)::int AS n FROM customers');
      assert.equal(rows[0].n, 1);
    });

    // --- 6. failure: 5xx and a safe retry -----------------------------------

    test('a database error returns 500, rolls back, and the re-sent webhook then applies', async () => {
      let failNext = true;
      const flaky = {
        ...db,
        transaction: (/** @type {any} */ fn) => db.transaction((tx) => fn({
          ...tx,
          async query(/** @type {string} */ sql, /** @type {unknown[]} */ params) {
            if (failNext && sql.includes('INSERT INTO field_history')) {
              failNext = false;
              throw new Error('connection lost');
            }
            return tx.query(sql, params);
          },
        })),
      };
      const flakyServer = await startWebServer({ db: /** @type {any} */ (flaky), webhookSecret: SECRET, logger: quietLogger });
      try {
        const first = await post(evt1001, { target: flakyServer });
        assert.equal(first.status, 500);
        assert.equal(await eventCount(), 0, 'event row rolled back too, so the retry is not a duplicate');
        assert.equal(await contactBySfId('0031A00000Abc'), undefined);

        const retry = await post(evt1001, { target: flakyServer });
        assert.equal(retry.status, 200);
        assert.equal(retry.body.result, 'applied');
        assert.equal((await contactBySfId('0031A00000Abc')).phone, '+919876543210');
      } finally {
        await flakyServer.close();
      }
    });

    // --- 7. bookkeeping and HTTP basics -------------------------------------

    test('last_webhook_at is updated, also by duplicates', async () => {
      await post(evt1001);
      const first = (await db.query(`SELECT value FROM sync_state WHERE key = 'last_webhook_at'`)).rows[0].value;
      assert.match(first, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
      await new Promise((r) => setTimeout(r, 5));
      await post(evt1001);
      const second = (await db.query(`SELECT value FROM sync_state WHERE key = 'last_webhook_at'`)).rows[0].value;
      assert.ok(second > first);
    });

    test('wrong path → 404, wrong method → 405, oversized body → 413', async () => {
      assert.equal((await fetch(`${server.url}/nope`, { method: 'POST' })).status, 404);
      const get = await fetch(`${server.url}/webhooks/salesforce`);
      assert.equal(get.status, 405);
      assert.equal(get.headers.get('allow'), 'POST');
      const big = await post({ ...evt1001, padding: 'x'.repeat(1024 * 1024) });
      assert.equal(big.status, 413);
    });
  });
}
