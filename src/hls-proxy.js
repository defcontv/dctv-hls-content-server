/**
 * HLS reverse-proxy helpers.
 *
 * Viewers never talk to the upstream media server directly: every playlist and
 * segment is fetched through us at /hls/<stream-id>/... That keeps upstream
 * addresses off the wire, lets the capacity gate actually gate playback, and
 * means clients only need to reach this box.
 *
 * For that to work the playlist bodies have to be rewritten, because they are
 * full of URI references that would otherwise point straight back at the
 * upstream host.
 */

import { sign, verify } from './secret.js';

export const MOUNT = '/hls';

/**
 * Reserved entry-point name. The upstream playlist may be called anything
 * (index.m3u8, playlist.m3u8, master.m3u8...), but players — Safari's native
 * HLS especially — want a URL that ends in .m3u8. This alias gives every
 * stream one stable, correctly-suffixed entry URL whatever upstream calls it.
 * The leading underscore keeps it from colliding with real upstream files.
 */
export const ENTRY_NAME = '_master.m3u8';

/** The URL a player should be pointed at for a given stream. */
export function entryUrl(streamId) {
  return `${MOUNT}/${streamId}/${ENTRY_NAME}`;
}

/** Tag attributes that carry a URI, e.g. #EXT-X-KEY:METHOD=AES-128,URI="k.key" */
const URI_ATTR = /URI="([^"]*)"/;

export function isPlaylistPath(pathname) {
  return /\.m3u8?(\?|$)/i.test(pathname);
}

/**
 * True for the paths that address a stream's entry playlist, whatever the
 * upstream file is called. Checked separately from isPlaylistPath because the
 * alias carries no upstream extension of its own.
 */
export function isEntrySuffix(suffix) {
  return suffix === '' || suffix === ENTRY_NAME;
}

function base64url(value) {
  return Buffer.from(value, 'utf8').toString('base64url');
}

function fromBase64url(value) {
  return Buffer.from(value, 'base64url').toString('utf8');
}

/**
 * Map one URI found in a playlist onto our proxy path.
 *
 * References that live under the stream's upstream base directory keep their
 * relative shape, which keeps URLs readable and lets nginx cache them sanely.
 * Anything outside it (a sibling directory, a different host) is encoded whole
 * rather than dropped, so unusual upstream layouts still play.
 *
 * Encoded references are signed. Without that, `_abs/` is an open fetcher for
 * *any* path on the upstream origin — the client picks the payload, and we hand
 * back whatever comes out under our own origin. Signing means we only ever
 * fetch a URL we ourselves put in a playlist. The signature is deterministic,
 * so identical references stay cacheable.
 */
export function toProxyUri(uri, { streamId, streamBase, resolveBase, onExternal }) {
  // Leave anything we can't resolve (empty lines, data: URIs) alone.
  if (!uri || uri.startsWith('data:')) return uri;

  let abs;
  try {
    abs = new URL(uri, resolveBase);
  } catch {
    return uri;
  }

  const absStr = abs.toString();
  if (absStr.startsWith(streamBase)) {
    const relative = absStr.slice(streamBase.length);
    return `${MOUNT}/${streamId}/${relative}`;
  }

  if (onExternal && new URL(streamBase).origin !== abs.origin) {
    onExternal(absStr);
  }
  const encoded = base64url(absStr);
  return `${MOUNT}/${streamId}/_abs/${encoded}.${sign(encoded)}`;
}

/**
 * Rewrite every URI reference in a playlist body to point at this server.
 *
 * Covers plain segment/variant lines plus every tag that carries a URI
 * attribute (#EXT-X-KEY, #EXT-X-MAP, #EXT-X-MEDIA, #EXT-X-I-FRAME-STREAM-INF,
 * #EXT-X-SESSION-KEY/DATA, and the low-latency PART/PRELOAD-HINT tags) by
 * matching the attribute rather than enumerating tag names.
 *
 * @param {string} body raw playlist text
 * @param {object} opts
 * @param {string} opts.streamId
 * @param {string} opts.streamBase upstream base directory, ends with '/'
 * @param {string} opts.resolveBase absolute URL of the playlist being rewritten
 */
export function rewritePlaylist(body, { streamId, streamBase, resolveBase, onExternal }) {
  const map = (uri) => toProxyUri(uri, { streamId, streamBase, resolveBase, onExternal });

  return body
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (trimmed === '') return line;

      if (trimmed.startsWith('#')) {
        // Only tags carrying a URI attribute need touching.
        const match = trimmed.match(URI_ATTR);
        if (!match) return line;
        return line.replace(URI_ATTR, () => `URI="${map(match[1])}"`);
      }

      // A bare line is a segment or variant playlist reference.
      return map(trimmed);
    })
    .join('\n');
}

