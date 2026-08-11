import { readFileSync, watch } from 'node:fs';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import YAML from 'yaml';
import { z } from 'zod';

/**
 * A URL restricted to http/https.
 *
 * z.string().url() accepts anything URL-parseable, including `javascript:` and
 * `data:` — and link URLs go straight into an href. The config is edited by
 * operators, but it's also hot-reloaded from a watched file, so a bad line
 * would go live with no restart and no second pair of eyes. Cheap to rule out.
 */
const webUrl = z
  .string()
  .url()
  .refine((value) => {
    const { protocol } = new URL(value);
    return protocol === 'http:' || protocol === 'https:';
  }, 'must be an http:// or https:// URL');

const linkSchema = z.object({
  label: z.string().min(1),
  url: webUrl,
});

const streamSchema = z.object({
  id: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]*$/, 'must be lowercase letters, digits and dashes'),
  title: z.string().min(1),
  url: webUrl,
  enabled: z.boolean().default(true),
});

const configSchema = z.object({
  server: z
    .object({
      port: z.number().int().min(1).max(65535).default(8080),
      trustProxy: z.boolean().default(true),
    })
    .default({}),
  site: z
    .object({
      title: z.string().min(1).default('Live Streams'),
      tagline: z.string().default(''),
      // Shown in the header next to the brand. Keep this list short — it sits
      // above every page and competes with the stream list for attention.
      headerLinks: z.array(linkSchema).default([]),
      links: z.array(linkSchema).default([]),
      // Footer prose and the rights line beside the footer logo. Both default
      // to empty and render nothing at all when they are — this server carries
      // no branding of its own, so anything here is the operator's to supply.
      footerNote: z.string().default(''),
      copyright: z.string().default(''),
    })
    .default({}),
  // Flavour lines for the error page, one drawn at random per render. The
  // sentence above them still says what actually went wrong, so these are free
  // to be jokes. Empty list — the default — renders no line at all, and since
  // this file is hot-reloaded the list can be edited mid-event.
  errorMessages: z.array(z.string().min(1)).default([]),
  // Off-network alternatives, reachable over the internet. Shown alongside the local
  // streams so anyone who can't or shouldn't use the local network has
  // somewhere to go. Leave `links` empty to hide the section entirely.
  external: z
    .object({
      title: z.string().default('Watching from outside the local network?'),
      note: z.string().default(''),
      links: z.array(linkSchema).default([]),
    })
    .default({}),
  capacity: z
    .object({
      maxConcurrentViewers: z.number().int().min(1).default(150),
      heartbeatSeconds: z.number().int().min(1).default(15),
      slotTimeoutSeconds: z.number().int().min(2).default(45),
      retryAfterSeconds: z.number().int().min(1).default(15),
    })
    .default({}),
  health: z
    .object({
      intervalSeconds: z.number().int().min(1).default(20),
      timeoutMs: z.number().int().min(100).default(4000),
    })
    .default({}),
  // Distinct-device counting for post-event reporting. Logged only — never
  // shown to viewers, and never records who a device belongs to.
  viewership: z
    .object({
      enabled: z.boolean().default(true),
      logIntervalMinutes: z.number().int().min(1).default(15),
      // Running totals so a restart mid-event doesn't reset the count.
      // Set to "" to keep totals in memory and log them only.
      persistPath: z.string().default('data/viewership.json'),
    })
    .default({}),
  streams: z
    .array(streamSchema)
    .default([])
    .superRefine((streams, ctx) => {
      const seen = new Set();
      for (const [i, stream] of streams.entries()) {
        if (seen.has(stream.id)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [i, 'id'],
            message: `duplicate stream id "${stream.id}"`,
          });
        }
        seen.add(stream.id);
      }
    }),
});

/**
 * Parse and validate raw YAML text into a config object. Throws on bad input.
 * Exported separately from the file loading so it can be unit tested.
 */
export function parseConfig(text) {
  const raw = YAML.parse(text) ?? {};
  const config = configSchema.parse(raw);

  if (config.capacity.slotTimeoutSeconds <= config.capacity.heartbeatSeconds) {
    throw new Error(
      'capacity.slotTimeoutSeconds must be greater than capacity.heartbeatSeconds, ' +
        'otherwise slots are reclaimed out from under active viewers',
    );
  }

  // Precompute the upstream base directory each stream's relative URIs resolve
  // against, so the HLS proxy doesn't redo it per request.
  for (const stream of config.streams) {
    const upstream = new URL(stream.url);
    stream.upstreamBase = new URL('.', upstream).toString();
  }

  return config;
}

function formatError(err) {
  if (err instanceof z.ZodError) {
    return err.issues
      .map((issue) => `  ${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('\n');
  }
  return `  ${err.message}`;
}

/**
 * Loads the config file and watches it for changes.
 *
 * A reload that fails validation is logged and discarded — `current` keeps
 * returning the last good config. During a live event a typo in the config
 * must never be able to take the site down.
 *
 * Emits 'reload' with the new config when a change is successfully applied.
 */
export class ConfigStore extends EventEmitter {
  #config;
  #watcher = null;
  #reloadTimer = null;

  constructor(filePath) {
    super();
    this.filePath = path.resolve(filePath);
    this.#config = parseConfig(readFileSync(this.filePath, 'utf8'));
    this.loadedAt = new Date();
  }

  get current() {
    return this.#config;
  }

  /** Look up an enabled-or-not stream by id. Returns undefined if unknown. */
  stream(id) {
    return this.#config.streams.find((s) => s.id === id);
  }

  /** Streams that should be shown to viewers. */
  get visibleStreams() {
    return this.#config.streams.filter((s) => s.enabled);
  }

  watch() {
    if (this.#watcher) return;
    try {
      // Watch the directory rather than the file: editors that write via
      // rename (vim, most GUI editors) break a direct file watch after the
      // first save.
      const dir = path.dirname(this.filePath);
      const base = path.basename(this.filePath);
      this.#watcher = watch(dir, (_event, filename) => {
        if (filename && filename !== base) return;
        // Editors often fire several events per save; collapse them.
        clearTimeout(this.#reloadTimer);
        this.#reloadTimer = setTimeout(() => this.reload(), 150);
      });
      this.#watcher.unref?.();
    } catch (err) {
      console.warn(`[config] could not watch ${this.filePath}: ${err.message}`);
    }
  }

  reload() {
    let next;
    try {
      next = parseConfig(readFileSync(this.filePath, 'utf8'));
    } catch (err) {
      console.error(
        `[config] reload REJECTED, keeping previous config:\n${formatError(err)}`,
      );
      // Deliberately not the 'error' event: EventEmitter re-throws that when
      // nothing is listening, which would crash the server over exactly the
      // config typo this method exists to survive.
      this.emit('reload-error', err);
      return false;
    }
    this.#config = next;
    this.loadedAt = new Date();
    console.log(
      `[config] reloaded: ${next.streams.length} stream(s), ` +
        `max ${next.capacity.maxConcurrentViewers} concurrent viewers`,
    );
    this.emit('reload', next);
    return true;
  }

  close() {
    clearTimeout(this.#reloadTimer);
    this.#watcher?.close();
    this.#watcher = null;
  }
}
