import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/**
 * Distinct-device counting for post-event viewership reporting.
 *
 * Counts are written to the log and to a small JSON file. Nothing is shown to
 * viewers — this exists so an operator can answer "how many people watched
 * Track 2" after the fact.
 *
 * A "device" is one browser holding one session cookie. That's the closest
 * proxy available without fingerprinting: two browsers on one laptop count
 * twice, and a cleared cookie counts again. Treat the number as a good
 * estimate, not a headcount.
 *
 * Devices are recorded when they fetch a playlist, not when they open a page,
 * so the count reflects streams actually pulled rather than pages glanced at.
 *
 * Privacy: the session ids live in memory only and are never logged or written
 * to disk. Both the log lines and the JSON file contain counts alone, so
 * neither can be used to trace an individual. Keep it that way.
 */
export class ViewershipLog {
  #streams = new Map(); // streamId -> { seen: Set, baseline: number }
  #allDevices = new Set(); // distinct devices across every stream
  #allBaseline = 0;
  #timer = null;
  #filePath = null;

  constructor(getSettings, now = () => Date.now()) {
    this.getSettings = getSettings;
    this.now = now;
    this.since = new Date(now()).toISOString();
  }

  #entry(streamId) {
    let entry = this.#streams.get(streamId);
    if (!entry) {
      entry = { seen: new Set(), baseline: 0 };
      this.#streams.set(streamId, entry);
    }
    return entry;
  }

  /**
   * Note that a device pulled this stream. Idempotent per device per stream.
   * @returns {boolean} true the first time this device is seen on this stream
   */
  record(sessionId, streamId) {
    if (!sessionId || !streamId) return false;
    const entry = this.#entry(streamId);
    this.#allDevices.add(sessionId);
    if (entry.seen.has(sessionId)) return false;
    entry.seen.add(sessionId);
    return true;
  }

  /** Distinct devices per stream, plus the overall distinct total. */
  counts() {
    const byStream = {};
    for (const [streamId, entry] of this.#streams) {
      byStream[streamId] = entry.baseline + entry.seen.size;
    }
    return {
      since: this.since,
      totalDevices: this.#allBaseline + this.#allDevices.size,
      byStream,
    };
  }

  /** One greppable line. Counts only — never identifiers. */
  logSummary(label = 'viewership') {
    const { totalDevices, byStream } = this.counts();
    const parts = Object.entries(byStream)
      .sort((a, b) => b[1] - a[1])
      .map(([streamId, count]) => `${streamId}=${count}`);
    console.log(
      `[${label}] distinct devices: total=${totalDevices}` +
        (parts.length ? ` ${parts.join(' ')}` : ' (no streams watched yet)') +
        ` since=${this.since}`,
    );
  }

  /* ---- persistence: counts only -------------------------------------- */

  toJSON() {
    const { since, totalDevices, byStream } = this.counts();
    return {
      version: 1,
      since,
      updatedAt: new Date(this.now()).toISOString(),
      totalDevices,
      byStream,
    };
  }

  load(filePath) {
    let raw;
    try {
      raw = JSON.parse(readFileSync(filePath, 'utf8'));
    } catch (err) {
      if (err.code !== 'ENOENT') {
        console.warn(`[viewership] could not read ${filePath}: ${err.message}`);
      }
      return false;
    }
    for (const [streamId, count] of Object.entries(raw.byStream ?? {})) {
      this.#entry(streamId).baseline = count;
    }
    this.#allBaseline = raw.totalDevices ?? 0;
    if (raw.since) this.since = raw.since;
    console.log(
      `[viewership] resumed totals from ${filePath} ` +
        `(${this.#allBaseline} devices since ${this.since})`,
    );
    return true;
  }

  save(filePath) {
    try {
      mkdirSync(path.dirname(filePath), { recursive: true });
      // Rename over the target so a crash can't leave a truncated file.
      const tmp = `${filePath}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.toJSON(), null, 2));
      renameSync(tmp, filePath);
      return true;
    } catch (err) {
      console.warn(`[viewership] could not save ${filePath}: ${err.message}`);
      return false;
    }
  }

  start(filePath) {
    if (this.#timer) return;
    this.#filePath = filePath;
    const minutes = this.getSettings().logIntervalMinutes;
    this.#timer = setInterval(() => {
      this.logSummary();
      if (this.#filePath) this.save(this.#filePath);
    }, minutes * 60 * 1000);
    this.#timer.unref?.();
  }

  stop() {
    clearInterval(this.#timer);
    this.#timer = null;
    // Final tally, so the last line in the log is the event's running total.
    this.logSummary('viewership:final');
    if (this.#filePath) this.save(this.#filePath);
  }
}
