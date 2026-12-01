// Design v2 §7 and §8: decide, per field, whether an incoming edit becomes the
// current value. Pure logic: no database. Every outcome is still written to history
// by the caller; this only decides which outcome.

import { compareKeys } from './orderingKey.js';

/** @typedef {'applied' | 'superseded' | 'duplicate'} Outcome */

/**
 * @typedef {object} FieldVersion
 * @property {import('./orderingKey.js').OrderingKey} key
 * @property {string | null} value
 */

/**
 * Decide one field.
 * - No current value yet: applied.
 * - Same key as the current value, or the same edit re-sent (same millisecond,
 *   same source, same value): duplicate. The current value doesn't change.
 * - Higher key: applied. Lower key: superseded (kept in history, not current).
 * @param {FieldVersion | null | undefined} current
 * @param {FieldVersion} incoming
 * @returns {Outcome}
 */
export function decideField(current, incoming) {
  if (!current) return 'applied';
  const order = compareKeys(incoming.key, current.key);
  if (order === 0) return 'duplicate';
  const sameEdit = incoming.key.ms === current.key.ms
    && incoming.key.rank === current.key.rank
    && incoming.value === current.value;
  if (sameEdit) return 'duplicate';
  return order > 0 ? 'applied' : 'superseded';
}

/**
 * Decide every field of one change. Fields are independent: a change can win on
 * one field and lose on another.
 * @param {Map<string, FieldVersion>} currentByField
 * @param {{ key: import('./orderingKey.js').OrderingKey, fields: Record<string, string | null> }} change
 * @returns {Array<{ field: string, value: string | null, outcome: Outcome }>}
 */
export function decideChange(currentByField, change) {
  return Object.entries(change.fields).map(([field, value]) => ({
    field,
    value,
    outcome: decideField(currentByField.get(field), { key: change.key, value }),
  }));
}

/**
 * Apply decisions to a state map and return the new map (the input is not changed).
 * Used by tests to replay changes in different orders.
 * @param {Map<string, FieldVersion>} currentByField
 * @param {{ key: import('./orderingKey.js').OrderingKey, fields: Record<string, string | null> }} change
 */
export function applyToState(currentByField, change) {
  const next = new Map(currentByField);
  for (const { field, value, outcome } of decideChange(currentByField, change)) {
    if (outcome === 'applied') next.set(field, { key: change.key, value });
  }
  return next;
}
