import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { readdirSync, statSync } from 'node:fs';
import express from 'express';
import { sessionMiddleware } from './session.js';
import { pagesRouter } from './routes/pages.js';
import { apiRouter, healthzRoute } from './routes/api.js';
import { hlsRouter } from './routes/hls.js';
import { MOUNT } from './hls-proxy.js';

const ROOT = path.resolve(import.meta.dirname, '..');

/**
 * A token for `?v=` on static URLs, taken from the newest mtime under public/.
 *
 * Both caches in front of these files hold them for an hour without asking
 * (`maxAge: '1h'` here, `expires 1h` in the nginx site), which is right for
 * assets that rarely change and wrong for the minutes after they do: the pages
 * are dynamic and update instantly, the CSS and JS they depend on do not, and
 * the two disagree until the hour is up. A viewer with a tab open through a
 * mid-event fix gets the old file and no way to know it.
 *
 * Changing the URL sidesteps the question — a new file is simply a different
 * resource, and the old one stays cached under its old name doing no harm. The
 * token only moves when a file does, so restarts alone don't throw the cache
 * away. Images referenced from inside hcs.css can't be versioned this way, but
 * the stylesheet naming them can, which is the case that actually bites.
 */
function assetVersion(dir) {
  let newest = 0;
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else newest = Math.max(newest, statSync(full).mtimeMs);
    }
  };
  walk(dir);
  return Math.floor(newest / 1000).toString(36);
}

/**
 * Applied to every response, including proxied media.
 *
 * The nonce is what lets the two inline <script> blocks run without opening the
 * door to `unsafe-inline`. Because it's fresh per request, content that merely
 * passes through this origin — a proxied segment, anything the media server
 * serves — can never carry a matching one, so its scripts stay inert.
 *
 * blob: is not optional: hls.js runs its demuxer in a worker built from a blob
 * URL and drives the <video> element through MediaSource.
 */
function securityHeaders(_req, res, next) {
  const nonce = randomBytes(16).toString('base64');
  res.locals.nonce = nonce;

  res.set(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      `script-src 'self' 'nonce-${nonce}'`,
      "style-src 'self'",
      "font-src 'self'",
      "img-src 'self' data:",
      "media-src 'self' blob:",
      "worker-src 'self' blob:",
      "connect-src 'self'",
      "object-src 'none'",
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
    ].join('; '),
  );
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('X-Frame-Options', 'DENY');
  res.set('Referrer-Policy', 'no-referrer');
  next();
}

export function createApp({ configStore, capacity, health, viewership }) {
  const app = express();

  app.set('trust proxy', configStore.current.server.trustProxy);
  app.set('view engine', 'ejs');
  app.set('views', path.join(ROOT, 'views'));
  app.disable('x-powered-by');

  // Read once at boot: a deploy restarts the service, which is exactly when the
  // token needs to move. Every template gets it through app.locals.
  app.locals.assetVersion = assetVersion(path.join(ROOT, 'public'));

  app.use(securityHeaders);
  app.use(express.json({ limit: '4kb' }));

  // Static assets are mounted ahead of the session so they never carry a
  // Set-Cookie: nginx will not cache a response that has one, and these are
  // the responses most worth caching. Nothing under here reads req.sessionId,
  // and a viewer still gets their cookie from the page that pulls them in.
  app.use(
    '/static',
    express.static(path.join(ROOT, 'public'), { maxAge: '1d', fallthrough: true }),
  );

  // hls.js is served from node_modules rather than a CDN: the conference
  // network may have no route to the internet at all.
  app.use(
    '/vendor/hls',
    express.static(path.join(ROOT, 'node_modules/hls.js/dist'), { maxAge: '1d' }),
  );

  app.use(sessionMiddleware);

  app.use(MOUNT, hlsRouter({ configStore, capacity, health, viewership }));
  app.use('/api', apiRouter({ configStore, capacity, health }));
  app.get('/healthz', healthzRoute({ configStore, capacity, health }));
  app.use('/', pagesRouter({ configStore, capacity, health }));

  /* Drawn per render rather than per boot, so the page isn't stuck on one line
     for as long as the process lives. Read off configStore each time so an edit
     to the list lands without a restart, like every other bit of this config. */
  const quip = () => {
    const messages = configStore.current.errorMessages;
    if (!messages.length) return '';
    return messages[Math.floor(Math.random() * messages.length)];
  };

  app.use((_req, res) => {
    // No message line: on a 404 the status code has already said it, and the
    // quip is the only thing left worth reading. Populate `errorMessages` in
    // the config or this page is the number and nothing else.
    res.status(404).render('error', {
      site: configStore.current.site,
      status: 404,
      quip: quip(),
    });
  });

  // eslint-disable-next-line no-unused-vars -- Express needs the 4-arg shape
  app.use((err, _req, res, _next) => {
    console.error('[error]', err);
    res.status(500).render('error', {
      site: configStore.current.site,
      status: 500,
      message: 'Something broke on our end.',
      quip: quip(),
    });
  });

  return app;
}
