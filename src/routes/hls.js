import express from 'express';
import {
  fetchUpstream,
  forwardRequestHeaders,
  forwardResponseHeaders,
  isEntrySuffix,
  isPlaylistPath,
  resolveUpstreamUrl,
  rewritePlaylist,
} from '../hls-proxy.js';

/**
 * /hls/:id/* — proxies playlists and segments from the upstream media server.
 *
 * Playlist requests are gated on holding a capacity slot and double as a
 * heartbeat: a player polling its media playlist keeps its slot alive even if
 * the page's heartbeat timer is throttled by a background tab.
 *
 * Segments are deliberately *not* gated per request. They're unguessable
 * without a playlist, and gating them would defeat the nginx segment cache
 * that makes N viewers cost roughly one upstream fetch. The cap is a bandwidth
 * control for cooperating browsers, not an access-control boundary.
 */
export function hlsRouter({ configStore, capacity, health, viewership }) {
  const router = express.Router();

  router.get('/:id/*', async (req, res) => {
    const stream = configStore.stream(req.params.id);
    if (!stream || !stream.enabled) {
      return res.status(404).type('text/plain').send('Unknown stream');
    }

    const suffix = req.params[0] ?? '';

    // Resolve before deciding anything else. Playlist-ness has to be judged on
    // the URL we're actually going to fetch, not on the request path: an
    // `_abs/` reference is base64, so its .m3u8 is invisible here, and reading
    // the raw suffix would let a playlist through with no capacity claim, no
    // rewriting, and segment cache headers.
    let target;
    try {
      target = resolveUpstreamUrl(suffix, {
        streamUrl: stream.url,
        streamBase: stream.upstreamBase,
      });
    } catch (err) {
      return res
        .status(err.status ?? 400)
        .type('text/plain')
        .send('Bad stream reference');
    }

    const playlist = isEntrySuffix(suffix) || isPlaylistPath(target.pathname);

    if (playlist) {
      if (!capacity.holds(req.sessionId, stream.id)) {
        const claimed = capacity.claim(req.sessionId, stream.id);
        if (!claimed.ok) {
          return res
            .status(503)
            .set('Retry-After', String(claimed.retryAfter))
            .type('text/plain')
            .send('Server is at viewer capacity. Please try again shortly.');
        }
      } else {
        capacity.touch(req.sessionId);
      }

      // Fetching a playlist means this device actually pulled the stream, as
      // opposed to merely opening the page. That's the honest signal for
      // "streamed a talk", so it's where the device tally is taken.
      viewership?.record(req.sessionId, stream.id);
    }

    // Carry through any query string the player appended.
    const incoming = new URLSearchParams(req.query);
    for (const [key, value] of incoming) {
      if (!target.searchParams.has(key)) target.searchParams.append(key, value);
    }

    let upstream;
    try {
      upstream = await fetchUpstream(target, {
        timeoutMs: configStore.current.health.timeoutMs * 2,
        headers: forwardRequestHeaders(req),
        allowedOrigin: target.origin,
      });
    } catch (err) {
      const reason = err.name === 'TimeoutError' ? 'upstream timed out' : err.message;
      health?.reportFailure(stream.id, reason);
      return res.status(502).type('text/plain').send('Upstream unavailable');
    }

    if (upstream.status === 304) {
      forwardResponseHeaders(upstream, res);
      return res.status(304).end();
    }

    if (!upstream.ok && upstream.status !== 206) {
      if (playlist) health?.reportFailure(stream.id, `upstream ${upstream.status}`);
      return res
        .status(upstream.status === 404 ? 404 : 502)
        .type('text/plain')
        .send('Upstream error');
    }

    if (playlist) {
      const body = await upstream.text();
      const rewritten = rewritePlaylist(body, {
        streamId: stream.id,
        streamBase: stream.upstreamBase,
        resolveBase: target.toString(),
        onExternal: (url) =>
          console.warn(
            `[hls] ${stream.id}: playlist references a different host (${url}); ` +
              'it will be refused as an SSRF guard',
          ),
      });
      return res
        .status(200)
        .set('Cache-Control', 'no-store')
        .type('application/vnd.apple.mpegurl')
        .send(rewritten);
    }

    // Segments stream straight through — never buffered in memory.
    //
    // Drop the session cookie first: nginx refuses to store ANY response
    // carrying Set-Cookie, and the session middleware issues a hcs_sid to
    // every request that arrives without one. So a single cookie-less fetch
    // (new viewer, expired cookie, cleared jar, a player that opened a segment
    // before the page) made that segment permanently uncacheable and sent
    // every later viewer back to the media server for it — the exact
    // multiplication the segment cache exists to prevent. Segments aren't
    // gated and carry no session, so there is nothing to lose: the playlist
    // request that handed out this URL already issued the cookie.
    res.removeHeader('Set-Cookie');

    forwardResponseHeaders(upstream, res);
    res.status(upstream.status);

    // This header, NOT the `proxy_cache_valid` in the nginx segment location,
    // is what sets the cache lifetime: nginx honours an upstream Cache-Control
    // over its own directive. Changing one without the other does nothing.
    // Keep them in step; they are both 180s.
    //
    // A segment is immutable once written, so the only thing bounding this is
    // how wrong it can be. Wowza can reset sequence numbers when an encoder
    // restarts, and the nginx cache key has the per-session token stripped out
    // of it, so for one TTL after a restart a key can name different content.
    // 180s trades a longer worst case for catching every viewer in the live
    // window: they spread across it by up to ~33s today, and the old 30s sat
    // right on that edge, so the stragglers missed.
    res.set('Cache-Control', 'public, max-age=180');

    if (!upstream.body) return res.end();

    try {
      for await (const chunk of upstream.body) {
        if (!res.write(chunk)) {
          await new Promise((resolve) => res.once('drain', resolve));
        }
      }
      res.end();
    } catch {
      // Client hung up mid-segment, or upstream cut out. Nothing to say.
      res.destroy();
    }
  });

  return router;
}