/**
 * Turn a request path suffix back into the upstream URL to fetch.
 *
 * Both branches are constrained to the upstream origin. We generate these
 * paths ourselves, but they arrive from the client and must be treated as
 * untrusted — without this check a crafted path would turn the server into an
 * SSRF proxy onto whatever else is reachable from the local network.
 *
 * The origin check alone is not enough for `_abs/`: it still leaves every path
 * on the media server reachable through us, returned under our own origin. So
 * an encoded reference must also carry our signature, proving we emitted it
 * while rewriting a playlist.
 *
 * @returns {URL}
 * @throws {Error} with .status = 400 when the path escapes its stream
 */
export function resolveUpstreamUrl(suffix, { streamUrl, streamBase }) {
  const origin = new URL(streamUrl).origin;

  let target;
  if (suffix.startsWith('_abs/')) {
    const payload = suffix.slice('_abs/'.length);
    // base64url has no '.', so the first one starts the signature.
    const dot = payload.indexOf('.');
    const encoded = dot < 0 ? payload : payload.slice(0, dot);
    const signature = dot < 0 ? '' : payload.slice(dot + 1);

    if (!verify(encoded, signature)) {
      throw Object.assign(new Error('unsigned or tampered absolute reference'), {
        status: 400,
      });
    }

    try {
      target = new URL(fromBase64url(encoded));
    } catch {
      throw Object.assign(new Error('malformed absolute reference'), { status: 400 });
    }
    if (target.origin !== origin) {
      throw Object.assign(new Error('reference outside upstream origin'), {
        status: 400,
      });
    }
    return target;
  }

  if (isEntrySuffix(suffix)) {
    return new URL(streamUrl);
  }

  target = new URL(suffix, streamBase);
  if (target.origin !== origin || !target.toString().startsWith(streamBase)) {
    throw Object.assign(new Error('reference outside stream base path'), {
      status: 400,
    });
  }
  return target;
}

const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);

/**
 * Fetch from upstream with a timeout, forwarding the headers that matter for
 * media delivery (byte-range requests, conditional revalidation).
 *
 * Redirects are followed by hand so every hop can be re-checked against
 * `allowedOrigin`. Letting fetch follow them itself would make the origin check
 * in resolveUpstreamUrl cosmetic: one 302 from the media server (an open
 * redirect, or a compromised box) and we would fetch and relay anything else
 * reachable from here — which is exactly the SSRF that check exists to stop.
 */
export async function fetchUpstream(
  url,
  { timeoutMs = 8000, headers = {}, allowedOrigin = null, maxRedirects = 3 } = {},
) {
  let current = new URL(url);

  for (let hop = 0; ; hop++) {
    const res = await fetch(current, {
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });

    const location = res.headers.get('location');
    if (!REDIRECT_STATUS.has(res.status) || !location) return res;

    // We're not passing this hop on, so don't leave its body unread.
    await res.body?.cancel().catch(() => {});

    if (hop >= maxRedirects) {
      throw Object.assign(new Error('too many upstream redirects'), { status: 502 });
    }

    let next;
    try {
      next = new URL(location, current);
    } catch {
      throw Object.assign(new Error('upstream sent an unusable redirect'), {
        status: 502,
      });
    }
    if (allowedOrigin && next.origin !== allowedOrigin) {
      throw Object.assign(
        new Error(`upstream redirected off-origin (${next.origin})`),
        { status: 502 },
      );
    }
    current = next;
  }
}

/**
 * Content types we're willing to relay verbatim for non-playlist responses.
 *
 * Whatever upstream says a byte range is, it reaches the browser under *our*
 * origin — so a stray text/html or image/svg+xml on the media server would be
 * script running on this site. Anything unrecognised is served as an opaque
 * download instead, which players don't care about and browsers won't run.
 */
const MEDIA_CONTENT_TYPES = new Set([
  'application/mp4',
  'application/octet-stream',
  'application/vnd.apple.mpegurl',
  'application/x-mpegurl',
  'audio/aac',
  'audio/mp4',
  'audio/mpeg',
  'audio/x-mpegurl',
  'binary/octet-stream',
  'image/jpeg',
  'image/png',
  'text/vtt',
  'video/iso.segment',
  'video/mp2t',
  'video/mp4',
]);

export function safeMediaContentType(value) {
  const base = String(value ?? '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  return MEDIA_CONTENT_TYPES.has(base) ? value : 'application/octet-stream';
}

/** Headers worth passing from client -> upstream. */
export function forwardRequestHeaders(req) {
  const out = {};
  for (const name of ['range', 'if-none-match', 'if-modified-since']) {
    const value = req.get(name);
    if (value) out[name] = value;
  }
  return out;
}

/** Headers worth passing from upstream -> client. */
export function forwardResponseHeaders(upstreamRes, res) {
  for (const name of [
    'content-length',
    'content-range',
    'accept-ranges',
    'etag',
    'last-modified',
  ]) {
    const value = upstreamRes.headers.get(name);
    if (value) res.set(name, value);
  }

  const contentType = upstreamRes.headers.get('content-type');
  if (contentType) res.set('content-type', safeMediaContentType(contentType));
}
