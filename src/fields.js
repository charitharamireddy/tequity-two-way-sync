// The only fields this exercise syncs (brief: "about these fields, and no others").
// Field names match the database column names. The schema enforces the same list.

/** @typedef {'customer' | 'contact'} ObjectType */

/** @type {Readonly<Record<ObjectType, readonly string[]>>} */
export const FIELDS = Object.freeze({
  customer: Object.freeze(['name', 'status', 'owner']),
  contact: Object.freeze(['full_name', 'phone', 'email', 'city', 'owner', 'customer_id']),
});

/** @type {Readonly<Record<ObjectType, string>>} */
export const TABLE = Object.freeze({ customer: 'customers', contact: 'contacts' });

/** @param {unknown} objectType @returns {objectType is ObjectType} */
export function isObjectType(objectType) {
  return objectType === 'customer' || objectType === 'contact';
}

/** @param {ObjectType} objectType @param {string} field */
export function isKnownField(objectType, field) {
  return FIELDS[objectType].includes(field);
}
