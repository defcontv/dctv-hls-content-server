/**
 * Stream health poller.
 *
 * Periodically fetches each enabled stream's playlist so the index page can
 * show LIVE vs OFFLINE. Without this, viewers burn a capacity slot opening a
 * track that isn't broadcasting yet.
 */

/**
 * Collapse a failure message onto a fixed, address-free vocabulary.
 *
 * The stored `error` strings are built from upstream-derived text and some of
 * them embed the media server's address — "upstream redirected off-origin
 * (http://media.lan:8443)" being the obvious one. /healthz is the only place
 * those strings leave the box over HTTP, and keeping upstream addresses off
 * the wire is the entire reason every byte is proxied through here.
 *
 * This is an allowlist on purpose: anything unrecognised becomes 'unreachable'
 * rather than being passed through and scrubbed, so a reason added later can't
 * quietly start leaking. The full text still goes to the log.
 */
export function publicReason(error) {
  if (!error) return null;
  const status = /^upstream (?:returned )?(\d{3})$/.exec(error);
  if (status) return `upstream-${status[1]}`;
  if (/timed out/i.test(error)) return 'timeout';
  if (/not an HLS playlist/i.test(error)) return 'not-a-playlist';
  if (/redirect/i.test(error)) return 'bad-redirect';
  return 'unreachable';
}

export class HealthMonitor {
  #status = new Map(); // streamId -> { state, checkedAt, error }
  #timer = null;

  /** @param {import('./config.js').ConfigStore} configStore */
  constructor(configStore, fetchImpl = fetch) {
    this.configStore = configStore;
    this.fetchImpl = fetchImpl;
  }

  /** 'live' | 'offline' | 'unknown' */
  stateOf(streamId) {
    return this.#status.get(streamId)?.state ?? 'unknown';
  }

  /** Full detail, including raw error text. In-process use only — see below. */
  snapshot() {
    const out = {};
    for (const [id, entry] of this.#status) {
      out[id] = { ...entry };
    }
    return out;
  }

  /**
   * Per-stream health safe to serve over HTTP. Same information an operator
   * needs — state, when it was checked, why it's offline — with the reason
   * reduced to a code that cannot name the upstream. Used by /healthz.
   */
  publicSnapshot() {
    const out = {};
    for (const [id, entry] of this.#status) {
      out[id] = {
        state: entry.state,
        checkedAt: entry.checkedAt,
        reason: publicReason(entry.error),
      };
    }
    return out;
  }

  async checkStream(stream) {
    const { timeoutMs } = this.configStore.current.health;
    try {
      const res = await this.fetchImpl(stream.url, {
        signal: AbortSignal.timeout(timeoutMs),
        headers: { 'cache-control': 'no-cache' },
      });
      if (!res.ok) {
        this.#set(stream.id, 'offline', `upstream returned ${res.status}`);
        return;
      }
      const body = await res.text();
      if (!body.includes('#EXTM3U')) {
        this.#set(stream.id, 'offline', 'response is not an HLS playlist');
        return;
      }
      this.#set(stream.id, 'live', null);
    } catch (err) {
      const reason = err.name === 'TimeoutError' ? 'timed out' : err.message;
      this.#set(stream.id, 'offline', reason);
    }
  }

  #set(streamId, state, error) {
    const previous = this.#status.get(streamId)?.state;
    this.#status.set(streamId, { state, checkedAt: new Date().toISOString(), error });
    if (previous && previous !== state) {
      console.log(
        `[health] ${streamId}: ${previous} -> ${state}${error ? ` (${error})` : ''}`,
      );
    }
  }

  /** Report a failure observed by the proxy, so a dead stream flips promptly. */
  reportFailure(streamId, error) {
    this.#set(streamId, 'offline', error);
  }

  async checkAll() {
    const streams = this.configStore.visibleStreams;
    // Drop status for streams that were removed from the config.
    const live = new Set(streams.map((s) => s.id));
    for (const id of this.#status.keys()) {
      if (!live.has(id)) this.#status.delete(id);
    }
    await Promise.all(streams.map((s) => this.checkStream(s)));
  }

  start() {
    if (this.#timer) return;
    const { intervalSeconds } = this.configStore.current.health;
    this.checkAll().catch((err) => console.error('[health] check failed', err));
    this.#timer = setInterval(() => {
      this.checkAll().catch((err) => console.error('[health] check failed', err));
    }, intervalSeconds * 1000);
    this.#timer.unref?.();
  }

  /** Restart the timer, e.g. after a config reload changed the interval. */
  restart() {
    this.stop();
    this.start();
  }

  stop() {
    clearInterval(this.#timer);
    this.#timer = null;
  }
}
