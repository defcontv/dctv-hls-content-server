import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ConfigStore, parseConfig } from '../src/config.js';

const MINIMAL = `
streams:
  - id: track-1
    title: Track 1
    url: http://10.0.0.5:8080/hls/track1/index.m3u8
`;

test('parseConfig applies defaults', () => {
  const config = parseConfig(MINIMAL);
  assert.equal(config.server.port, 8080);
  assert.equal(config.capacity.maxConcurrentViewers, 150);
  assert.equal(config.streams[0].enabled, true);
});

test('parseConfig precomputes the upstream base directory', () => {
  const config = parseConfig(MINIMAL);
  assert.equal(config.streams[0].upstreamBase, 'http://10.0.0.5:8080/hls/track1/');
});

test('external links default to empty so the section stays hidden', () => {
  const config = parseConfig(MINIMAL);
  assert.deepEqual(config.external.links, []);
  assert.ok(config.external.title.length > 0);
});

test('error messages default to empty so the page shows no random line', () => {
  const config = parseConfig(MINIMAL);
  assert.deepEqual(config.errorMessages, []);
});

test('error messages are read as written, and a blank one is rejected', () => {
  const config = parseConfig(`
errorMessages:
  - "Somebody unplugged something."
  - "Blame the network. Everyone else does."
${MINIMAL}
`);
  assert.deepEqual(config.errorMessages, [
    'Somebody unplugged something.',
    'Blame the network. Everyone else does.',
  ]);

  // An empty string would render as a stray blank line under the message.
  assert.throws(() => parseConfig(`
errorMessages:
  - ""
${MINIMAL}
`));
});

test('external links are validated like any other link', () => {
  const config = parseConfig(`
external:
  note: "Off-network options"
  links:
    - { label: "Public stream", url: "https://example.com/live" }
${MINIMAL}
`);
  assert.equal(config.external.links.length, 1);
  assert.equal(config.external.note, 'Off-network options');

  assert.throws(
    () =>
      parseConfig(`
external:
  links:
    - { label: "Broken", url: "example.com/no-scheme" }
`),
  );
});

test('parseConfig rejects link URLs that are not http(s)', () => {
  // These parse as URLs, so a bare .url() lets them through and straight into
  // an href on every page.
  for (const url of [
    'javascript:alert(document.cookie)',
    'data:text/html,<script>alert(1)</script>',
    'file:///etc/passwd',
  ]) {
    assert.throws(
      () => parseConfig(`site:\n  links:\n    - { label: X, url: "${url}" }\n`),
      /http:\/\/ or https:\/\//,
      `expected ${url} to be rejected`,
    );
    assert.throws(
      () => parseConfig(`external:\n  links:\n    - { label: X, url: "${url}" }\n`),
      /http:\/\/ or https:\/\//,
    );
    assert.throws(
      () => parseConfig(`site:\n  headerLinks:\n    - { label: X, url: "${url}" }\n`),
      /http:\/\/ or https:\/\//,
    );
  }
});

test('parseConfig rejects a stream URL that is not http(s)', () => {
  assert.throws(
    () =>
      parseConfig(`
streams:
  - { id: t1, title: One, url: "file:///etc/passwd" }
`),
    /http:\/\/ or https:\/\//,
  );
});

test('parseConfig rejects duplicate stream ids', () => {
  assert.throws(
    () =>
      parseConfig(`
streams:
  - { id: dup, title: One, url: "http://a.example/1.m3u8" }
  - { id: dup, title: Two, url: "http://a.example/2.m3u8" }
`),
    /duplicate stream id/,
  );
});

test('parseConfig rejects a malformed stream id', () => {
  assert.throws(
    () =>
      parseConfig(`
streams:
  - { id: "Track One", title: One, url: "http://a.example/1.m3u8" }
`),
    /lowercase letters/,
  );
});

test('parseConfig rejects a non-URL stream url', () => {
  assert.throws(
    () =>
      parseConfig(`
streams:
  - { id: t1, title: One, url: "not a url" }
`),
  );
});

test('parseConfig rejects a timeout that would evict active viewers', () => {
  assert.throws(
    () =>
      parseConfig(`
capacity:
  heartbeatSeconds: 30
  slotTimeoutSeconds: 10
`),
    /must be greater than/,
  );
});

test('a rejected reload keeps the previous config live', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'hcs-config-'));
  const file = path.join(dir, 'hcs.yaml');
  writeFileSync(file, MINIMAL);

  const store = new ConfigStore(file);
  assert.equal(store.current.streams.length, 1);

  // The kind of thing a tired operator types at 2am.
  writeFileSync(file, 'streams:\n  - id: [broken\n');
  assert.equal(store.reload(), false);
  assert.equal(store.current.streams.length, 1);
  assert.equal(store.stream('track-1').title, 'Track 1');

  // And a good edit still applies.
  writeFileSync(
    file,
    `${MINIMAL}\n  - id: track-2\n    title: Track 2\n    url: http://10.0.0.5:8080/hls/track2/index.m3u8\n`,
  );
  assert.equal(store.reload(), true);
  assert.equal(store.current.streams.length, 2);

  store.close();
});

test('visibleStreams hides disabled streams', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'hcs-config-'));
  const file = path.join(dir, 'hcs.yaml');
  writeFileSync(
    file,
    `${MINIMAL}\n  - id: track-2\n    title: Track 2\n    url: http://a.example/2.m3u8\n    enabled: false\n`,
  );

  const store = new ConfigStore(file);
  assert.deepEqual(
    store.visibleStreams.map((s) => s.id),
    ['track-1'],
  );
  // ...but it's still addressable by id for operators.
  assert.ok(store.stream('track-2'));
  store.close();
});
