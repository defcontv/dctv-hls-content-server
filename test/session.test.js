import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCookies, readSessionId, sessionMiddleware } from '../src/session.js';

/**
 * Minimal req/res stand-ins — enough for the middleware, nothing more.
 * `secure` mirrors req.secure, which Express derives from X-Forwarded-Proto.
 */
function run(cookieHeader, { secure = true } = {}) {
  const req = { secure, headers: cookieHeader ? { cookie: cookieHeader } : {} };
  const res = {
    issued: null,
    cleared: [],
    cookie(name, value, options) { this.issued = { name, value, options }; },
    clearCookie(name, options) { this.cleared.push({ name, options }); },
  };
  let called = false;
  sessionMiddleware(req, res, () => { called = true; });
  assert.ok(called, 'middleware must call next()');
  return { req, res };
}

/** The name the cookie takes over TLS, which is how the site is served. */
const NAME = '__Host-hcs_sid';

test('parseCookies ignores malformed pairs and decodes values', () => {
  const out = parseCookies('a=1; broken; b=%20spaced%20');
  assert.equal(out.a, '1');
  assert.equal(out.b, ' spaced ');
  assert.ok(!('broken' in out));
});

test('parseCookies cannot be used to reach Object.prototype', () => {
  const out = parseCookies('__proto__=polluted; constructor=x');
  assert.equal(Object.getPrototypeOf(out), null);
  assert.equal({}.polluted, undefined);
});

test('a first-time visitor is issued a signed cookie', () => {
  const { req, res } = run(null);
  assert.match(req.sessionId, /^[0-9a-f]{8}-/);
  assert.ok(res.issued, 'a cookie should be set');
  assert.equal(res.issued.name, NAME);
  assert.equal(readSessionId(res.issued.value), req.sessionId);
});

test('the cookie is issued with the full set of protective attributes', () => {
  const { res } = run(null);
  const { options } = res.issued;
  assert.equal(options.httpOnly, true, 'no page script needs to read it');
  assert.equal(options.secure, true, 'must never travel in the clear');
  assert.equal(options.sameSite, 'lax');
  // __Host- is only honoured with Path=/ and no Domain; setting either wrong
  // makes the browser drop the cookie outright rather than fail quietly.
  assert.equal(options.path, '/');
  assert.ok(!('domain' in options), '__Host- forbids a Domain attribute');
});

test('a cookie we issued is accepted and not reissued', () => {
  const first = run(null);
  const second = run(`${NAME}=${first.res.issued.value}`);
  assert.equal(second.req.sessionId, first.req.sessionId);
  assert.equal(second.res.issued, null, 'existing session should be left alone');
});

test('a client-chosen session id is refused and replaced', () => {
  // Previously any [0-9a-f-]{36} was accepted, so a client could pick an id —
  // or adopt someone else's — and take over their capacity slot.
  const forged = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const { req, res } = run(`${NAME}=${forged}`);
  assert.notEqual(req.sessionId, forged);
  assert.ok(res.issued, 'an unsigned id must be replaced');
});

test('a tampered signature is refused', () => {
  const { res: issuedRes } = run(null);
  const [sid] = issuedRes.issued.value.split('.');
  const { req, res } = run(`${NAME}=${sid}.deadbeefdeadbeefdeadbeefdea`);
  assert.notEqual(req.sessionId, sid);
  assert.ok(res.issued);
});

test('over TLS an unprefixed cookie is ignored and cleared, not adopted', () => {
  // The attack the prefix exists to stop: a plain-HTTP response on the venue LAN
  // can write `hcs_sid`, but it cannot write `__Host-hcs_sid`. Even a
  // correctly signed id under the old name must not pin the session.
  const { res: issuedRes } = run(null);
  const { req, res } = run(`hcs_sid=${issuedRes.issued.value}`);

  const [injected] = issuedRes.issued.value.split('.');
  assert.notEqual(req.sessionId, injected, 'injectable name must not be trusted');
  assert.equal(res.issued.name, NAME);
  assert.deepEqual(res.cleared.map((c) => c.name), ['hcs_sid']);
});

test('plain HTTP keeps the unprefixed cookie so local dev still holds a session', () => {
  const first = run(null, { secure: false });
  assert.equal(first.res.issued.name, 'hcs_sid');
  assert.equal(first.res.issued.options.secure, false, 'Secure would be undeliverable');
  assert.deepEqual(first.res.cleared, [], 'nothing to clear off a plaintext request');

  const second = run(`hcs_sid=${first.res.issued.value}`, { secure: false });
  assert.equal(second.req.sessionId, first.req.sessionId);
  assert.equal(second.res.issued, null);
});

test('readSessionId rejects junk without throwing', () => {
  for (const value of [null, '', 'no-dot', '.', 'x.y', 'not-a-uuid.sig']) {
    assert.equal(readSessionId(value), null);
  }
});
