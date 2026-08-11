# Updating `hcs.yaml` in production

The live config is **`/opt/hls-content-server/config/hcs.yaml`**, owned by `hcs:hcs`. The
service reads it from `HCS_CONFIG` in `deploy/hcs.service`.

The server watches this file and reloads it within about a second of a save. A
good edit goes live with no restart and no dropped viewers. A **bad edit is
rejected** — the server logs the error and keeps serving the previous config, so
a typo at 2am cannot take the site down.

`config/hcs.example.yaml` in the checkout is the annotated template; every key
is documented there.

---

## The routine
 
Run these on the box. Watch the log in a second terminal while you edit — that
window is where you find out whether the edit took.

```sh
# Terminal 1 — leave this running
journalctl -u hcs -f

# Terminal 2
sudo cp /opt/hls-content-server/config/hcs.yaml /opt/hls-content-server/config/hcs.yaml.bak
sudo -u hcs $EDITOR /opt/hls-content-server/config/hcs.yaml
```

Save. Within a second the log says one of two things:

**Accepted:**

```
[config] reloaded: 7 stream(s), max 150 concurrent viewers
```

**Rejected — nothing changed, the old config is still serving:**

```
[config] reload REJECTED, keeping previous config:
  streams.2.url: must be an http:// or https:// URL
```

The path on the left (`streams.2.url`) points at the offending key —
`streams.2` is the third entry in the `streams` list, counting from zero. Fix it
and save again. Nothing else is needed; there is no "apply" step.

Then confirm what the server actually has:

```sh
curl -s localhost:8080/healthz | jq .config
```

```json
{
  "loadedAt": "2026-08-06T18:41:07.312Z",
  "path": "/opt/hls-content-server/config/hcs.yaml",
  "streams": 7,
  "enabledStreams": 6
}
```

`loadedAt` is the timestamp of the last **accepted** load. If it's older than
your save, your edit was rejected — go back and read the log.

### Rolling back

```sh
sudo -u hcs cp /opt/hls-content-server/config/hcs.yaml.bak /opt/hls-content-server/config/hcs.yaml
```

That's it — the copy is itself a save, so the reload picks it up. No restart.

---

## What applies live, and what needs a restart

**Live (edit and save, that's all):**

| Key | Effect |
| --- | --- |
| `streams` | Add, remove, retitle, reorder, re-point a URL, flip `enabled` |
| `capacity.*` | Viewer cap, heartbeat, slot timeout, retry-after |
| `health.*` | Poll interval and timeout for LIVE/OFFLINE detection |
| `site.*` | Title, tagline, header links, footer links |
| `external.*` | Off-network links section on the index, stream, and capacity pages |
| `errorMessages` | Flavour lines on the error page |

**Restart required** — the app reads these once at startup:

| Key | Why |
| --- | --- |
| `server.port` | The listening socket is bound at startup (the log warns if you change it) |
| `server.trustProxy` | Wired into Express when the app is built |
| `viewership.*` | The tally and its timer are set up at startup |

To apply those:

```sh
sudo systemctl restart hcs
```

A restart drops every viewer's slot and their player reconnects, so prefer a
quiet moment. Viewership totals survive it via `data/viewership.json`.

---

## Common edits

**Take a track off the site** without deleting its entry — set `enabled: false`.
It disappears from the index and its `/watch/<id>` page 404s.

```yaml
  - id: creator-stage
    title: "Creator Stage"
    url: "http://10.0.0.5:8080/hls/creator/index.m3u8"
    enabled: false
```

**Add a track.** `id` must be lowercase letters, digits, and dashes, and must be
unique — it becomes the URL `/watch/<id>`. Order in the file is display order on
the index.

```yaml
  - id: war-stories
    title: "War Stories"
    url: "http://10.0.0.5:8080/hls/warstories/index.m3u8"
    enabled: true
```

The health poller picks up added and removed streams immediately rather than
waiting for its next tick, so a new track shows its real LIVE/OFFLINE state
right away.

**Raise the viewer cap** when the uplink can take it. Applies to the next
arrival — nobody watching is disturbed.

```yaml
capacity:
  maxConcurrentViewers: 200
```

**Re-point a stream at a different encoder** — change `url`. In-flight viewers
follow it on their next playlist fetch, within a few seconds.

---

## Gotchas

- **Edit in place, as the `hcs` user.** `sudo -u hcs $EDITOR …` keeps the
  ownership right. If you edit as root, check afterwards that the file is still
  readable by `hcs` (`ls -l`), or the next restart fails to start the service.
- **Only the real file is watched.** Writing `hcs.yaml.new` and moving it into
  place works fine; writing to a different directory does nothing.
- **YAML indentation is two spaces, never tabs.** A tab is a parse error, which
  means a rejected reload — safe, but your change won't be live.
- **A rejected reload is silent to viewers.** The site keeps working on the old
  config. The only signal is the log and `loadedAt` in `/healthz`. Always check
  one of them; don't assume a save took.
- **URLs must be `http://` or `https://`.** Anything else is rejected by design —
  link URLs land in an `href`, and this file goes live without a second pair of
  eyes.
- **`slotTimeoutSeconds` must exceed `heartbeatSeconds`**, otherwise slots get
  reclaimed out from under people who are actively watching. The config
  validator rejects that combination.
- **`/healthz` is localhost only.** Run it on the box, or tunnel:
  `ssh -L 8080:127.0.0.1:80 media-host`.
