#!/bin/sh
# Replace the server's TLS certificate — self-signed -> trusted, or any later renewal.
#
#   sudo deploy/install-cert.sh [-n <name>] <cert> <key> [chain]
#
#   -n <name>  which certificate to replace, by its basename under
#              /etc/nginx/ssl. Default `hcs` (stream.example.org, the catch-all
#              vhost). Pass `-n hcs2` for the stream2.example.org vhost on
#              10.20.0.11. The site references both by fixed path, so either
#              swap needs no nginx edit.
#   <cert>     the server (leaf) certificate, PEM. If it already includes the
#              intermediate chain (a "fullchain"), you don't need the 4th arg.
#   <key>      the matching private key, PEM. Keep it secret; never commit it.
#   [chain]    optional intermediate bundle; if given it's appended after the
#              leaf (nginx wants leaf first, then intermediates, in one file).
#
# It verifies the cert and key are one pair, backs up the current files, tests
# the config, and reloads — rolling back automatically if the test fails.
#
# NOTE the reload applies to nginx as a whole, so a bad cert for either vhost is
# caught by `nginx -t` before it can affect the other.
set -eu

NAME=hcs
if [ "${1:-}" = "-n" ]; then
    NAME=${2:?usage: install-cert.sh [-n <name>] <cert> <key> [chain]}
    shift 2
fi

CRT_SRC=${1:?usage: install-cert.sh [-n <name>] <cert> <key> [chain]}
KEY_SRC=${2:?usage: install-cert.sh [-n <name>] <cert> <key> [chain]}
CHAIN_SRC=${3:-}

DIR=/etc/nginx/ssl
CRT=$DIR/$NAME.crt
KEY=$DIR/$NAME.key
TS=$(date +%Y%m%d-%H%M%S)

if [ ! -f "$CRT" ]; then
    echo "WARNING: $CRT does not exist — is '-n $NAME' the name you meant?" >&2
fi

# 1. cert and key must be the same keypair (works for RSA and EC)
if [ "$(openssl x509 -in "$CRT_SRC" -noout -pubkey)" != "$(openssl pkey -in "$KEY_SRC" -pubout)" ]; then
    echo "ERROR: certificate and key do not match — aborting." >&2
    exit 1
fi
echo "cert/key match: OK"

# 2. assemble leaf (+ optional intermediate chain)
tmp=$(mktemp)
cat "$CRT_SRC" > "$tmp"
[ -n "$CHAIN_SRC" ] && cat "$CHAIN_SRC" >> "$tmp"

# 3. back up the current pair
[ -f "$CRT" ] && cp -a "$CRT" "$CRT.bak.$TS"
[ -f "$KEY" ] && cp -a "$KEY" "$KEY.bak.$TS"

# 4. install with correct ownership/permissions
install -o root -g root -m 644 "$tmp" "$CRT"
install -o root -g root -m 600 "$KEY_SRC" "$KEY"
rm -f "$tmp"

# 5. test; reload on success, roll back on failure
if nginx -t; then
    systemctl reload nginx
    echo "Installed new $NAME certificate and reloaded nginx:"
    # The SAN is printed because a cert that passes `nginx -t` but doesn't cover
    # the vhost's name is the most likely way to end up with a green light and a
    # broken site.
    openssl x509 -in "$CRT" -noout -subject -issuer -dates -ext subjectAltName | sed 's/^/  /'
    echo
    echo "If this cert is TRUSTED (not self-signed), you may now enable HSTS for the"
    echo "vhost that uses it: uncomment its Strict-Transport-Security line in"
    echo "/etc/nginx/sites-available/hcs, then: sudo nginx -t && sudo systemctl reload nginx"
    echo "(The HTTP->HTTPS redirect is already unconditional — nothing to uncomment.)"
else
    echo "nginx test FAILED — rolling back to the previous certificate." >&2
    [ -f "$CRT.bak.$TS" ] && cp -a "$CRT.bak.$TS" "$CRT"
    [ -f "$KEY.bak.$TS" ] && cp -a "$KEY.bak.$TS" "$KEY"
    nginx -t && systemctl reload nginx
    exit 1
fi
