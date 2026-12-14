#!/usr/bin/env bash
# Launch a local HTTPS reverse proxy in front of fs-server (127.0.0.1:18080)
# so Meta Quest 3 Browser can access FlightShadow over a trusted WebXR secure context.
# ClickHouse remains strictly bound to 127.0.0.1 and is never exposed to the LAN.
set -euo pipefail

UPSTREAM="${FS_UPSTREAM:-127.0.0.1:18080}"
LISTEN_PORT="${FS_HTTPS_PORT:-8443}"
CERT_FILE="${FS_TLS_CERT:-}"
KEY_FILE="${FS_TLS_KEY:-}"

if command -v caddy >/dev/null 2>&1; then
  if [[ -n "$CERT_FILE" && -n "$KEY_FILE" ]]; then
    echo "Starting Caddy HTTPS reverse proxy on :${LISTEN_PORT} -> ${UPSTREAM} (custom TLS cert)"
    exec caddy run --adapter caddyfile --config - <<EOF
:${LISTEN_PORT} {
    tls ${CERT_FILE} ${KEY_FILE}
    reverse_proxy ${UPSTREAM}
}
EOF
  else
    echo "Starting Caddy HTTPS reverse proxy on :${LISTEN_PORT} -> ${UPSTREAM} (internal local CA)"
    exec caddy reverse-proxy --from ":${LISTEN_PORT}" --to "${UPSTREAM}" --internal-certs
  fi
fi

cat <<'MSG'
Caddy is not installed. To serve FlightShadow over HTTPS for Meta Quest 3 WebXR:

Option A (recommended — Caddy with local CA or mkcert):
  1. Install Caddy or mkcert.
  2. Generate LAN cert:  mkcert <your-lan-ip> localhost
  3. Run:  FS_TLS_CERT=<ip>.pem FS_TLS_KEY=<ip>-key.pem ./scripts/run-https-proxy.sh

Option B (Tailscale / Cloudflare Tunnel / existing Nginx TLS reverse proxy):
  Proxy https://<host> -> http://127.0.0.1:18080
  Keep ClickHouse bound to 127.0.0.1:18123 / 127.0.0.1:19000 only.
MSG
exit 1
