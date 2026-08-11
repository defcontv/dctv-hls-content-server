import test from 'node:test';
import assert from 'node:assert/strict';
import { CapacityManager } from '../src/capacity.js';

function build(settings = {}) {
  let clock = 1_000_000;
  const config = {
    maxConcurrentViewers: 2,
    heartbeatSeconds: 5,
    slotTimeoutSeconds: 30,
    retryAfterSeconds: 15,
    ...settings,
  };
  const capacity = new CapacityManager(() => config, () => clock);
  return {
    capacity,
    config,
    advance(seconds) {
      clock += seconds * 1000;
    },
  };
}

test('claims succeed up to the cap and are refused past it', () => {
  const { capacity } = build();

  assert.equal(capacity.claim('a', 'track-1').ok, true);
  assert.equal(capacity.claim('b', 'track-2').ok, true);

  const third = capacity.claim('c', 'track-1');
  assert.equal(third.ok, false);
  assert.equal(third.reason, 'at-capacity');
  assert.equal(third.retryAfter, 15);
  assert.equal(capacity.active, 2);
});

test('re-claiming with the same session does not consume a second slot', () => {
  const { capacity } = build();

  capacity.claim('a', 'track-1');
  capacity.claim('a', 'track-1');
  capacity.claim('a', 'track-1');

  assert.equal(capacity.active, 1);
  assert.equal(capacity.available, 1);
});

test('switching streams moves the slot rather than taking another', () => {
  const { capacity } = build();

  capacity.claim('a', 'track-1');
  assert.equal(capacity.claim('a', 'track-2').ok, true);

  assert.equal(capacity.active, 1);
  assert.ok(capacity.holds('a', 'track-2'));
  assert.ok(!capacity.holds('a', 'track-1'));
});

test('releasing frees a slot immediately', () => {
  const { capacity } = build();

  capacity.claim('a', 'track-1');
  capacity.claim('b', 'track-1');
  assert.equal(capacity.claim('c', 'track-1').ok, false);

  capacity.release('a');
  assert.equal(capacity.claim('c', 'track-1').ok, true);
  assert.equal(capacity.active, 2);
});

test('a slot with no heartbeat is reclaimed after the timeout', () => {
  const { capacity, advance } = build();

  capacity.claim('a', 'track-1');
  capacity.claim('b', 'track-1');

  advance(31);

  assert.equal(capacity.reap(), 2);
  assert.equal(capacity.active, 0);
  assert.equal(capacity.claim('c', 'track-1').ok, true);
});

test('heartbeats keep a slot alive indefinitely', () => {
  const { capacity, advance } = build();

  capacity.claim('a', 'track-1');
  for (let i = 0; i < 10; i++) {
    advance(20);
    assert.equal(capacity.touch('a'), true);
  }
  assert.equal(capacity.active, 1);
});

test('touch reports false once a slot has expired', () => {
  const { capacity, advance } = build();

  capacity.claim('a', 'track-1');
  advance(31);

  assert.equal(capacity.touch('a'), false);
  assert.equal(capacity.active, 0);
});

test('holds is false for an expired or foreign slot', () => {
  const { capacity, advance } = build();

  capacity.claim('a', 'track-1');
  assert.equal(capacity.holds('a', 'track-1'), true);
  assert.equal(capacity.holds('a', 'track-2'), false);
  assert.equal(capacity.holds('nobody', 'track-1'), false);

  advance(31);
  assert.equal(capacity.holds('a', 'track-1'), false);
});

test('the cap follows a live config change', () => {
  const { capacity, config } = build();

  capacity.claim('a', 'track-1');
  capacity.claim('b', 'track-1');
  assert.equal(capacity.claim('c', 'track-1').ok, false);

  config.maxConcurrentViewers = 3;
  assert.equal(capacity.claim('c', 'track-1').ok, true);
  assert.equal(capacity.max, 3);
});

test('lowering the cap below the active count stops new claims without evicting', () => {
  const { capacity, config } = build({ maxConcurrentViewers: 3 });

  capacity.claim('a', 'track-1');
  capacity.claim('b', 'track-1');
  capacity.claim('c', 'track-1');

  config.maxConcurrentViewers = 1;

  assert.equal(capacity.active, 3);
  assert.equal(capacity.available, 0);
  assert.equal(capacity.claim('d', 'track-1').ok, false);
  // Existing viewers keep watching; the count drains as they leave.
  assert.equal(capacity.touch('a'), true);
});

test('streamOf reports which stream a slot is watching', () => {
  const { capacity, advance } = build();

  capacity.claim('a', 'track-1');
  assert.equal(capacity.streamOf('a'), 'track-1');

  capacity.claim('a', 'track-2');
  assert.equal(capacity.streamOf('a'), 'track-2');

  assert.equal(capacity.streamOf('nobody'), null);

  advance(31);
  assert.equal(capacity.streamOf('a'), null);
});

test('viewersByStream counts live slots per stream', () => {
  const { capacity } = build({ maxConcurrentViewers: 10 });

  capacity.claim('a', 'track-1');
  capacity.claim('b', 'track-1');
  capacity.claim('c', 'track-2');

  // Spread to a plain object: the counter uses a null-prototype map.
  assert.deepEqual({ ...capacity.viewersByStream() }, { 'track-1': 2, 'track-2': 1 });
});

test('stats reaps before reporting', () => {
  const { capacity, advance } = build();

  capacity.claim('a', 'track-1');
  advance(31);

  const stats = capacity.stats();
  assert.equal(stats.active, 0);
  assert.equal(stats.max, 2);
  assert.equal(stats.available, 2);
  assert.deepEqual({ ...stats.byStream }, {});
});
