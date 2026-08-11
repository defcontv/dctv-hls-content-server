import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ViewershipLog } from '../src/viewership.js';

function build() {
  let clock = 1_700_000_000_000;
  const settings = { enabled: true, logIntervalMinutes: 15, persistPath: '' };
  return {
    log: new ViewershipLog(() => settings, () => clock),
    advance(seconds) {
      clock += seconds * 1000;
    },
  };
}

test('each distinct device is counted once per stream', () => {
  const { log } = build();

  assert.equal(log.record('device-a', 'track-1'), true);
  assert.equal(log.record('device-b', 'track-1'), true);
  assert.equal(log.record('device-c', 'track-2'), true);

  const counts = log.counts();
  assert.equal(counts.byStream['track-1'], 2);
  assert.equal(counts.byStream['track-2'], 1);
});

test('repeat playlist requests from one device do not inflate the count', () => {
  const { log } = build();

  // A player polls its media playlist every few seconds for hours.
  for (let i = 0; i < 500; i++) {
    log.record('device-a', 'track-1');
  }

  assert.equal(log.counts().byStream['track-1'], 1);
  assert.equal(log.counts().totalDevices, 1);
});

test('record reports whether the device was new to that stream', () => {
  const { log } = build();
  assert.equal(log.record('device-a', 'track-1'), true, 'first time');
  assert.equal(log.record('device-a', 'track-1'), false, 'already seen');
});

test('a device watching two tracks counts on each, but once overall', () => {
  const { log } = build();

  log.record('device-a', 'track-1');
  log.record('device-a', 'track-2');
  log.record('device-b', 'track-1');

  const counts = log.counts();
  assert.equal(counts.byStream['track-1'], 2);
  assert.equal(counts.byStream['track-2'], 1);
  assert.equal(counts.totalDevices, 2, 'distinct devices overall, not the sum');
});

test('missing session or stream is ignored rather than counted', () => {
  const { log } = build();

  assert.equal(log.record(null, 'track-1'), false);
  assert.equal(log.record('device-a', null), false);
  assert.equal(log.record(undefined, undefined), false);
  assert.equal(log.counts().totalDevices, 0);
});

test('counts start empty', () => {
  const { log } = build();
  assert.deepEqual(log.counts().byStream, {});
  assert.equal(log.counts().totalDevices, 0);
});

test('the persisted file holds counts only — never device identifiers', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'hcs-viewership-'));
  const file = path.join(dir, 'viewership.json');
  const { log } = build();

  log.record('3f2a1b4c-dead-beef-0000-111122223333', 'track-1');
  log.record('9c8b7a6d-cafe-f00d-0000-444455556666', 'track-1');
  log.save(file);

  const raw = readFileSync(file, 'utf8');
  assert.ok(!raw.includes('3f2a1b4c'), 'no device id on disk');
  assert.ok(!raw.includes('9c8b7a6d'), 'no device id on disk');
  assert.ok(!raw.includes('dead-beef'), 'no device id on disk');

  const parsed = JSON.parse(raw);
  assert.equal(parsed.byStream['track-1'], 2);
  assert.equal(parsed.totalDevices, 2);
});

test('the log line reports counts and leaks no identifiers', () => {
  const { log } = build();
  log.record('3f2a1b4c-dead-beef-0000-111122223333', 'track-1');
  log.record('9c8b7a6d-cafe-f00d-0000-444455556666', 'track-1');
  log.record('9c8b7a6d-cafe-f00d-0000-444455556666', 'track-2');

  const lines = [];
  const original = console.log;
  console.log = (line) => lines.push(line);
  try {
    log.logSummary();
  } finally {
    console.log = original;
  }

  assert.equal(lines.length, 1);
  assert.match(lines[0], /total=2/);
  assert.match(lines[0], /track-1=2/);
  assert.match(lines[0], /track-2=1/);
  assert.ok(!lines[0].includes('3f2a1b4c'), 'no device id in the log');
  assert.ok(!lines[0].includes('9c8b7a6d'), 'no device id in the log');
});

test('totals survive a restart through the counts file', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'hcs-viewership-'));
  const file = path.join(dir, 'viewership.json');

  const first = build();
  first.log.record('device-a', 'track-1');
  first.log.record('device-b', 'track-1');
  first.log.record('device-c', 'track-2');
  first.log.save(file);

  // Fresh process.
  const second = build();
  assert.equal(second.log.counts().totalDevices, 0);
  second.log.load(file);

  const counts = second.log.counts();
  assert.equal(counts.byStream['track-1'], 2);
  assert.equal(counts.byStream['track-2'], 1);
  assert.equal(counts.totalDevices, 3);

  // New devices after the restart add on top of the restored baseline.
  second.log.record('device-d', 'track-1');
  assert.equal(second.log.counts().byStream['track-1'], 3);
  assert.equal(second.log.counts().totalDevices, 4);
});

test('a device seen again after a restart is counted twice (documented limit)', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'hcs-viewership-'));
  const file = path.join(dir, 'viewership.json');

  const first = build();
  first.log.record('device-a', 'track-1');
  first.log.save(file);

  const second = build();
  second.log.load(file);
  second.log.record('device-a', 'track-1'); // same device, new process

  // Identifiers aren't persisted, so the returning device can't be recognised.
  assert.equal(second.log.counts().byStream['track-1'], 2);
});

test('load on a missing file is a no-op, not a crash', () => {
  const { log } = build();
  assert.equal(log.load('/nonexistent/hcs/viewership.json'), false);
  assert.equal(log.counts().totalDevices, 0);
});
