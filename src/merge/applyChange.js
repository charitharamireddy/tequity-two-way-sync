// Design v2 §7: apply one change to the database in a single transaction.
//   1. Lock the record row, so changes to the same record are applied one after another.
//   2. Portal save: read changed_at from the Postgres clock *after* the lock.
//   3. For each field: decide with the merge engine, always add a history row,
//      and if the change wins, update field_state and the record's column.
// sf_value (what Salesforce holds) is not touched here; the loop rule (subtask 9) owns it.

import { FIELDS, TABLE, isObjectType, isKnownField } from '../fields.js';
import { makeKey } from './orderingKey.js';
import { decideField } from './mergeField.js';

/**
 * @typedef {object} Change
 * @property {import('../fields.js').ObjectType} objectType
 * @property {string} recordId                      our record id (uuid)
 * @property {'salesforce' | 'portal'} source
 * @property {string} changedBy                     webhook changedBy, or the logged-in portal user
 * @property {Record<string, string | null>} fields field name → new value
 * @property {Date | string} [changedAt]            Salesforce only: occurredAt. Portal: must be omitted.
 * @property {string} [eventId]                     Salesforce only: the tiebreak, and the history link
 */

/**
 * @typedef {object} FieldResult
 * @property {string} field
 * @property {string | null} value
 * @property {'applied' | 'superseded' | 'duplicate'} outcome
 * @property {number} historyId
 */

export class RecordNotFoundError extends Error {
  /** @param {string} objectType @param {string} recordId */
  constructor(objectType, recordId) {
    super(`${objectType} ${recordId} not found`);
    this.name = 'RecordNotFoundError';
  }
}

/**
 * Apply a change in its own transaction.
 * @param {import('../db/index.js').Db} db
 * @param {Change} change
 */
export async function applyChange(db, change) {
  validate(change);
  return db.transaction((tx) => applyChangeInTx(tx, change));
}

/**
 * Apply a change inside a transaction the caller already opened (for example the
 * webhook handler, which also inserts the event row in the same transaction).
 * @param {import('../db/index.js').Queryable} tx
 * @param {Change} change
 * @returns {Promise<{ changedAt: Date, results: FieldResult[] }>}
 */
export async function applyChangeInTx(tx, change) {
  validate(change);
  const { objectType, recordId, source, changedBy, fields } = change;

  // 1. Lock the record. Every other change to this record waits here until we commit.
  const locked = await tx.query(`SELECT id FROM ${TABLE[objectType]} WHERE id = $1 FOR UPDATE`, [recordId]);
  if (locked.rows.length === 0) throw new RecordNotFoundError(objectType, recordId);

  // 2. When did this change happen, and what breaks a tie?
  const { changedAt, tiebreak } = source === 'portal'
    ? await portalTime(tx)
    : { changedAt: /** @type {string} */ (toIso(change.changedAt)), tiebreak: /** @type {string} */ (change.eventId) };
  const key = makeKey({ changedAt, source, tiebreak });

  // 3. Current winners of the fields this change touches.
  const names = Object.keys(fields);
  const { rows: stateRows } = await tx.query(
    `SELECT s.field, s.changed_at, s.source, s.tiebreak, h.value
       FROM field_state s JOIN field_history h ON h.id = s.history_id
      WHERE s.object_type = $1 AND s.record_id = $2 AND s.field = ANY($3::text[])`,
    [objectType, recordId, names],
  );
  const current = new Map(stateRows.map((r) => [r.field, {
    key: makeKey({ changedAt: r.changed_at, source: r.source, tiebreak: r.tiebreak }),
    value: r.value,
  }]));

  /** @type {FieldResult[]} */
  const results = [];
  for (const [field, value] of Object.entries(fields)) {
    const outcome = decideField(current.get(field), { key, value });

    // Every edit is kept, whatever the outcome.
    const { rows: [history] } = await tx.query(
      `INSERT INTO field_history (object_type, record_id, field, value, changed_at, source, changed_by, event_id, outcome)
       VALUES ($1, $2, $3, $4, $5::timestamptz, $6, $7, $8, $9) RETURNING id`,
      [objectType, recordId, field, value, changedAt, source, changedBy, change.eventId ?? null, outcome],
    );

    if (outcome === 'applied') {
      await tx.query(
        `INSERT INTO field_state (object_type, record_id, field, changed_at, source, changed_by, tiebreak, history_id)
         VALUES ($1, $2, $3, $4::timestamptz, $5, $6, $7, $8)
         ON CONFLICT (object_type, record_id, field) DO UPDATE
           SET changed_at = EXCLUDED.changed_at, source = EXCLUDED.source, changed_by = EXCLUDED.changed_by,
               tiebreak = EXCLUDED.tiebreak, history_id = EXCLUDED.history_id`,
        [objectType, recordId, field, changedAt, source, changedBy, tiebreak, history.id],
      );
      // The column name comes from the FIELDS allow-list (validated above), never from input as-is.
      await tx.query(`UPDATE ${TABLE[objectType]} SET ${field} = $1 WHERE id = $2`, [value, recordId]);
    }
    results.push({ field, value, outcome, historyId: history.id });
  }
  return { changedAt: new Date(changedAt), results };
}

/**
 * Portal saves are ordered by the database clock, read after the row lock (design §7).
 * One read, so every field of the save shares the same time.
 * @param {import('../db/index.js').Queryable} tx
 */
async function portalTime(tx) {
  const { rows: [row] } = await tx.query(
    `SELECT to_char(t AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS precise
       FROM (SELECT clock_timestamp() AS t) now`,
  );
  // The microsecond timestamp is both the time and the tiebreak: a later save always sorts higher.
  return { changedAt: row.precise, tiebreak: row.precise };
}

/** @param {Date | string | undefined} value */
function toIso(value) {
  return value instanceof Date ? value.toISOString() : value;
}

/** @param {Change} change */
function validate(change) {
  const { objectType, recordId, source, changedBy, fields } = change;
  if (!isObjectType(objectType)) throw new Error(`Unknown object type: ${objectType}`);
  if (typeof recordId !== 'string' || !recordId) throw new Error('recordId is required');
  if (typeof changedBy !== 'string' || !changedBy) throw new Error('changedBy is required');
  if (!fields || typeof fields !== 'object' || Object.keys(fields).length === 0) {
    throw new Error('A change needs at least one field');
  }
  for (const [field, value] of Object.entries(fields)) {
    if (!isKnownField(objectType, field)) {
      throw new Error(`Unknown field for ${objectType}: ${field} (allowed: ${FIELDS[objectType].join(', ')})`);
    }
    if (value !== null && typeof value !== 'string') throw new Error(`Field ${field} must be a string or null`);
  }
  if (source === 'salesforce') {
    if (change.changedAt === undefined) throw new Error('A Salesforce change needs changedAt (occurredAt)');
    if (typeof change.eventId !== 'string' || !change.eventId) throw new Error('A Salesforce change needs eventId');
  } else if (source === 'portal') {
    // The time of a portal edit always comes from the database clock, never from the caller.
    if (change.changedAt !== undefined) throw new Error('A portal change must not carry changedAt');
  } else {
    throw new Error(`Unknown source: ${source}`);
  }
}
