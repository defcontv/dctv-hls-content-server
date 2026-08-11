# Deploying the HLS Content Server

A worked example deployment, written out end to end so the reasoning behind each
piece is visible rather than implied. **Every address, hostname, interface name
and path below is fictional** — substitute your own. What is worth keeping is
the *why*: which nginx behaviours this configuration depends on, and which
seemingly harmless edits silently break the segment cache or stop nginx
starting.

The example box is `10.0.0.10`, host `media-host`, running the app as user
`hcs`. Files in this directory:

| File | Purpose |
| --- | --- |
| `hcs.service` | systemd unit — runs the app as `hcs`, bound to loopback, sandboxed |
| `nginx.conf.example` | nginx server blocks: both vhosts, their addresses, certs and logs |
| `hcs-tls.conf.example` | TLS params shared by both vhosts (everything but the keypair) |
| `hcs-app.conf.example` | the shared site body — every `location`, included by both vhosts |
| `hcs-cache.conf.example` | http{}-level cache zone + the access-log format that reports cache hits |
| `firewall.sh` | ufw ruleset — opens web + media ingest, closes admin/direct-media ports |
| `generate-selfsigned.sh` | make a self-signed cert (IP-only network, or a placeholder) |
| `install-cert.sh` | swap in a new/renewed cert safely (validate → back up → test → reload) |

## Layout on the box

```
/opt/hls-content-server/               checkout, owned by hcs:hcs
  config/hcs.yaml                      production config (hot-reloaded)
  data/viewership.json                 aggregate counts only (the one writable path)
/etc/hcs/hcs.env                       HCS_SECRET, root:root 0600 (persists signatures)
/etc/systemd/system/hcs.service
/etc/nginx/sites-enabled/hcs          -> sites-available/hcs
/etc/nginx/snippets/hcs-tls.conf      TLS params shared by both vhosts
/etc/nginx/snippets/hcs-app.conf      shared site body (all locations)
/etc/nginx/conf.d/hcs-cache.conf      proxy_cache_path (http-level)
/etc/nginx/ssl/hcs.{crt,key}          stream.example.org  — catch-all vhost
/etc/nginx/ssl/hcs2.{crt,key}         stream2.example.org — second vhost
/var/cache/nginx/hcs{,_tmp}           segment cache, owned by www-data
/var/log/nginx/hcs.{access,error}.log
/var/log/nginx/hcs2.{access,error}.log
```

## Two hostnames, two certificates

The box has three addresses, and the site answers on all of them:

| Address | Interface | Name | vhost | Certificate |
| --- | --- | --- | --- | --- |
| 10.0.0.10 | eth0 | `media-host` | catch-all | `hcs.crt` |
| 10.20.0.10 | eth1 | `stream.example.org` | catch-all | `hcs.crt` |
| 10.20.0.11 | eth1 (alias) | `stream2.example.org` | its own | `hcs2.crt` |

Both `10.20.0.x` addresses are configured in `/etc/netplan/99-hcs-net.yaml`;
`.11` is a secondary address on the same interface, not a separate NIC.

**The second vhost is selected by address, not by SNI.** nginx keeps a separate
server-name hash and default server per listen address, and only searches within
the address a connection actually arrived on. So `listen 10.20.0.11:443` scopes
that vhost to the eth1 alias:

