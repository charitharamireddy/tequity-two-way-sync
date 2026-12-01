// Subtask 0: project setup. Config matches the design, and the fake clock behaves.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaultConfig, makeConfig } from '../src/config.js';
import { FakeClock, systemClock } from '../src/clock.js';

test('runtime is Node.js 20 or newer (brief requirement)', () => {
  const major = Number(process.versions.node.split('.')[0]);
  assert.ok(major >= 20, `Node ${process.versions.node} is too old`);
});

test('config matches design v2 numbers', () => {
  assert.equal(defaultConfig.rateLimit.refillPerSecond, 90);
  assert.equal(defaultConfig.rateLimit.bucketSize, 10);
  // Any 1-second window: bucket + refill must not exceed the 100/s cap.
  assert.ok(defaultConfig.rateLimit.bucketSize + defaultConfig.rateLimit.refillPerSecond <= 100);
  assert.equal(defaultConfig.rateLimit.slowDownStartPerSecond, 45);
  assert.equal(defaultConfig.circuitBreaker.failuresToOpen, 5);
  assert.equal(defaultConfig.circuitBreaker.probeIntervalMs, 30_000);
  assert.equal(defaultConfig.reconcile.pageSize, 2_000);
  assert.equal(defaultConfig.retry.backoffMaxMs, 60_000);
  assert.equal(defaultConfig.integrationUser, 'sync.integration@client.example');
});

test('config cannot be changed at runtime', () => {
  assert.ok(Object.isFrozen(defaultConfig));
  assert.ok(Object.isFrozen(defaultConfig.rateLimit));
  assert.throws(() => {
    'use strict';
    /** @type {any} */ (defaultConfig.rateLimit).refillPerSecond = 1000;
  }, TypeError);
});

test('makeConfig overrides one value and leaves defaults untouched', () => {
  const demo = makeConfig({ rateLimit: { refillPerSecond: 5 } });
  assert.equal(demo.rateLimit.refillPerSecond, 5);
  assert.equal(demo.rateLimit.bucketSize, 10, 'other values in the section are kept');
  assert.equal(defaultConfig.rateLimit.refillPerSecond, 90, 'defaults unchanged');
  assert.throws(() => makeConfig(/** @type {any} */ ({ nope: {} })), /Unknown config section/);
});

test('FakeClock starts at the given time and only moves when told', () => {
  const clock = new FakeClock('2026-11-02T11:30:04.000Z');
  const start = clock.now();
  assert.equal(new Date(start).toISOString(), '2026-11-02T11:30:04.000Z');
  assert.equal(clock.now(), start, 'does not move by itself');
  clock.advance(400);
  assert.equal(new Date(clock.now()).toISOString(), '2026-11-02T11:30:04.400Z');
  clock.set('2026-11-02T12:00:00.000Z');
  assert.equal(new Date(clock.now()).toISOString(), '2026-11-02T12:00:00.000Z');
});

test('FakeClock never moves backwards', () => {
  const clock = new FakeClock();
  assert.throws(() => clock.advance(-1));
  assert.throws(() => clock.set('2000-01-01T00:00:00.000Z'));
});

test('systemClock follows real time', () => {
  const before = Date.now();
  const now = systemClock.now();
  assert.ok(now >= before && now - before < 1_000);
});
