import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Keyed signing for the two values we hand to clients and later trust back:
 * session cookies and the `_abs/` proxy references embedded in playlists.
 *
 * Set HCS_SECRET to keep signatures valid across restarts, so a mid-event
 * redeploy doesn't invalidate every viewer's cookie and force a fresh capacity
 * claim. Without it we generate a key per process, which is fine for a single
 * box: the cost of a restart is one reclaim round, not a broken site.
 */
const SECRET = process.env.HCS_SECRET
  ? Buffer.from(process.env.HCS_SECRET, 'utf8')
  : randomBytes(32);

if (!process.env.HCS_SECRET) {
  console.warn(
    '[secret] HCS_SECRET is not set; using a random per-process key. ' +
      'Sessions and playlist references will not survive a restart.',
  );
}

/** Truncated to 160 bits — far more than enough, and keeps playlists compact. */
export function sign(value) {
  return createHmac('sha256', SECRET).update(value).digest('base64url').slice(0, 27);
}

/** Constant-time signature check. Returns false for anything malformed. */
export function verify(value, signature) {
  if (typeof signature !== 'string') return false;
  const expected = Buffer.from(sign(value), 'utf8');
  const actual = Buffer.from(signature, 'utf8');
  if (expected.length !== actual.length) return false;
  return timingSafeEqual(expected, actual);
}