| Connection | Serves | Certificate |
| --- | --- | --- |
| `.11`, SNI `stream2.example.org` | hcs2 vhost | `hcs2.crt` |
| `.11`, no SNI / bogus SNI / **even SNI `stream.example.org`** | hcs2 vhost (it is that address's only server, so its implicit default) | `hcs2.crt` |
| `.10`, SNI `stream.example.org` | catch-all | `hcs.crt` |
| `.10`, SNI `stream2.example.org` | catch-all — **name mismatch** | `hcs.crt` |
| `10.0.0.10` | catch-all | `hcs.crt` |

Rows 2 and 4 are the counter-intuitive ones and both are inherent to pinning by
address: a name only reaches its vhost on the address that vhost is scoped to.
DNS sends each name to the right address, so this only bites someone forcing it
with `--resolve` or a hosts file.

**It does not create a second socket.** Because a wildcard `listen 443` already
exists on the same port, nginx `bind()`s only `0.0.0.0:443` and calls
`getsockname()` per connection to learn which address accepted it. `10.20.0.11`
is never bound, so the eth1 alias being absent at boot cannot stop nginx
starting — traffic simply doesn't arrive until netplan brings the address up.
Check the invariant any time:

```sh
ss -ltn | grep ':443'      # 0.0.0.0:443 and [::]:443, and nothing else
```

That property is conditional on the `listen` lines staying parameter-free.
Adding any of `bind`, `backlog=`, `rcvbuf=`, `sndbuf=`, `reuseport`,
`so_keepalive`, `deferred`, `accept_filter=`, `ipv6only=`, `setfib=` or
`fastopen=` forces a real `bind()` to `10.20.0.11` — converting "eth1 came up
late" into "nginx won't start and `stream.example.org` is down too". Don't.

**Both names share one segment cache.** None of the `proxy_cache_key`
directives in `hcs-app.conf.example` include `$host`. The app behind them is
host-agnostic — it never reads `req.hostname`, sets no CORS headers, builds no
canonical URLs, emits only site-relative links, and signs `_abs/` references
with a secret that has no host component — so the same URI is the same bytes on
either name. Keying by host would store every segment twice and double the
fetches the media server has to serve. Don't add `$host` back.

**Everything else the two vhosts have in common lives in two snippets** —
`hcs-tls.conf` (protocols, ciphers, session cache, http2) and `hcs-app.conf`
(every `location`) — so they cannot drift. Only `listen`, `server_name`,
`ssl_certificate`/`ssl_certificate_key`, the logs and the HSTS line are
per-vhost. Both blocks name the same `shared:hcs_tls` session zone, which is
one zone and is intended: nginx derives the TLS session-id context from each
server's names and certificate, so a session can never be resumed across the two.

**`/healthz` is effectively primary-vhost-only.** The nginx ACL matches `$remote_addr`,
and a connection from the box to `10.20.0.11` sources from `10.20.0.11`, not
loopback — so it 403s even locally. `curl -k https://localhost/healthz`, which
lands on the catch-all vhost, remains the one working path. That's expected, not
a bug.

### Sessions do not cross the two names

A viewer on `stream.example.org` and the same viewer on `stream2.example.org` are two
independent sessions, and there is no way around it: the cookie is issued as
`__Host-hcs_sid`, and the `__Host-` prefix forbids a `Domain` attribute
(`test/session.test.js` asserts this). Setting `Domain=.example.org` to share
them would mean dropping the prefix and re-opening the cookie-pinning hole it
exists to close.

So someone who switches names mid-stream is counted as a second device, holds a
second slot against `maxConcurrentViewers` until the first times out, and shows
up twice in the tally. At any realistic cap that is a reporting-accuracy
wrinkle, not a capacity problem — but it is worth knowing before the numbers
look odd.

## Install from scratch

```sh
sudo apt-get install -y nodejs npm nginx

# App
sudo install -d -o hcs -g hcs /opt/hls-content-server /opt/hls-content-server/data
# ... copy the checkout into /opt/hls-content-server ...
cd /opt/hls-content-server && npm ci --omit=dev
cp config/hcs.example.yaml config/hcs.yaml && $EDITOR config/hcs.yaml

# Persistent signing key (keeps sessions/playlists valid across restarts)
sudo install -d /etc/hcs
umask 077; printf 'HCS_SECRET=%s\n' "$(openssl rand -base64 48)" | sudo tee /etc/hcs/hcs.env
sudo chmod 600 /etc/hcs/hcs.env

# Service
sudo cp deploy/hcs.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now hcs

# Certificates — both must exist before nginx -t will pass. These refuse to
# overwrite an existing pair; that guard is what stops a stray re-run replacing
# the trusted primary cert with a self-signed one.
sudo deploy/generate-selfsigned.sh 10.0.0.10              # -> hcs.{crt,key}
sudo deploy/generate-selfsigned.sh stream2.example.org hcs2    # -> hcs2.{crt,key}

# nginx — the snippets go in before the site that includes them
sudo install -d -o www-data -g www-data -m 700 /var/cache/nginx/hcs /var/cache/nginx/hcs_tmp
sudo cp deploy/hcs-cache.conf.example /etc/nginx/conf.d/hcs-cache.conf
sudo cp deploy/hcs-tls.conf.example /etc/nginx/snippets/hcs-tls.conf
sudo cp deploy/hcs-app.conf.example /etc/nginx/snippets/hcs-app.conf
sudo cp deploy/nginx.conf.example /etc/nginx/sites-available/hcs
sudo ln -sfn /etc/nginx/sites-available/hcs /etc/nginx/sites-enabled/hcs
sudo rm -f /etc/nginx/sites-enabled/default
sudo sed -i 's/server_tokens .*/server_tokens off;/' /etc/nginx/nginx.conf
sudo nginx -t && sudo systemctl reload nginx

# Firewall — review first (see the header; encoders must reach RTMP/RTSP)
sudo deploy/firewall.sh
```

## Security posture

- **App on loopback only** (`HCS_HOST=127.0.0.1`): nothing reaches `:8080`
  except nginx, regardless of the firewall.
- **systemd sandbox**: `ProtectSystem=strict`, no capabilities, syscall filter,
  one writable path. `systemd-analyze security hcs` scores ~1.5 (OK).
- **nginx**: version hidden, security headers from the app pass through, request
  timeouts, `/healthz` restricted to localhost at both nginx and app layers.
- **Secrets**: `HCS_SECRET` in a root-only env file, never in the repo.
- **Session cookie**: HMAC-signed, `HttpOnly`, `Secure`, `SameSite=Lax`, and
  issued as `__Host-hcs_sid` over TLS. The prefix is the one that matters on a
  con LAN: a browser will not let a plain-HTTP response create or overwrite a
  `__Host-` cookie, so nobody answering on `:80` can pin a viewer onto a session
  id they chose. Plaintext requests (dev, a direct curl at `:8080`) fall back to
  an unprefixed `hcs_sid`, which the HTTPS site ignores and clears. The prefix
  also means sessions can't be shared between `stream.example.org` and
  `stream2.example.org` — see "Sessions do not cross the two names" above.
- **TLS**: on everywhere, `:80` redirects to `:443`. Both `stream.example.org` and
  `stream2.example.org` have publicly trusted certs; anything reached by bare IP
  never will — a public CA can't issue for a private address. HSTS is on for
  `hcs2` only; see "TLS certificates" below.

## Verify

```sh
systemctl status hcs nginx
curl -sk https://localhost/healthz | python3 -m json.tool  # ops snapshot (localhost only)
curl -I  http://10.0.0.10/                        # 301 → https from the LAN
curl -kI https://10.0.0.10/                       # 200 over TLS (-k: IP has no trusted cert)
curl -ko /dev/null -w '%{http_code}\n' https://10.0.0.10/healthz  # 403 from the LAN

# Both listening sockets exist: the wildcard AND the pinned .11
sudo ss -tln | grep -E ':(80|443)$'   # 0.0.0.0:80/443 and 10.20.0.11:80/443
```

### Verify the two vhosts

```sh
# stream.example.org — the catch-all vhost's cert
curl -sI --resolve stream.example.org:443:10.20.0.10 https://stream.example.org/ | head -1   # 200
echo | openssl s_client -connect 10.20.0.10:443 -servername stream.example.org 2>/dev/null \
  | openssl x509 -noout -subject -issuer -dates

# stream2.example.org — its own cert, on its own address
curl -skI --resolve stream2.example.org:443:10.20.0.11 https://stream2.example.org/ | head -1  # 200
curl -sI  --resolve stream2.example.org:80:10.20.0.11  http://stream2.example.org/  | head -1  # 301
echo | openssl s_client -connect 10.20.0.11:443 -servername stream2.example.org 2>/dev/null \
  | openssl x509 -noout -subject -ext subjectAltName    # CN=stream2.example.org, DNS SAN
curl -sko /dev/null -w '%{http_code}\n' https://10.20.0.11/healthz   # 403, by design

# Address scoping, both directions. Neither of these is a fault:
echo | openssl s_client -connect 10.20.0.10:443 -servername stream2.example.org 2>/dev/null \
  | openssl x509 -noout -subject      # CN=stream.example.org  (hcs2 name, wrong address)
echo | openssl s_client -connect 10.20.0.11:443 2>/dev/null \
  | openssl x509 -noout -subject      # CN=stream2.example.org (no SNI, .11's default)

# The invariant: still one wildcard socket, no per-IP bind
ss -ltn | grep ':443'
```

### Verify the segment cache

This is the check worth running before doors open, because when it fails it
fails silently: everything plays perfectly and the media server quietly takes
one fetch per viewer instead of one per segment.

```sh
# Live ratio. HIT should dominate whenever more than one person is watching.
# Note the glob — reading only hcs.access.log silently under-reports once
# hcs2 carries traffic.
sudo grep -h '\.ts ' /var/log/nginx/hcs*.access.log | grep -o 'cache=[A-Z-]*' | sort | uniq -c

# Cold segment, 20 simultaneous viewers -> expect 19 HIT / 1 MISS.
CL=$(curl -sk https://localhost/hls/track-1/_master.m3u8 | grep -m1 m3u8)
SEG=$(curl -sk "https://localhost$CL" | grep '\.ts$' | tail -1)
for i in $(seq 20); do
  curl -sk -o /dev/null -D - "https://localhost$SEG" &
done | grep -io 'x-cache-status: [a-z]*' | sort | uniq -c

# The two names share one cache entry: warm on one, HIT on the other.
curl -sk -o /dev/null -D - --resolve stream.example.org:443:10.20.0.10 \
  "https://stream.example.org$SEG"  | grep -i x-cache-status     # MISS (first touch)
curl -sk -o /dev/null -D - --resolve stream2.example.org:443:10.20.0.11 \
  "https://stream2.example.org$SEG" | grep -i x-cache-status     # HIT  ← the proof
```

**Anything that puts a `Set-Cookie` on a segment response silently disables the
whole cache.** nginx refuses to store *any* response carrying one, so a single
cookie-less request — a viewer whose 12h session cookie expired mid-event, a cleared
jar, a player that reached a segment before the page — leaves that segment
uncached and sends every other viewer to the media server for it. Two things
stop that, and both should stay: the app strips the cookie on the segment
branch of `src/routes/hls.js`, and the segment `location` in the nginx site
pairs `proxy_hide_header Set-Cookie` with `proxy_ignore_headers Set-Cookie`.
They have to be a pair — `hide` alone still refuses to cache, and `ignore`
alone would store one viewer's session id and serve it to the next.

The same rule is why `/static` and `/vendor` are mounted *ahead* of the session
middleware in `src/app.js`.

## TLS certificates

There are two, one per vhost, referenced by fixed path so a swap needs no config
edit:

| Path | Covers |
| --- | --- |
| `/etc/nginx/ssl/hcs.{crt,key}` | the catch-all vhost — its named host, plus every bare address |
| `/etc/nginx/ssl/hcs2.{crt,key}` | the second vhost's name only |

Get both from whatever CA or internal PKI you use. A public CA cannot issue for
a bare IP address, so anything reached by address stays on a self-signed cert by
necessity — which is fine on a closed network, and is what
`generate-selfsigned.sh` is for.

**HTTP :80 301-redirects to HTTPS** on both addresses (dedicated redirect server
blocks), so every visitor ends up on TLS. Since :80 redirects, ops checks on the
box use `curl -k https://localhost/...` (or hit the app directly on `:8080`).

**Turn HSTS on per vhost, and only once that vhost's cert is trusted.** Both
`Strict-Transport-Security` lines ship commented out. The catch-all is the one
to leave alone: it also answers on bare IPs, where no trusted cert can ever
exist, and HSTS applies to the whole origin.

> **HSTS plus a manually renewed cert is a hard deadline, not a warning.** At
> `max-age=63072000` a browser refuses to reach the host over anything but valid
> TLS for two years after its last visit, with no click-through — so a lapsed
> cert locks out every viewer who ever loaded the site, and a self-signed
> stopgap will not rescue them. Either automate renewal or keep `max-age` short
> (e.g. `86400`) until you have.

### If the name resolves to a private address

A host on an internal address can't be reached by an ACME server, so HTTP-01 and
TLS-ALPN-01 are both out and **DNS-01 is the only challenge type available**.
If the zone is hosted somewhere without an API your provider's certbot plugin
supports, that means publishing the TXT record by hand each time — worth knowing
before you commit to a long HSTS `max-age`.

Two gotchas if you go that route: issuing with `certbot --csr` writes no renewal
configuration, so `certbot renew` will silently do nothing for that cert and
renewal is the same manual command as issuance; and a hook that waits for the
TXT record should poll the zone's *authoritative* nameservers rather than a
recursive resolver, because querying a name that doesn't exist yet caches a
negative answer for the length of the zone's SOA minimum.

Note the two certs are independent. Renewing or replacing one has no effect on
the other, and `nginx -t` will catch a broken one before the reload can disturb
either.

### Replacing a certificate

Your CA/internal PKI will give you a **certificate** and a **private key** (and
often an **intermediate chain**). The nginx site points at fixed paths, so a swap
needs no config edit — just replace the files and reload. Use the helper, and
pass `-n` to pick which vhost's cert you mean:

```sh
# stream.example.org (default — -n hcs is implied):
sudo deploy/install-cert.sh  newcert.pem  newkey.pem
sudo deploy/install-cert.sh  leaf.pem  newkey.pem  intermediates.pem

# stream2.example.org — the second vhost's cert:
sudo deploy/install-cert.sh -n hcs2  fullchain.pem  privkey.pem
sudo deploy/install-cert.sh -n hcs2  leaf.pem  privkey.pem  intermediates.pem
```

It verifies the cert and key are one pair, backs up the current files
(`*.bak.<timestamp>`), runs `nginx -t`, reloads, and rolls back if the test
fails. Doing it by hand is equivalent to:

```sh
sudo cp -a /etc/nginx/ssl/hcs2.crt /etc/nginx/ssl/hcs2.crt.bak
sudo cp -a /etc/nginx/ssl/hcs2.key /etc/nginx/ssl/hcs2.key.bak
# leaf first, then any intermediates, in ONE file:
sudo install -m644 -o root -g root fullchain.pem /etc/nginx/ssl/hcs2.crt
sudo install -m600 -o root -g root privkey.pem   /etc/nginx/ssl/hcs2.key
sudo nginx -t && sudo systemctl reload nginx
```

Once the hcs2 cert is trusted you may uncomment that vhost's
`Strict-Transport-Security` line and reload (the HTTP→HTTPS redirect is already
on; there is nothing else to enable). A public CA can't issue for a bare IP, so
anything reached by address stays on a self-signed cert by necessity.

Sanity checks — substitute `hcs2` and `10.20.0.11` for the second vhost:

```sh
# cert and key are the same pair (the two hashes must match):
openssl x509 -noout -modulus -in /etc/nginx/ssl/hcs.crt | openssl sha256
openssl pkey -noout -modulus -in /etc/nginx/ssl/hcs.key | openssl sha256
# what's actually being served on each address + its dates:
echo | openssl s_client -connect 10.20.0.10:443 -servername stream.example.org  2>/dev/null \
  | openssl x509 -noout -subject -issuer -dates
echo | openssl s_client -connect 10.20.0.11:443 -servername stream2.example.org 2>/dev/null \
  | openssl x509 -noout -subject -issuer -dates
```
