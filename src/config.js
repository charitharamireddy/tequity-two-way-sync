// All tunable numbers in one place. Values come from design-document-v2.html.
// Tests and the demo may override them (e.g. a low rate cap so waiting is visible),
// but the code must always enforce whatever value it is given.

/**
 * @typedef {object} Config
 * @property {{ refillPerSecond: number, bucketSize: number, slowDownStartPerSecond: number,
 *              slowDownStepPerSecond: number, slowDownStepEveryMs: number, defaultRetryAfterMs: number }} rateLimit
 * @property {{ backoffBaseMs: number, backoffMaxMs: number }} retry
 * @property {{ failuresToOpen: number, probeIntervalMs: number }} circuitBreaker
 * @property {{ pageSize: number, overlapMs: number, intervalMs: number }} reconcile
 * @property {{ pollIntervalMs: number, leaseMs: number }} worker
 * @property {{ oldestPendingAlertMs: number, webhookSilenceAlertMs: number,
 *              errorRateAlert: number, sustainedForMs: number }} monitoring
 * @property {string} integrationUser
 */

/** @type {Readonly<Config>} */
export const defaultConfig = deepFreeze({
  // §6 + diagram: token bucket, 90 tokens/s, holds at most 10, so any 1 s window <= 100 calls.
  rateLimit: {
    refillPerSecond: 90,
    bucketSize: 10,
    // After a 429: pause for Retry-After (or the default), resume at 45/s, add 5/s every 10 s.
    slowDownStartPerSecond: 45,
    slowDownStepPerSecond: 5,
    slowDownStepEveryMs: 10_000,
    defaultRetryAfterMs: 5_000,
  },
  // §6: retry 5xx / timeouts with backoff 1, 2, 4 … up to 60 s.
  retry: {
    backoffBaseMs: 1_000,
    backoffMaxMs: 60_000,
  },
  // §6 / §10: open after 5 failures in a row; one probe every 30 s while open.
  circuitBreaker: {
    failuresToOpen: 5,
    probeIntervalMs: 30_000,
  },
  // §1 / §10: changed-since query, 2,000 records per call.
  // overlapMs and intervalMs are plan decision D2 (not yet stated in design v2).
  reconcile: {
    pageSize: 2_000,
    overlapMs: 5 * 60_000,
    intervalMs: 15 * 60_000,
  },
  // Diagram: worker wakes on NOTIFY and also polls. leaseMs = outbox.locked_until (plan D2.4).
  worker: {
    pollIntervalMs: 1_000,
    leaseMs: 60_000,
  },
  // §11: the three numbers and when we call someone.
  monitoring: {
    oldestPendingAlertMs: 60_000,
    webhookSilenceAlertMs: 5 * 60_000,
    errorRateAlert: 0.05,
    sustainedForMs: 5 * 60_000,
  },
  // §1 / §9: our dedicated Salesforce user. A webhook from it is our own echo.
  integrationUser: 'sync.integration@client.example',
});

/**
 * Returns a new config with some sections overridden. Defaults are never changed.
 * Example: makeConfig({ rateLimit: { refillPerSecond: 5 } })
 * @param {Partial<{[K in keyof Config]: Partial<Config[K]>}>} [overrides]
 * @returns {Readonly<Config>}
 */
export function makeConfig(overrides = {}) {
  /** @type {any} */
  const merged = {};
  for (const [key, value] of Object.entries(defaultConfig)) {
    const override = /** @type {any} */ (overrides)[key];
    if (override === undefined) merged[key] = value;
    else if (typeof value === 'object') merged[key] = { ...value, ...override };
    else merged[key] = override;
  }
  for (const key of Object.keys(overrides)) {
    if (!(key in defaultConfig)) throw new Error(`Unknown config section: ${key}`);
  }
  return deepFreeze(merged);
}

/** @template T @param {T} obj @returns {T} */
function deepFreeze(obj) {
  for (const value of Object.values(/** @type {object} */ (obj))) {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) deepFreeze(value);
  }
  return Object.freeze(obj);
}
