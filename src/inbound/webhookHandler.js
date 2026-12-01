// Design v2 §5: inbound path, webhook → Postgres. Everything after the checks
// runs in ONE transaction; any error rolls back and returns 5xx so Salesforce
// re-sends, which is safe because the event id is the first insert (§8).
//
//   1. Check the signature (401) and the payload (400). Nothing is stored before this.
//   2. Insert event_id. Already there? Duplicate: change nothing, return 200.
//   3. Find our record by sf_id, else by portalId, else create it.
//      A contact naming an unknown customer gets a placeholder customer.
//   4. Merge each field (applyChangeInTx: row lock, ordering key, history).
//   5. Record the result and last_webhook_at, commit, return 200.
//
// Not here yet: the echo rule and sf_value (subtask 9).

import { TABLE } from '../fields.js';
import { applyChangeInTx } from '../merge/applyChange.js';
import { parseWebhook, ValidationError } from './payload.js';
import { verifySignature } from './signature.js';

/**
 * @typedef {object} HandlerResult
 * @property {number} status
 * @property {object} body
 */

/**
 * @param {import('../db/index.js').Db} db
 * @param {{ rawBody: string, signature: unknown }} request
 * @param {{ secret: string, logger?: Pick<Console, 'error'> }} options
 * @returns {Promise<HandlerResult>}
 */
export async function handleWebhook(db, { rawBody, signature }, { secret, logger = console }) {
  // 1. Checks. Nothing is stored before these pass.
  if (!verifySignature(rawBody, signature, secret)) {
    return { status: 401, body: { error: 'Invalid signature' } };
  }
  let event;
  try {
    event = parseWebhook(rawBody);
  } catch (error) {
    if (error instanceof ValidationError) return { status: 400, body: { error: error.message } };
    throw error;
  }

  try {
    const outcome = await db.transaction(async (tx) => {
      // 2. Duplicate check: the event id is the first write.
      const inserted = await tx.query(
        `INSERT INTO inbound_events (event_id, object_type, sf_record_id, occurred_at, changed_by, payload)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (event_id) DO NOTHING
         RETURNING event_id`,
        [event.eventId, event.objectType, event.sfRecordId, event.occurredAt, event.changedBy, JSON.stringify(event.payload)],
      );
      await touchLastWebhook(tx);
      if (inserted.rows.length === 0) return { result: 'duplicate', eventId: event.eventId };

      // 3. Which of our records is this?
      const recordId = await resolveRecord(tx, event);
      const fields = await translateCustomerReference(tx, event);

      // 4. Merge each field.
      const { results } = await applyChangeInTx(tx, {
        objectType: event.objectType,
        recordId,
        source: 'salesforce',
        changedBy: event.changedBy,
        changedAt: event.occurredAt,
        eventId: event.eventId,
        fields,
      });

      // 5. Record what happened.
      const result = summarize(results.map((r) => r.outcome));
      await tx.query('UPDATE inbound_events SET result = $2 WHERE event_id = $1', [event.eventId, result]);
      return {
        result,
        eventId: event.eventId,
        recordId,
        fields: results.map(({ field, outcome }) => ({ field, outcome })),
      };
    });
    return { status: 200, body: outcome };
  } catch (error) {
    if (error instanceof ValidationError) return { status: 400, body: { error: error.message } };
    // Database or unexpected error: everything was rolled back. 5xx asks Salesforce to send it again.
    logger.error(`webhook ${event.eventId} failed:`, error);
    return { status: 500, body: { error: 'Temporary failure, please retry' } };
  }
}

/**
 * Find our record: by Salesforce id, else by portalId (a record we created that
 * Salesforce now confirms), else create it as a new Salesforce record.
 * @param {import('../db/index.js').Queryable} tx
 * @param {import('./payload.js').WebhookEvent} event
 * @returns {Promise<string>}
 */
async function resolveRecord(tx, event) {
  const table = TABLE[event.objectType];

  const bySfId = await tx.query(`SELECT id FROM ${table} WHERE sf_id = $1`, [event.sfRecordId]);
  if (bySfId.rows[0]) {
    if (event.objectType === 'customer') {
      // A placeholder becomes a real customer once its own webhook arrives.
      await tx.query('UPDATE customers SET is_placeholder = false WHERE id = $1 AND is_placeholder', [bySfId.rows[0].id]);
    }
    return bySfId.rows[0].id;
  }

  if (event.portalId) {
    const byPortalId = await tx.query(`SELECT id, sf_id FROM ${table} WHERE id = $1 FOR UPDATE`, [event.portalId]);
    const record = byPortalId.rows[0];
    if (record) {
      if (record.sf_id && record.sf_id !== event.sfRecordId) {
        throw new ValidationError(`portalId ${event.portalId} is already linked to ${record.sf_id}`);
      }
      await tx.query(`UPDATE ${table} SET sf_id = $1 WHERE id = $2`, [event.sfRecordId, record.id]);
      return record.id;
    }
  }

  // New record from Salesforce. ON CONFLICT covers two webhooks for the same new record at once.
  const created = await tx.query(
    `INSERT INTO ${table} (sf_id, created_by, created_source) VALUES ($1, $2, 'salesforce')
     ON CONFLICT (sf_id) DO NOTHING RETURNING id`,
    [event.sfRecordId, event.changedBy],
  );
  if (created.rows[0]) return created.rows[0].id;
  const existing = await tx.query(`SELECT id FROM ${table} WHERE sf_id = $1`, [event.sfRecordId]);
  return existing.rows[0].id;
}

/**
 * A contact's customerId is the customer's Salesforce id. We store our own customer id,
 * creating a placeholder customer if we have not seen that customer yet.
 * @param {import('../db/index.js').Queryable} tx
 * @param {import('./payload.js').WebhookEvent} event
 */
async function translateCustomerReference(tx, event) {
  const sfCustomerId = event.fields.customer_id;
  if (event.objectType !== 'contact' || sfCustomerId === undefined || sfCustomerId === null) return event.fields;

  const found = await tx.query('SELECT id FROM customers WHERE sf_id = $1', [sfCustomerId]);
  let customerId = found.rows[0]?.id;
  if (!customerId) {
    const placeholder = await tx.query(
      `INSERT INTO customers (sf_id, is_placeholder, created_by, created_source)
       VALUES ($1, true, $2, 'salesforce')
       ON CONFLICT (sf_id) DO NOTHING RETURNING id`,
      [sfCustomerId, event.changedBy],
    );
    customerId = placeholder.rows[0]?.id
      ?? (await tx.query('SELECT id FROM customers WHERE sf_id = $1', [sfCustomerId])).rows[0].id;
  }
  return { ...event.fields, customer_id: customerId };
}

/** @param {import('../db/index.js').Queryable} tx */
async function touchLastWebhook(tx) {
  await tx.query(
    `INSERT INTO sync_state (key, value, updated_at)
     VALUES ('last_webhook_at', to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), clock_timestamp())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
  );
}

/** @param {string[]} outcomes */
function summarize(outcomes) {
  return outcomes.every((o) => o === outcomes[0]) ? outcomes[0] : 'mixed';
}
