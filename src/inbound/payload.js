// Check a webhook body and turn it into our own names (design v2 §2, §5).
// The sample webhook uses camelCase field names ("phone"); we map them to our columns.
// Anything we do not recognise is rejected with 400 (brief: these fields, and no others).

/** Thrown for a payload we refuse. The endpoint answers 400 and stores nothing. */
export class ValidationError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'ValidationError';
  }
}

/** Webhook objectType → our object type. */
const OBJECT_TYPES = Object.freeze({ Customer: 'customer', Contact: 'contact' });

/** Webhook field name → our column name, per object type. */
export const WEBHOOK_FIELDS = Object.freeze({
  customer: Object.freeze({ name: 'name', status: 'status', owner: 'owner' }),
  contact: Object.freeze({
    fullName: 'full_name', phone: 'phone', email: 'email', city: 'city', owner: 'owner',
    customerId: 'customer_id', // the customer's Salesforce id; translated to ours later
  }),
});

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_ID = 200;
const MAX_VALUE = 1_000;

/**
 * @typedef {object} WebhookEvent
 * @property {string} eventId
 * @property {string} sfRecordId
 * @property {import('../fields.js').ObjectType} objectType
 * @property {string} occurredAt                       ISO time from Salesforce
 * @property {string} changedBy
 * @property {Record<string, string | null>} fields  our column names
 * @property {string | null} portalId                our id, if the record came from the portal
 * @property {object} payload                        the body as received
 */

/**
 * @param {string} rawBody
 * @returns {WebhookEvent}
 */
export function parseWebhook(rawBody) {
  let body;
  try {
    body = JSON.parse(rawBody);
  } catch {
    throw new ValidationError('Body is not valid JSON');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ValidationError('Body must be a JSON object');

  const eventId = requireString(body, 'eventId', MAX_ID);
  const sfRecordId = requireString(body, 'recordId', MAX_ID);
  const changedBy = requireString(body, 'changedBy', MAX_ID);

  const objectType = OBJECT_TYPES[/** @type {keyof typeof OBJECT_TYPES} */ (body.objectType)];
  if (!objectType) throw new ValidationError(`objectType must be one of: ${Object.keys(OBJECT_TYPES).join(', ')}`);

  const occurredAt = requireString(body, 'occurredAt', 64);
  if (!ISO_TIME.test(occurredAt) || !Number.isFinite(Date.parse(occurredAt))) {
    throw new ValidationError('occurredAt must be an ISO 8601 time with a time zone');
  }

  let portalId = null;
  if (body.portalId !== undefined && body.portalId !== null) {
    if (typeof body.portalId !== 'string' || !UUID.test(body.portalId)) throw new ValidationError('portalId must be a UUID');
    portalId = body.portalId.toLowerCase();
  }

  const changed = body.changedFields;
  if (!changed || typeof changed !== 'object' || Array.isArray(changed) || Object.keys(changed).length === 0) {
    throw new ValidationError('changedFields must be an object with at least one field');
  }
  const map = /** @type {Record<string, string>} */ (WEBHOOK_FIELDS[objectType]);
  /** @type {Record<string, string | null>} */
  const fields = {};
  for (const [name, value] of Object.entries(changed)) {
    const column = map[name];
    if (!column) throw new ValidationError(`Unknown field for ${body.objectType}: ${name}`);
    if (value !== null && typeof value !== 'string') throw new ValidationError(`Field ${name} must be a string or null`);
    if (typeof value === 'string' && value.length > MAX_VALUE) throw new ValidationError(`Field ${name} is too long`);
    fields[column] = value;
  }

  return { eventId, sfRecordId, objectType, occurredAt, changedBy, fields, portalId, payload: body };
}

/** @param {any} body @param {string} name @param {number} maxLength */
function requireString(body, name, maxLength) {
  const value = body[name];
  if (typeof value !== 'string' || value.trim() === '') throw new ValidationError(`${name} is required`);
  if (value.length > maxLength) throw new ValidationError(`${name} is too long`);
  return value;
}
