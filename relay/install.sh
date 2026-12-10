#!/usr/bin/env bash
# Nexus payout relay — one-time setup on a fresh Ubuntu 22.04 / 24.04 server with a static IP.
# Usage (as root):  bash install.sh <RELAY_KEY>
# After it finishes it prints the relay URL and the server IP to whitelist at Cashfree.
set -euo pipefail
RELAY_KEY="${1:-}"
if [ -z "$RELAY_KEY" ] || [ ${#RELAY_KEY} -lt 24 ]; then
  echo "Usage: bash install.sh <RELAY_KEY> [PUBLIC_IP]   (RELAY_KEY: random secret 24+ chars; PUBLIC_IP optional, else auto-detected)"; exit 1
fi
IP="${2:-$(curl -4 -s https://api.ipify.org)}"
HOST="$(echo "$IP" | tr . -).sslip.io"     # free hostname that resolves to this IP -> automatic HTTPS

apt-get update -y
apt-get install -y debian-keyring debian-archive-keyring apt-transport-https curl ufw
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
apt-get update -y && apt-get install -y caddy

install -m 644 "$(dirname "$0")/Caddyfile" /etc/caddy/Caddyfile
cat > /etc/caddy/relay.env <<ENV
RELAY_HOST=$HOST
RELAY_KEY=$RELAY_KEY
ENV
chmod 600 /etc/caddy/relay.env
mkdir -p /etc/systemd/system/caddy.service.d
cat > /etc/systemd/system/caddy.service.d/relay.conf <<CONF
[Service]
EnvironmentFile=/etc/caddy/relay.env
CONF
systemctl daemon-reload
ufw allow OpenSSH >/dev/null; ufw allow 80/tcp >/dev/null; ufw allow 443/tcp >/dev/null; ufw --force enable >/dev/null
systemctl enable caddy >/dev/null
systemctl restart caddy
sleep 5
echo
echo "================= Nexus payout relay ready ================="
echo "Server IP (whitelist this at Cashfree, Test and Production): $IP"
echo "Relay URL (CASHFREE_RELAY_URL secret in Supabase):           https://$HOST"
echo "Relay key (CASHFREE_RELAY_KEY secret in Supabase):           $RELAY_KEY"
echo "Health check:  curl -H 'X-Relay-Key: $RELAY_KEY' https://$HOST/health"
echo "============================================================="
