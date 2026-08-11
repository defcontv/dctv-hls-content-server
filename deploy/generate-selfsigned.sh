#!/bin/sh
# Generate a self-signed TLS cert for this box and drop it where the nginx
# site expects it. Use only when you have no publicly-trusted cert — on a
# closed, IP-only conference network, or as a placeholder while a real cert is
# still being issued. Viewers see a browser warning the first time; that's
# inherent to self-signed certs.
#
#   sudo deploy/generate-selfsigned.sh [IP-or-hostname] [name]
#
#   [IP-or-hostname]  what the cert is for; becomes the CN and the SAN.
#                     Default 10.0.0.10.
#   [name]            output basename under /etc/nginx/ssl. Default `hcs`,
#                     i.e. hcs.crt + hcs.key — the paths the catch-all vhost
#                     references. Pass `hcs2` for the second vhost.
#
# Examples:
#   sudo deploy/generate-selfsigned.sh                          # -> hcs.{crt,key}, IP SAN
#   sudo deploy/generate-selfsigned.sh stream2.example.org hcs2   # -> hcs2.{crt,key}, DNS SAN
#
# Replace with a real cert later using install-cert.sh (which takes the same
# -n <name>), no nginx edit required.
set -eu

HOST="${1:-10.0.0.10}"
NAME="${2:-hcs}"
DIR=/etc/nginx/ssl
CRT="$DIR/$NAME.crt"
KEY="$DIR/$NAME.key"

# The SAN has to match the kind of name we were given. `IP:` entries only
# accept a literal address — `IP:stream2.example.org` makes openssl bail outright —
# and a browser reaching the site by name needs a DNS entry, not an IP one.
case "$HOST" in
    *[!0-9.]*) SAN="DNS:$HOST" ;;                            # a hostname
    *)         SAN="IP:$HOST,DNS:$HOST,DNS:media-host" ;;  # a bare IPv4 address
esac

mkdir -p "$DIR"

# /etc/nginx/ssl/hcs.crt is a REAL, publicly trusted cert now. A bare re-run of
# this script (which defaults to NAME=hcs) used to overwrite it silently and
# without a backup — replacing a trusted cert with a self-signed one, live.
if [ -e "$CRT" ] || [ -e "$KEY" ]; then
    echo "ERROR: $CRT / $KEY already exist — refusing to overwrite." >&2
    echo "       These may be a trusted cert. To replace one deliberately use" >&2
    echo "         sudo deploy/install-cert.sh -n $NAME <cert> <key> [chain]" >&2
    echo "       or move the existing pair aside first." >&2
    exit 1
fi

openssl req -x509 -newkey rsa:2048 -nodes \
    -keyout "$KEY" -out "$CRT" \
    -days 825 -sha256 \
    -subj "/CN=$HOST" \
    -addext "subjectAltName=$SAN" \
    -addext "keyUsage=critical,digitalSignature,keyEncipherment" \
    -addext "extendedKeyUsage=serverAuth"

chmod 600 "$KEY"
chmod 644 "$CRT"
echo "Wrote $CRT and $KEY (CN=$HOST, SAN: $SAN)."
echo "Make sure the matching server block points at these paths, then reload nginx."
