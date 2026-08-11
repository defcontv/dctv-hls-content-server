import express from 'express';
import { entryUrl } from '../hls-proxy.js';

/** Human-facing pages: the stream index and one page per stream. */
export function pagesRouter({ configStore, capacity, health }) {
  const router = express.Router();

  const site = () => configStore.current.site;
  const external = () => configStore.current.external;

  router.get('/', (_req, res) => {
    const viewers = capacity.viewersByStream();
    res.render('index', {
      site: site(),
      external: external(),
      streams: configStore.visibleStreams.map((stream) => ({
        ...stream,
        state: health.stateOf(stream.id),
        viewers: viewers[stream.id] ?? 0,
      })),
      capacity: { active: capacity.active, max: capacity.max },
    });
  });

  router.get('/watch/:id', (req, res, next) => {
    const stream = configStore.stream(req.params.id);
    if (!stream || !stream.enabled) return next();

    // Turn people away before the page loads a player, so an at-capacity
    // viewer gets a clear explanation instead of a silently broken video.
    const claim = capacity.claim(req.sessionId, stream.id);
    if (!claim.ok) {
      return res
        .status(503)
        .set('Retry-After', String(claim.retryAfter))
        .render('capacity', {
          site: site(),
          external: external(),
          retryAfter: claim.retryAfter,
          max: capacity.max,
          stream,
        });
    }

    res.render('watch', {
      site: site(),
      external: external(),
      stream,
      entryUrl: entryUrl(stream.id),
      state: health.stateOf(stream.id),
      // The claim above is already counted, so this includes this viewer.
      viewers: capacity.viewersByStream()[stream.id] ?? 0,
      heartbeatSeconds: configStore.current.capacity.heartbeatSeconds,
      otherStreams: configStore.visibleStreams.filter((s) => s.id !== stream.id),
    });
  });

  return router;
}
