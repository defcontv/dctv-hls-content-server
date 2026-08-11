import express from 'express';

/** /api/* — session slot management and machine-readable stream listings. */
export function apiRouter({ configStore, capacity, health }) {
  const router = express.Router();

  // Live status for one stream. Returned by claim and heartbeat so the watch
  // page can keep its viewer count and live badge current without a second
  // polling loop — every request costs venue bandwidth.
  const streamStatus = (streamId) => ({
    id: streamId,
    state: health.stateOf(streamId),
    viewers: capacity.viewersByStream()[streamId] ?? 0,
  });

  // Claim (or renew) this browser's viewing slot.
  router.post('/session/claim', (req, res) => {
    const streamId = req.body?.streamId;
    const stream = configStore.stream(streamId);
    if (!stream || !stream.enabled) {
      return res.status(404).json({ ok: false, error: 'unknown stream' });
    }

    const result = capacity.claim(req.sessionId, stream.id);
    if (!result.ok) {
      return res
        .status(503)
        .set('Retry-After', String(result.retryAfter))
        .json({
          ok: false,
          error: 'at-capacity',
          retryAfter: result.retryAfter,
          max: capacity.max,
        });
    }

    res.json({
      ok: true,
      active: result.active,
      max: capacity.max,
      heartbeatSeconds: configStore.current.capacity.heartbeatSeconds,
      stream: streamStatus(stream.id),
    });
  });

  // Keep the slot alive. A 409 means "your slot expired, claim again".
  router.post('/session/heartbeat', (req, res) => {
    if (!capacity.touch(req.sessionId)) {
      return res.status(409).json({ ok: false, error: 'no-slot' });
    }
    const streamId = capacity.streamOf(req.sessionId);
    res.json({
      ok: true,
      active: capacity.active,
      max: capacity.max,
      stream: streamId ? streamStatus(streamId) : null,
    });
  });

  // Called via navigator.sendBeacon on page hide, so a slot frees immediately
  // rather than waiting out the timeout.
  router.post('/session/release', (req, res) => {
    capacity.release(req.sessionId);
    res.status(204).end();
  });

  router.get('/streams', (_req, res) => {
    const viewers = capacity.viewersByStream();
    res.json({
      streams: configStore.visibleStreams.map((stream) => ({
        id: stream.id,
        title: stream.title,
        state: health.stateOf(stream.id),
        viewers: viewers[stream.id] ?? 0,
        url: `/watch/${stream.id}`,
      })),
      capacity: { active: capacity.active, max: capacity.max },
    });
  });

  return router;
}

const LOOPBACK_V4 = /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;

function isLoopbackAddress(address) {
  if (!address) return false;
  const addr = address.trim();
  if (addr === '::1') return true;
  // Node reports IPv4 peers as ::ffff:127.0.0.1 when the socket is IPv6.
  const v4 = addr.startsWith('::ffff:') ? addr.slice('::ffff:'.length) : addr;
  return LOOPBACK_V4.test(v4);
}

/**
 * True only for a request that originated on this box.
 *
 * Reads the socket address rather than `req.ip`: `trust proxy` is on, which
 * makes `req.ip` the client's own X-Forwarded-For value — gating on it would
 * be no gate at all. The socket address is the one thing a remote client
 * cannot forge.
 *
 * Behind nginx every request arrives from 127.0.0.1, so the forwarded chain is
 * checked too. nginx appends the real client to X-Forwarded-For, so requiring
 * every hop to be loopback means that if the nginx ACL is ever loosened this
 * still refuses anyone who isn't on the box. A client that fakes the header to
 * look local only succeeds if it is already connecting from loopback, where it
 * has nothing left to gain.
 */
export function isLocalRequest(req) {
  if (!isLoopbackAddress(req.socket?.remoteAddress)) return false;
  const forwarded = req.get('x-forwarded-for');
  if (!forwarded) return true;
  return forwarded.split(',').every((hop) => isLoopbackAddress(hop));
}

/**
 * /healthz — operational snapshot for whoever is babysitting the box.
 *
 * Localhost only. It reports how the box is doing, and the honest way to read
 * it during a con is over SSH or through nginx from the box itself. nginx
 * enforces the same restriction (deploy/nginx.conf.example); this check is
 * what holds when someone reaches the app's port directly.
 */
export function healthzRoute({ configStore, capacity, health }) {
  return (req, res) => {
    if (!isLocalRequest(req)) {
      return res.status(403).type('text/plain').send('/healthz is localhost only');
    }

    res.json({
      ok: true,
      uptimeSeconds: Math.round(process.uptime()),
      config: {
        loadedAt: configStore.loadedAt.toISOString(),
        path: configStore.filePath,
        streams: configStore.current.streams.length,
        enabledStreams: configStore.visibleStreams.length,
      },
      capacity: capacity.stats(),
      // publicSnapshot, not snapshot: raw error text can name the media server.
      streams: health.publicSnapshot(),
    });
  };
}
