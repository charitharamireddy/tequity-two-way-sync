// Time is injected everywhere, so tests can control it and never sleep.
// Code asks clock.now() instead of calling Date.now() directly.

/**
 * @typedef {object} Clock
 * @property {() => number} now  milliseconds since the Unix epoch
 */

/** The real clock, used in production and the demo. @type {Clock} */
export const systemClock = Object.freeze({
  now: () => Date.now(),
});

/**
 * A clock that only moves when a test tells it to.
 * Default start: the day of the brief's sample webhook.
 * @implements {Clock}
 */
export class FakeClock {
  /** @param {number | string | Date} [start] */
  constructor(start = '2026-11-02T11:00:00.000Z') {
    this._now = toMs(start);
  }

  now() {
    return this._now;
  }

  /** Move forward by ms. Time never goes backwards. @param {number} ms */
  advance(ms) {
    if (!Number.isFinite(ms) || ms < 0) throw new Error(`advance() needs a non-negative number, got ${ms}`);
    this._now += ms;
    return this._now;
  }

  /** Jump to an absolute time (must not be earlier than now). @param {number | string | Date} time */
  set(time) {
    const ms = toMs(time);
    if (ms < this._now) throw new Error('FakeClock cannot move backwards');
    this._now = ms;
    return this._now;
  }
}

/** @param {number | string | Date} value */
function toMs(value) {
  const ms = value instanceof Date ? value.getTime() : typeof value === 'string' ? Date.parse(value) : value;
  if (!Number.isFinite(ms)) throw new Error(`Invalid time: ${value}`);
  return ms;
}
