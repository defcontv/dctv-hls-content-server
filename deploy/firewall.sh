#!/bin/sh
# Host firewall for this box (ufw). This box does double duty: it serves the
# site *and* runs the media servers (Wowza + mediamtx). The goal is to
# expose only what attendees and encoders need, and close the admin/direct-media
# ports that were listening on 0.0.0.0.
#
# READ BEFORE RUNNING — two things can bite on a live box:
#   1. RTMP/RTSP ingest. Encoders publish to 1935/1936 (RTMP) and pulls use 8554
#      (RTSP). Those are allowed below from anywhere. If your encoders sit on a
#      known subnet, tighten each `allow` to `allow from <cidr> to any port ...`.
#   2. Media-server admin. Wowza's console (8086-8088) and mediamtx's direct HLS
#      (8888) / metrics (8892) are deliberately NOT opened — attendees reach HLS
#      through nginx on :80. If you manage Wowza from a laptop on the LAN, add an
#      allow rule for your admin subnet before enabling, or you'll lock yourself
#      out of that console (SSH still works regardless).
#
# The app on :8080 is bound to loopback and needs no rule. ufw permits
# loopback by default, so the app <-> mediamtx path (127.0.0.1:8888) is unaffected.
#
#   sudo deploy/firewall.sh          # review, then it enables ufw
set -eu

# --- public web -------------------------------------------------------------
ufw allow 'Nginx Full' comment 'HTTP/HTTPS'

# --- management -------------------------------------------------------------
# Source-scoped rules need the extended form (`from <cidr> to any port ...`);
# the shorthand `allow ssh from ...` is rejected by ufw.
ufw allow from 10.0.0.0/24 to any port 22 proto tcp comment 'SSH'

# Default posture: everything else inbound is denied (Wowza admin 8086-8088,
# mediamtx direct HLS 8888, metrics 8892, and any ephemeral ports).
ufw default deny incoming
ufw default allow outgoing

ufw --force enable
ufw status verbose
