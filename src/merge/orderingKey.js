// Design v2 §7: which edit of a field wins.
//   ordering key = (changed_at at millisecond precision, source rank, tiebreak)
//   - changed_at: occurredAt for a webhook; Postgres clock_timestamp() for a portal save.
//   - source rank: Salesforce (1) beats portal (0) on an exact tie.
//   - tiebreak: eventId for Salesforce (higher wins); the microsecond database
//     timestamp for a portal save (later save wins).
// The higher key wins. This file is pure: no database, no clock.

/** @typedef {'salesforce' | 'portal'} Source */

/** @type {Readonly<Record<Source, number>>} */
export const SOURCE_RANK = Object.freeze({ portal: 0, salesforce: 1 });

/**
 * @typedef {object} OrderingKey
 * @property {number} ms        changed_at, whole milliseconds since the epoch
 * @property {number} rank      SOURCE_RANK of the source
 * @property {string} tiebreak  eventId or microsecond timestamp
 */

// "evt_1002" > "evt_999": compare digit runs as numbers, so the order matches intuition.
const naturalOrder = new Intl.Collator('en', { numeric: true });

/**
 * @param {{ changedAt: Date | string | number, source: Source, tiebreak: string }} parts
 * @returns {Readonly<OrderingKey>}
 */
export function makeKey({ changedAt, source, tiebreak }) {
  if (!(source in SOURCE_RANK)) throw new Error(`Unknown source: ${source}`);
  if (typeof tiebreak !== 'string' || tiebreak === '') throw new Error('An ordering key needs a non-empty tiebreak');
  return Object.freeze({ ms: toMillis(changedAt), rank: SOURCE_RANK[source], tiebreak });
}

/**
 * Compare two keys. Returns 1 if a wins, -1 if b wins, 0 if they are the same key.
 * @param {OrderingKey} a
 * @param {OrderingKey} b
 * @returns {-1 | 0 | 1}
 */
export function compareKeys(a, b) {
  if (a.ms !== b.ms) return a.ms > b.ms ? 1 : -1;
  if (a.rank !== b.rank) return a.rank > b.rank ? 1 : -1;
  const natural = naturalOrder.compare(a.tiebreak, b.tiebreak);
  if (natural !== 0) return natural > 0 ? 1 : -1;
  // Natural order can call "evt_01" and "evt_1" equal; fall back to plain text order.
  if (a.tiebreak === b.tiebreak) return 0;
  return a.tiebreak > b.tiebreak ? 1 : -1;
}

/**
 * Whole milliseconds. Extra digits are cut off (never rounded), so a portal time
 * of 11:10:00.400999 and a Salesforce time of 11:10:00.400 are the same millisecond.
 * @param {Date | string | number} value
 */
export function toMillis(value) {
  let ms;
  if (value instanceof Date) ms = value.getTime();
  else if (typeof value === 'number') ms = value;
  else if (typeof value === 'string') ms = Date.parse(value.replace(/(\.\d{3})\d+/, '$1'));
  else ms = NaN;
  if (!Number.isFinite(ms)) throw new Error(`Invalid changed_at: ${value}`);
  return Math.floor(ms);
}
