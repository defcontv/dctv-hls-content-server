/**
 * Concurrent viewer slot manager.
 *
 * The deployment site has a limited uplink, so the number of people who can be
 * watching at once is capped hard. Each watching browser holds one slot; slots
 * are refreshed by heartbeats (and by playlist requests, which the player makes
 * naturally) and reclaimed when they go stale.
 *
 * This is a bandwidth control for cooperating browsers, not a security
 * boundary — see the note on segment requests in src/routes/hls.js.
 */
export class CapacityManager {
  #slots = new Map(); // sessionId -> { streamId, lastSeen }
  #timer = null;

  /**
   * @param {() => object} getSettings returns the live `capacity` config block,
   *   read on each call so hot config reloads take effect immediately.
   * @param {() => number} now injectable clock for tests.
   */
  constructor(getSettings, now = () => Date.now()) {
    this.getSettings = getSettings;
    this.now = now;
  }

  get max() {
    return this.getSettings().maxConcurrentViewers;
  }

  get #timeoutMs() {
    return this.getSettings().slotTimeoutSeconds * 1000;
  }

  get active() {
    return this.#slots.size;
  }

  get available() {
    return Math.max(0, this.max - this.#slots.size);
  }

  /**
   * Take or renew a slot. Re-claiming with a session that already holds one is
   * idempotent — switching streams moves the slot rather than consuming a
   * second one.
   *
   * @returns {{ok: true, active: number} | {ok: false, reason: string, retryAfter: number}}
   */
  claim(sessionId, streamId) {
    this.reap();

    const existing = this.#slots.get(sessionId);
    if (existing) {
      existing.streamId = streamId;
      existing.lastSeen = this.now();
      return { ok: true, active: this.#slots.size };
    }

    if (this.#slots.size >= this.max) {
      return {
        ok: false,
        reason: 'at-capacity',
        retryAfter: this.getSettings().retryAfterSeconds,
      };
    }

    this.#slots.set(sessionId, { streamId, lastSeen: this.now() });
    return { ok: true, active: this.#slots.size };
  }

  /**
   * Refresh an existing slot. Returns false if the session holds no live slot,
   * which the caller should treat as "needs to claim again".
   */
  touch(sessionId) {
    const slot = this.#slots.get(sessionId);
    if (!slot) return false;
    if (this.now() - slot.lastSeen > this.#timeoutMs) {
      this.#slots.delete(sessionId);
      return false;
    }
    slot.lastSeen = this.now();
    return true;
  }

  /** True if this session currently holds a live slot for this stream. */
  holds(sessionId, streamId) {
    const slot = this.#slots.get(sessionId);
    if (!slot) return false;
    if (this.now() - slot.lastSeen > this.#timeoutMs) {
      this.#slots.delete(sessionId);
      return false;
    }
    return slot.streamId === streamId;
  }

  /** Which stream a live slot is watching, or null if it holds none. */
  streamOf(sessionId) {
    const slot = this.#slots.get(sessionId);
    if (!slot) return null;
    if (this.now() - slot.lastSeen > this.#timeoutMs) {
      this.#slots.delete(sessionId);
      return null;
    }
    return slot.streamId;
  }

  release(sessionId) {
    return this.#slots.delete(sessionId);
  }

  /** Drop slots whose holder has stopped checking in. */
  reap() {
    const cutoff = this.now() - this.#timeoutMs;
    let dropped = 0;
    for (const [sessionId, slot] of this.#slots) {
      if (slot.lastSeen < cutoff) {
        this.#slots.delete(sessionId);
        dropped++;
      }
    }
    return dropped;
  }

  /** Per-stream viewer counts, for the index page and /healthz. */
  viewersByStream() {
    const counts = Object.create(null);
    const cutoff = this.now() - this.#timeoutMs;
    for (const slot of this.#slots.values()) {
      if (slot.lastSeen < cutoff) continue;
      counts[slot.streamId] = (counts[slot.streamId] ?? 0) + 1;
    }
    return counts;
  }

  stats() {
    this.reap();
    return {
      active: this.active,
      max: this.max,
      available: this.available,
      byStream: this.viewersByStream(),
    };
  }

  /** Start the background sweep for clients that vanished without releasing. */
  start() {
    if (this.#timer) return;
    const interval = Math.max(
      1000,
      Math.floor((this.getSettings().slotTimeoutSeconds * 1000) / 3),
    );
    this.#timer = setInterval(() => this.reap(), interval);
    this.#timer.unref?.();
  }

  stop() {
    clearInterval(this.#timer);
    this.#timer = null;
  }
}
