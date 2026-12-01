// Subtask 2: merge engine (pure logic). Design v2 §7 and §8.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { makeKey, compareKeys, toMillis } from '../../src/merge/orderingKey.js';
import { decideField, decideChange, applyToState } from '../../src/merge/mergeField.js';

/** Salesforce edit. @param {string} at @param {string} eventId @param {Record<string, string|null>} fields */
const sf = (at, eventId, fields) => ({ key: makeKey({ changedAt: at, source: 'salesforce', tiebreak: eventId }), fields });
/** Portal edit. @param {string} at @param {Record<string, string|null>} fields */
const portal = (at, fields) => ({ key: makeKey({ changedAt: at, source: 'portal', tiebreak: at }), fields });
/** @param {any} change @param {string} field */
const version = (change, field) => ({ key: change.key, value: change.fields[field] });

describe('ordering key', () => {
  test('a later time wins', () => {
    const early = makeKey({ changedAt: '2026-11-02T11:10:00.000Z', source: 'salesforce', tiebreak: 'evt_2' });
    const late = makeKey({ changedAt: '2026-11-02T11:10:00.400Z', source: 'portal', tiebreak: 'x' });
    assert.equal(compareKeys(late, early), 1);
    assert.equal(compareKeys(early, late), -1);
  });

  test('times are compared at millisecond precision (extra digits are cut, not rounded)', () => {
    assert.equal(toMillis('2026-11-02T11:10:00.400999Z'), toMillis('2026-11-02T11:10:00.400Z'));
    assert.equal(toMillis(new Date('2026-11-02T11:10:00.400Z')), Date.parse('2026-11-02T11:10:00.400Z'));
  });

  test('exact tie: Salesforce beats portal (Q: who wins ties)', () => {
    const fromSf = makeKey({ changedAt: '2026-11-02T11:10:00.400Z', source: 'salesforce', tiebreak: 'evt_1' });
    const fromPortal = makeKey({ changedAt: '2026-11-02T11:10:00.400321Z', source: 'portal', tiebreak: 'zzz' });
    assert.equal(compareKeys(fromSf, fromPortal), 1);
  });

  test('Salesforce vs Salesforce tie: the higher eventId wins, compared as numbers', () => {
    const at = '2026-11-02T11:30:04.000Z';
    const e999 = makeKey({ changedAt: at, source: 'salesforce', tiebreak: 'evt_999' });
    const e1001 = makeKey({ changedAt: at, source: 'salesforce', tiebreak: 'evt_1001' });
    assert.equal(compareKeys(e1001, e999), 1, 'evt_1001 > evt_999');
  });

  test('portal vs portal in the same millisecond: the later microsecond timestamp wins', () => {
    const first = makeKey({ changedAt: '2026-11-02T11:10:00.400100Z', source: 'portal', tiebreak: '2026-11-02T11:10:00.400100Z' });
    const second = makeKey({ changedAt: '2026-11-02T11:10:00.400900Z', source: 'portal', tiebreak: '2026-11-02T11:10:00.400900Z' });
    assert.equal(compareKeys(second, first), 1);
  });

  test('the same key compares equal', () => {
    const a = makeKey({ changedAt: '2026-11-02T11:30:04.000Z', source: 'salesforce', tiebreak: 'evt_1001' });
    const b = makeKey({ changedAt: '2026-11-02T11:30:04.000Z', source: 'salesforce', tiebreak: 'evt_1001' });
    assert.equal(compareKeys(a, b), 0);
  });

  test('bad input is rejected', () => {
    assert.throws(() => makeKey({ changedAt: 'not a date', source: 'salesforce', tiebreak: 'e' }), /Invalid changed_at/);
    assert.throws(() => makeKey({ changedAt: '2026-11-02T11:00:00Z', source: /** @type {any} */ ('crm'), tiebreak: 'e' }), /Unknown source/);
    assert.throws(() => makeKey({ changedAt: '2026-11-02T11:00:00Z', source: 'salesforce', tiebreak: '' }), /tiebreak/);
  });
});

