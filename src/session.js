import { randomUUID } from 'node:crypto';
import { sign, verify } from './secret.js';

const SID_COOKIE = 'hcs_sid';

/**
 * The name the cookie takes over TLS, which is how the site is actually served.
 *
 * `__Host-` is enforced by the browser, not by us: it refuses to store the
 * cookie unless it arrived over HTTPS with Path=/ and no Domain, and — the part
 * that matters here — it will not let a plain-HTTP response set or overwrite
 * one. Without the prefix, `Secure` only stops the cookie leaking outbound; an
 * attacker on the venue LAN answering a request on :80 could still write a
 * `hcs_sid` of their choosing into the jar and have the HTTPS site read it
 * back, pinning a victim onto a session id they control (a shared capacity slot
 * and a skewed device tally). The prefix closes the write side too.
 *
 * Plain HTTP keeps the unprefixed name so `npm run dev` on localhost, and a
 * direct curl at :8080 on the box, still hold a session.
 */
const SECURE_SID_COOKIE = `__Host-${SID_COOKIE}`;

const SID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** Minimal cookie parsing — avoids pulling in cookie-parser for one value. */
export function parseCookies(header) {
  const out = Object.create(null);
  if (!header) return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const name = part.slice(0, eq).trim();
    if (!name) continue;
    out[name] = decodeURIComponent(part.slice(eq + 1).trim());
  }
  return out;
}

/**
 * Read a session id back out of a cookie we issued.
 *
 * The signature is the point: a bare pattern check would accept any id the
 * client made up, which lets one browser adopt another's id and take over its
 * capacity slot (and skew the distinct-device tally). Returns null for anything
 * we didn't sign, which the caller treats as "new visitor".
 */
export function readSessionId(raw) {
  if (!raw) return null;
  const dot = raw.indexOf('.');
  if (dot < 0) return null;

  const sid = raw.slice(0, dot);
  if (!SID_PATTERN.test(sid)) return null;
  return verify(sid, raw.slice(dot + 1)) ? sid : null;
}

/**
 * Assigns every visitor a session id, used as the key for their capacity slot.
 *
 * The id is opaque and carries no personal data — it exists only so the server
 * can tell "this is the same browser still watching" from "this is a new
 * viewer wanting a slot".
 *
 * `req.secure` is the real scheme the viewer used, not ours: nginx terminates
 * TLS and passes X-Forwarded-Proto, which Express reads because `trust proxy`
 * is on. Leaving trustProxy false while behind the proxy makes every request
 * look plaintext here and downgrades the cookie with it.
 */
export function sessionMiddleware(req, res, next) {
  const cookies = parseCookies(req.headers.cookie);
  const secure = Boolean(req.secure);
  const name = secure ? SECURE_SID_COOKIE : SID_COOKIE;

  // Deliberately only the name matching this scheme: reading the unprefixed
  // cookie as a fallback over HTTPS would hand back exactly the injection the
  // prefix exists to prevent.
  let sid = readSessionId(cookies[name]);

  if (!sid) {
    sid = randomUUID();
    res.cookie(name, `${sid}.${sign(sid)}`, {
      httpOnly: true, // No page script has any use for it.
      secure,
      sameSite: 'lax', // Not 'strict': arriving from a link on an external site or the
      // schedule would drop the cookie and orphan a live slot.
      maxAge: 12 * 60 * 60 * 1000,
      path: '/',
    });
  }

  // Anything left under the old unprefixed name on a TLS request predates this
  // and is now dead weight the browser would still send over plain HTTP. Clear
  // it rather than leave a valid signed id sitting in the jar for a downgrade
  // to pick up. Fires once — the next request no longer carries it.
  if (secure && SID_COOKIE in cookies) {
    res.clearCookie(SID_COOKIE, { httpOnly: true, sameSite: 'lax', path: '/' });
  }

  req.sessionId = sid;
  next();
}
