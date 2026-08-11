[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
![Express.js](https://img.shields.io/badge/express.js-%23404d59.svg?style=for-the-badge&logo=express&logoColor=%2361DAFB)
![Nginx](https://img.shields.io/badge/nginx-%23009639.svg?style=for-the-badge&logo=nginx&logoColor=white)

# HLS Content Server

An intranet web server for streaming talks to people on a local network.
Viewers get a stream index and a page per track; the server pulls HLS from an
upstream media server, proxies it, and enforces a hard cap on how many people
can be watching at once so the venue uplink stays usable.

Built for the DEFCON TV, but nothing in it is conference-specific: it is a
capacity-gated HLS reverse proxy with a small site attached, and everything
viewers see comes out of one config file.

![Website View](docs/website_view_unconfigured.png)

## Features

- Simple but sleek looking website in minutes for your organization's branding.
- Works without internet after initial install of dependencies. All work is done within your network
- Picture-In-Picture Capable Video Player

### Performance Notes from First Year of Running

Due to the HLS packeting, the traffic you will see using this will be very bursty. Be aware of this when planning your uplink connectivity. 

Streamers may experience a momentary buffering about a minute into starting to stream. We accepted this issue as a quirk of the platform, as there can be a delay for when the next HLS chunk is available on the hosting server. 

This sets the playback behind by a second or two for the user, and will be unlikely to buffer again. We ensure there will be data available for streamers that fall behind streaming through pausing or otherwise by caching a few minutes of the streams within nginx.

Ensure you use graphics meant for website use. We observed this site performs very responsively EXCEPT when we were using large graphics. This slowed things down on the client side rendering engines.

### Viewership Exhaustion

It is a trivial activity for someone to exhaust the viewership limit with the current implementation. It is possible to have mitigations, but that would come down to the specific network design this is implemented around a deployment of this service. It is a point of improvement for this which will be worked on.

## Quick start

```sh
npm install
cp config/hcs.example.yaml config/hcs.yaml
$EDITOR config/hcs.yaml           # set the stream URLs and the viewer cap
npm start                         # http://localhost:8080
```

For production, put nginx in front (`deploy/nginx.conf.example`) and run the app
under systemd (`deploy/hcs.service`).

## How it fits together

```
browser ──▶ nginx ──▶ Node app ──▶ upstream media server (HLS)
            (TLS,      (pages, capacity gate,
             segment    playlist rewriting)
             cache)
```

Viewers never contact the media server directly. Everything goes through
`/hls/<stream-id>/...` on this box, which means upstream addresses stay off the
wire, clients only need a route to this server, and the capacity gate can
actually gate playback.

The example nginx config serves the same site under two names on two addresses,
each with its own certificate, sharing one segment cache and one app behind
them. That is one deployment shape among several — see `deploy/README.md` →
"Two hostnames, two certificates" for why it is set up the way it is, and which
nginx behaviours it quietly depends on.

## Configuration

Everything lives in `config/hcs.yaml` — see `config/hcs.example.yaml` for the
annotated template. Nothing about the stream lineup or the site's wording is
hardcoded.

**The file is watched and reloaded live.** Add a track, retitle one, flip
`enabled`, or change the viewer cap and it takes effect within a second, no
restart and no dropped viewers. If an edit fails validation the server logs the
error with a line number and *keeps serving the previous config* — a typo at 2am
cannot take the site down. Only `server.port` needs a restart.

### Viewer counts

Both the index cards and each stream page show how many people are watching
that stream **right now**. Nothing is accumulated, stored, or written to disk —
the number is derived from the live capacity slots and disappears with them. On
the stream page it refreshes off the heartbeat that already runs, so it costs no
extra requests.

Note this counts **local-network viewers only** — anyone watching via the
off-network links isn't visible to this server.

### Aggregate viewership (logged, not displayed)

A running tally of distinct devices per stream goes to the log — nothing about
it appears on any page. To read it:

```sh
journalctl -u hcs | grep viewership      # every tally line, including the final one
cat data/viewership.json                 # current totals
```

Lines look like:

```
[viewership] distinct devices: total=1421 track-1=612 track-2=498 since=2026-01-01T15:02:11.884Z
```

`total` is distinct devices overall; a device that watched three tracks appears
once there and once under each track. A tally is logged every
`viewership.logIntervalMinutes` and again on shutdown (tagged
`viewership:final`), so the last line before a stop is the running total.

**A device is one browser holding one session cookie** (`__Host-hcs_sid` over
HTTPS, `hcs_sid` on a plaintext dev box)**.** Two browsers on a
laptop count twice; a cleared cookie counts again. It's a solid estimate, not a
headcount. Devices are counted when they **fetch a playlist**, not when they open
a page — someone who loads a stream page and wanders off isn't counted, because
they didn't stream anything.

**What is and isn't retained.** Device identifiers exist in memory only. Both
the log lines and `data/viewership.json` contain counts and nothing else — no
identifiers, no IPs, no per-device records, no timestamps of individual
viewing. Neither artifact can be used to work out what any particular person
watched, which is the property worth preserving if you extend this. There are
tests asserting no identifier reaches the log or the file.

The cost of not persisting identifiers: after a restart a returning device
can't be recognised, so it's counted again. Expect modest over-counting across
restarts. Set `viewership.persistPath: ""` to log without a counts file, or
`viewership.enabled: false` to turn it off.

### Off-network streams

The `external` block lists streams reachable over the internet rather than the
local network. They render as a section on the index, on every stream page, and
on the "at capacity" page — the last being the point of the feature: someone
turned away by the viewer cap gets an immediate alternative instead of a dead
end. They're also the answer for anyone off-site or on hotel wifi.

Point them at wherever you also broadcast publicly. Empty the `links` list to
hide the section entirely.

### The viewer cap

`capacity.maxConcurrentViewers` is the bandwidth control. Each watching browser
holds one slot:

- Opening a stream page takes a slot. If none are free, the viewer gets an
  "at capacity" page that retries on its own until one opens up.
- Slots are held by heartbeats, and also by the player's normal playlist polling,
  so a viewer whose tab is backgrounded doesn't lose their place.
- Closing the tab releases the slot immediately; a viewer who vanishes (closed
  laptop, wifi drop) has theirs reclaimed after `slotTimeoutSeconds`.
- Raising or lowering the cap live works. Lowering it below the current viewer
  count never kicks anyone out — it just stops new admissions until the count
  drains below the new limit.

Playlist requests are gated, so skipping the page and hitting the `.m3u8`
directly doesn't get around the cap. Segments are not individually gated: they
are unguessable without a playlist, and gating them would defeat the nginx
segment cache that makes this efficient. **This is a bandwidth control for
cooperating browsers, not an access-control boundary.** Anyone who needs real
access control should put authentication in front of the whole site.

## Operating it

```sh
curl -s localhost:8080/healthz | jq   # viewers, slots, per-stream live/offline
journalctl -u hcs -f                  # logs
```

`/healthz` reports active and maximum slots, per-stream health with the reason
for any offline state, and when the config was last loaded.

**It answers only on localhost** — both nginx and the app itself refuse it from
anywhere else, so run it on the box or tunnel in with
`ssh -L 8080:127.0.0.1:80 <host>`. The offline reason is a fixed code
(`upstream-404`, `timeout`, `not-a-playlist`, `bad-redirect`, `unreachable`)
rather than the raw error: those strings can name the media server, and keeping
upstream addresses off the wire is the whole point of proxying through this box.
The full text is still in the log.

Common situations:

| Symptom | What it means |
| --- | --- |
| A track shows `OFFLINE` | Health poller can't get a playlist. `/healthz` gives the reason (`upstream-404`, `timeout`, `not-a-playlist`). Usually the encoder hasn't started. For the full error text, check the log. |
| Everyone gets the capacity page | Cap reached. Raise `maxConcurrentViewers` if the uplink can take it — it applies live. |
| `502 Upstream unavailable` | The media server stopped answering. Check the URL in the config and that the box is reachable. |
| Config edit did nothing | Check the log for `reload REJECTED` — the previous config is still live. |

## Endpoints

| Path | Purpose |
| --- | --- |
| `/` | Stream index with live/offline badges |
| `/watch/<id>` | One page per stream |
| `/hls/<id>/_master.m3u8` | Stream entry point (gated) |
| `/hls/<id>/...` | Proxied playlists and segments |
| `/api/streams` | Stream listing as JSON |
| `/api/session/{claim,heartbeat,release}` | Slot management |
| `/healthz` | Ops snapshot (localhost only) |

## Theming

The site ships with a neutral dark theme and **no branding of its own** — every
name, link, and footer line comes from `config/hcs.yaml`, and the artwork under
`public/img` is placeholder work meant to be replaced.

**Palette.** Six colours are declared once at the top of `public/css/hcs.css`
(`--brand-navy` … `--brand-red`); every other colour token is derived from them,
so re-theming the whole site means editing that one block.

| Token | Hex | Where it lands |
| --- | --- | --- |
| `--brand-navy` | `#0d294a` | Page ground, cards, footer |
| `--brand-blue` | `#017FA4` | Buttons, nav borders, hover fills |
| `--brand-teal` | `#105F66` | Rules, card edges, player frame |
| `--brand-mint` | `#6CCDB8` | Links, headings, card edges |
| `--brand-amber` | `#f1b435` | Off-network section, capacity notice |
| `--brand-red` | `#E0004E` | LIVE/OFFLINE badges, header buttons, error pages |

**Type.** Lato for body, Atkinson Hyperlegible for headings and labels, both
vendored locally (`public/fonts` — see the README there for licences). Viewer
counts stay monospaced so a ticking number doesn't shove the text beside it.

**Artwork.** Everything under `public/img` is a hand-written SVG placeholder
carrying no marks and no wording, plus two PNGs cut from the same design because
iOS won't take an SVG for `apple-touch-icon` and older browsers won't take one
for `rel=icon`:

| File | Where it appears |
| --- | --- |
| `logo-square.svg` | Header and footer marks, media-session artwork |
| `logo-mark.svg` | Centred on the player's "stream unavailable" overlay |
| `banner.svg` | Backdrop behind that overlay |
| `poster.svg` | Video poster, before playback starts |
| `banner-alt.svg` | Full-viewport backdrop on the error pages |
| `favicon.svg`, `favicon-32.png`, `apple-touch-icon.png` | Tab and home-screen icons |

Swap in your own and nothing else needs to change, as long as the two marks stay
square and the two banners stay 16:9 and dark — the CSS lays a deliberately light
scrim over the banners, because the message panel above is what carries text
contrast.

**Accessibility.** The palette follows Paul Tol's *Bright* scheme for
colour-blind safety, and Atkinson Hyperlegible was designed for legibility, so
keep both properties: never let colour be the only thing carrying state. Every
coloured element on these pages is paired with a word (`LIVE`, `OFFLINE`) or a
shape. Body text sits at 4.5:1 or better on the navy ground; `--brand-blue` and
`--brand-red` clear 3:1 and so are used for borders, fills, and large text rather
than small copy.

## Notes for the next maintainer

- **No CDNs anywhere.** hls.js is served out of `node_modules`, the fonts are
  vendored in `public/fonts`, and the images are SVG in the repo. The venue
  network may have no route off-site at all or degraded internet service — the site has to work with the internet unplugged.
- **Assets are cache-busted by `?v=`, images inside the CSS are not.**
  `src/app.js` derives the token from the newest mtime under `public/`, so the
  stylesheet and scripts move when they change. Files named from *inside*
  `hcs.css` can't be versioned that way, so if you replace a banner with one
  that must reach viewers immediately, give it a new filename.
- **Playlists get rewritten, not passed through.** `src/hls-proxy.js` re-points
  every URI in a playlist at this server, including the ones in `#EXT-X-KEY`,
  `#EXT-X-MAP`, and `#EXT-X-MEDIA` tags. Anything referencing a path outside the
  stream's own directory is encoded into an `_abs/` form and signed; references
  to a *different host* are refused as an SSRF guard.
- **Playback is muted on load** so autoplay isn't blocked. The player hint on the
  page tells viewers to unmute.

## Tests

```sh
npm test
```

Covers the playlist rewriter (every URI-carrying tag, relative/absolute/
out-of-base resolution, traversal and SSRF guards), the capacity manager (cap
enforcement, idempotent re-claim, heartbeat renewal, expiry, live cap changes),
the session cookie (including the `__Host-` prefix behaviour), the viewership
log's privacy properties, and config validation including the
reject-and-keep-serving path.

## Licence

MIT — see [`LICENSE`](LICENSE).

Vendored and third-party assets keep their own terms:

| Asset | Licence |
| --- | --- |
| Lato (`public/fonts`) | SIL Open Font License 1.1 — text in `public/fonts/OFL.txt` |
| Atkinson Hyperlegible (`public/fonts`) | See `public/fonts/README.md` |
| hls.js | Apache-2.0 — an npm dependency, served from `node_modules`, not vendored here |
