import path from 'node:path';
import { ConfigStore } from './config.js';
import { CapacityManager } from './capacity.js';
import { HealthMonitor } from './health.js';
import { ViewershipLog } from './viewership.js';
import { createApp } from './app.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const CONFIG_PATH =
  process.env.HCS_CONFIG ?? path.join(ROOT, 'config', 'hcs.yaml');

let configStore;
try {
  configStore = new ConfigStore(CONFIG_PATH);
} catch (err) {
  console.error(`[config] failed to load ${CONFIG_PATH}:\n${err.message}`);
  console.error('Copy config/hcs.example.yaml to config/hcs.yaml and edit it.');
  process.exit(1);
}

const capacity = new CapacityManager(() => configStore.current.capacity);
const health = new HealthMonitor(configStore);

// Distinct-device tally for post-event reporting. Logged, never displayed.
const viewershipSettings = configStore.current.viewership;
const viewership = viewershipSettings.enabled
  ? new ViewershipLog(() => configStore.current.viewership)
  : null;
const viewershipPath = viewershipSettings.persistPath
  ? path.resolve(ROOT, viewershipSettings.persistPath)
  : null;

let healthInterval = configStore.current.health.intervalSeconds;
configStore.on('reload', (next) => {
  if (next.health.intervalSeconds !== healthInterval) {
    healthInterval = next.health.intervalSeconds;
    health.restart();
  } else {
    // Pick up added/removed streams right away instead of waiting a full tick.
    health.checkAll().catch((err) => console.error('[health] check failed', err));
  }
});

configStore.watch();
capacity.start();
health.start();

if (viewership) {
  if (viewershipPath) viewership.load(viewershipPath);
  viewership.start(viewershipPath);
}

const app = createApp({ configStore, capacity, health, viewership });
const { port } = configStore.current.server;

// Bind to loopback by default so the app is reachable only through the nginx in
// front of it — never straight off the venue LAN, whatever the firewall is
// doing. Set HCS_HOST=0.0.0.0 to expose it directly (dev, or a no-proxy setup).
const host = process.env.HCS_HOST ?? '127.0.0.1';

const server = app.listen(port, host, () => {
  const { maxConcurrentViewers } = configStore.current.capacity;
  console.log(`[hcs] listening on http://${host}:${port}`);
  console.log(`[hcs] config: ${configStore.filePath} (watching for changes)`);
  console.log(
    `[hcs] ${configStore.visibleStreams.length} stream(s) visible, ` +
      `cap ${maxConcurrentViewers} concurrent viewers`,
  );
});

// The port is read once at startup; changing it in the config needs a restart.
configStore.on('reload', (next) => {
  if (next.server.port !== port) {
    console.warn(
      `[config] server.port changed to ${next.server.port}; restart to apply ` +
        `(still listening on ${port})`,
    );
  }
});

function shutdown(signal) {
  console.log(`[hcs] ${signal} received, shutting down`);
  health.stop();
  capacity.stop();
  viewership?.stop(); // final tally to the log and disk
  configStore.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
