#!/usr/bin/env bash
# Run the fixture's Caddy proxy on ports 8443 and 8444 (below /sync/) of the host network, in front of the
# synthetic sync server from bridge/scripts/sdk_continuity/server.sh on 127.0.0.1:8000.
#
# Usage: caddy.sh start CERT_DIR | caddy.sh check CERT_DIR | caddy.sh stop
#   start  copies the Caddyfile next to the certificates and starts the proxy
#   check  proves the proxy refuses a missing, removed and untrusted device and admits the allowed one
set -euo pipefail
# Caddy 2.11.9, multi-platform index digest; the only third-party input of this fixture.
image=docker.io/library/caddy@sha256:ba5419d52b77fc3e52d78418342ed27f009d9d36dbae790d12a5dfbbde1b4ab7
action="$1"
if [ "$action" = stop ]; then
  docker rm -f ss-mtls-caddy >/dev/null
  exit 0
fi
dir="$(cd "$2" && pwd)"
url=https://localhost:8443/api/v1/authentication/is_etebase/
if [ "$action" = start ]; then
  cp "$(dirname "$0")/Caddyfile" "$dir/Caddyfile"
  chmod 644 "$dir/Caddyfile"
  docker run --rm -v "$dir:/etc/caddy:ro" "$image" caddy validate --config /etc/caddy/Caddyfile
  docker run -d --name ss-mtls-caddy --network host -v "$dir:/etc/caddy:ro" "$image" \
    caddy run --config /etc/caddy/Caddyfile >/dev/null
  for _ in $(seq 1 30); do
    curl -s -o /dev/null --cacert "$dir/server-ca.pem" "$url" --cert "$dir/allowed-chain.pem" --key "$dir/allowed-key.pem" && exit 0
    sleep 1
  done
  docker logs ss-mtls-caddy >&2
  exit 1
fi
probe() {  # expected outcome, curl arguments
  local want="$1"; shift
  local code
  code="$(curl -sS -o /dev/null -w '%{http_code}' --cacert "$dir/server-ca.pem" "$@" "$url" 2>/dev/null || true)"
  if [ "$want" = admitted ] && [ "$code" != 200 ]; then echo "expected 200, got $code: $*" >&2; exit 1; fi
  if [ "$want" = refused ] && [ "$code" != 000 ]; then echo "expected a TLS refusal, got $code: $*" >&2; exit 1; fi
  echo "$want: ${*:-no certificate}"
}
probe refused
probe refused --cert "$dir/removed-chain.pem" --key "$dir/removed-key.pem"
probe refused --cert "$dir/untrusted-chain.pem" --key "$dir/untrusted-key.pem"
probe admitted --cert "$dir/allowed-chain.pem" --key "$dir/allowed-key.pem"
below="$(curl -sS -o /dev/null -w '%{http_code}' --cacert "$dir/server-ca.pem" --cert "$dir/allowed-chain.pem" \
  --key "$dir/allowed-key.pem" https://localhost:8444/sync/api/v1/authentication/is_etebase/)"
beside="$(curl -sS -o /dev/null -w '%{http_code}' --cacert "$dir/server-ca.pem" --cert "$dir/allowed-chain.pem" \
  --key "$dir/allowed-key.pem" https://localhost:8444/api/v1/authentication/is_etebase/)"
if [ "$below $beside" != "200 404" ]; then echo "expected 200 below the base path and 404 beside it, got $below $beside" >&2; exit 1; fi
echo "base path: 200 below, 404 beside"
