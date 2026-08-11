import test from 'node:test';
import assert from 'node:assert/strict';
import { healthzRoute, isLocalRequest } from '../src/routes/api.js';
import { HealthMonitor, publicReason } from '../src/health.js';

/** Minimal req/res stand-ins — enough for the route, nothing more. */
function call(route, { remoteAddress = '127.0.0.1', headers = {} } = {}) {
  const req = {
    socket: { remoteAddress },
    get(name) {
      return headers[name.toLowerCase()];
    },
  };
  const res = {
    code: 200,
    body: null,
    type() { return this; },
    status(code) { this.code = code; return this; },
    send(body) { this.body = body; return this; },
    json(body) { this.body = body; return this; },
  };
  route(req, res);
  return res;
}

function route({ streams = {}, filePath = '/opt/hls-content-server/config/hcs.yaml' } = {}) {
  const health = { publicSnapshot: () => streams, snapshot: () => streams };
  const configStore = {
    filePath,
    loadedAt: new Date(0),
    current: { streams: [] },
    visibleStreams: [],
  };
  const capacity = { stats: () => ({ active: 0, max: 10, available: 10, byStream: {} }) };
  return healthzRoute({ configStore, capacity, health });
}

/* ---- who may read it ------------------------------------------------- */

test('a loopback request is served', () => {
  const res = call(route());
  assert.equal(res.code, 200);
  assert.equal(res.body.ok, true);
});

test('IPv6 loopback and IPv4-mapped loopback are served', () => {
  for (const address of ['::1', '::ffff:127.0.0.1', '127.0.0.53']) {
    assert.equal(call(route(), { remoteAddress: address }).code, 200, address);
  }
});

test('a request from off the box is refused', () => {
  // null, not undefined: undefined would fall back to the helper's default.
  for (const address of ['10.1.2.3', '192.168.1.9', '::ffff:10.1.2.3', null]) {
    const res = call(route(), { remoteAddress: address });
    assert.equal(res.code, 403, `${address} should be refused`);
    assert.equal(res.body, '/healthz is localhost only');
  }
});

test('a request with no peer address at all is refused', () => {
  assert.equal(isLocalRequest({ socket: {}, get: () => undefined }), false);
  assert.equal(isLocalRequest({ get: () => undefined }), false);
});

/**
 * The gate reads the socket, not req.ip. `trust proxy` is on, so req.ip is
 * whatever the client put in X-Forwarded-For — gating on it would be no gate.
 */
test('a spoofed X-Forwarded-For cannot buy access from off the box', () => {
  const res = call(route(), {
    remoteAddress: '10.1.2.3',
    headers: { 'x-forwarded-for': '127.0.0.1' },
  });
  assert.equal(res.code, 403);
});

/**
 * nginx appends the real client, so a remote viewer forging a loopback entry
 * still leaves their own address in the chain. Every hop has to be local.
 */
test('a forwarded chain naming any non-local hop is refused', () => {
  for (const chain of ['127.0.0.1, 10.1.2.3', '10.1.2.3', '10.1.2.3, 127.0.0.1']) {
    const res = call(route(), { headers: { 'x-forwarded-for': chain } });
    assert.equal(res.code, 403, chain);
  }
});

test('nginx forwarding a request made on the box is served', () => {
  const res = call(route(), { headers: { 'x-forwarded-for': '127.0.0.1' } });
  assert.equal(res.code, 200);
});

test('isLocalRequest is exported and agrees with the route', () => {
  assert.equal(isLocalRequest({ socket: { remoteAddress: '127.0.0.1' }, get: () => undefined }), true);
  assert.equal(isLocalRequest({ socket: { remoteAddress: '10.0.0.1' }, get: () => undefined }), false);
});

/* ---- what it discloses ------------------------------------------------ */

test('the payload never names the upstream', () => {
  const monitor = new HealthMonitor({ current: { health: {} } });
  monitor.reportFailure('track1', 'upstream redirected off-origin (http://media.lan:8443)');
  monitor.reportFailure('track2', 'getaddrinfo ENOTFOUND media-secret.lan');

  const res = call(route({ streams: monitor.publicSnapshot() }));
  const serialised = JSON.stringify(res.body);
  for (const secret of ['media.lan', 'media-secret.lan', '8443', 'http://']) {
    assert.ok(!serialised.includes(secret), `payload leaked ${secret}: ${serialised}`);
  }
});

test('publicSnapshot keeps the state an operator needs', () => {
  const monitor = new HealthMonitor({ current: { health: {} } });
  monitor.reportFailure('track1', 'upstream returned 404');
  const entry = monitor.publicSnapshot().track1;
  assert.equal(entry.state, 'offline');
  assert.equal(entry.reason, 'upstream-404');
  assert.ok(entry.checkedAt, 'checkedAt should still be reported');
  assert.ok(!('error' in entry), 'raw error text must not be exposed');
});

test('snapshot still carries full detail for the log', () => {
  const monitor = new HealthMonitor({ current: { health: {} } });
  monitor.reportFailure('track1', 'upstream redirected off-origin (http://media.lan:8443)');
  assert.match(monitor.snapshot().track1.error, /media\.lan/);
});

test('publicReason maps failures onto an address-free vocabulary', () => {
  assert.equal(publicReason('upstream returned 404'), 'upstream-404');
  assert.equal(publicReason('upstream 502'), 'upstream-502');
  assert.equal(publicReason('timed out'), 'timeout');
  assert.equal(publicReason('upstream timed out'), 'timeout');
  assert.equal(publicReason('response is not an HLS playlist'), 'not-a-playlist');
  assert.equal(publicReason('too many upstream redirects'), 'bad-redirect');
  assert.equal(publicReason('upstream redirected off-origin (http://media.lan)'), 'bad-redirect');
  assert.equal(publicReason(null), null);
});

/** The allowlist is the point: a reason added later cannot start leaking. */
test('an unrecognised reason collapses to a safe label', () => {
  assert.equal(publicReason('connect ECONNREFUSED 10.9.9.9:8443'), 'unreachable');
  assert.equal(publicReason('something new mentioning https://media.lan'), 'unreachable');
});