describe('deciding a field', () => {
  test('no current value yet: applied', () => {
    const pune = sf('2026-11-02T11:00:00.000Z', 'evt_900', { city: 'Pune' });
    assert.equal(decideField(null, version(pune, 'city')), 'applied');
  });

  test('same field, opposite sides: the newer edit wins (design §7 example)', () => {
    const noida = portal('2026-11-02T11:10:00.000Z', { city: 'Noida' });
    const pune = sf('2026-11-02T11:10:00.400Z', 'evt_1000', { city: 'Pune' });
    assert.equal(decideField(version(noida, 'city'), version(pune, 'city')), 'applied', 'Pune wins');
    assert.equal(decideField(version(pune, 'city'), version(noida, 'city')), 'superseded', 'Noida loses');
  });

  test('older webhook after a newer one: superseded (design §8)', () => {
    const evt1001 = sf('2026-11-02T11:30:04.000Z', 'evt_1001', { phone: '+919876543210' });
    const evt0999 = sf('2026-11-02T11:20:00.000Z', 'evt_0999', { phone: '+918111111111' });
    assert.equal(decideField(version(evt1001, 'phone'), version(evt0999, 'phone')), 'superseded');
  });

  test('the same edit again is a duplicate, never applied twice', () => {
    const evt1001 = sf('2026-11-02T11:30:04.000Z', 'evt_1001', { phone: '+919876543210' });
    assert.equal(decideField(version(evt1001, 'phone'), version(evt1001, 'phone')), 'duplicate');
    // Salesforce re-sends the same change with a new eventId.
    const resent = sf('2026-11-02T11:30:04.000Z', 'evt_1001b', { phone: '+919876543210' });
    assert.equal(decideField(version(evt1001, 'phone'), version(resent, 'phone')), 'duplicate');
  });

  test('different fields are decided independently: both edits survive', () => {
    const noida = portal('2026-11-02T11:10:00.000Z', { city: 'Noida' });
    const phone = sf('2026-11-02T11:10:00.400Z', 'evt_1001', { phone: '+919876543210' });
    let state = new Map();
    state = applyToState(state, noida);
    state = applyToState(state, phone);
    assert.equal(state.get('city')?.value, 'Noida');
    assert.equal(state.get('phone')?.value, '+919876543210');
  });

  test('a late webhook can lose on one field and win on another', () => {
    const evt1001 = sf('2026-11-02T11:30:04.000Z', 'evt_1001', { phone: '+919876543210' });
    const evt0999 = sf('2026-11-02T11:20:00.000Z', 'evt_0999', { phone: '+918111111111', email: 'ravi@client.example' });
    const state = applyToState(new Map(), evt1001);
    const decisions = decideChange(state, evt0999);
    assert.deepEqual(decisions, [
      { field: 'phone', value: '+918111111111', outcome: 'superseded' },
      { field: 'email', value: 'ravi@client.example', outcome: 'applied' },
    ]);
  });
});

describe('arrival order does not change the result', () => {
  /** @template T @param {T[]} items @returns {T[][]} */
  function permutations(items) {
    if (items.length <= 1) return [items];
    return items.flatMap((item, i) =>
      permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]));
  }

  test('every order of the brief scenario ends in the same state', () => {
    const changes = [
      sf('2026-11-02T11:00:00.000Z', 'evt_900', { city: 'Pune', phone: '+919000000000' }),
      portal('2026-11-02T11:10:00.000Z', { city: 'Noida' }),
      sf('2026-11-02T11:30:04.000Z', 'evt_1001', { phone: '+919876543210' }),
      sf('2026-11-02T11:20:00.000Z', 'evt_0999', { phone: '+918111111111' }),
    ];
    const finals = permutations(changes).map((order) => {
      const state = order.reduce(applyToState, new Map());
      return { city: state.get('city')?.value, phone: state.get('phone')?.value };
    });
    assert.equal(finals.length, 24);
    for (const final of finals) assert.deepEqual(final, { city: 'Noida', phone: '+919876543210' });
  });

  test('every order of a same-millisecond tie ends in the same state', () => {
    const at = '2026-11-02T11:10:00.400Z';
    const changes = [
      portal('2026-11-02T11:10:00.400500Z', { city: 'Noida' }),
      sf(at, 'evt_1001', { city: 'Pune' }),
      sf(at, 'evt_999', { city: 'Delhi' }),
    ];
    for (const order of permutations(changes)) {
      const state = order.reduce(applyToState, new Map());
      assert.equal(state.get('city')?.value, 'Pune', 'Salesforce beats portal; evt_1001 beats evt_999');
    }
  });
});
