#!/usr/bin/env bash
# Prepare a disposable CI runner for run.py. Run as root, once, on a throwaway host only:
# it trusts a fresh test CA system-wide, maps two reserved .test names to loopback and
# lets an unprivileged process bind port 443. The CA key never leaves $1 on this runner.
set -euo pipefail

dir=${1:?usage: setup-host.sh CERT_DIR OWNER}
owner=${2:?usage: setup-host.sh CERT_DIR OWNER}
install -d -m 0700 -o "$owner" "$dir"
cd "$dir"

openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj "/CN=hosted-caldav-load test CA" \
  -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign" \
  -keyout ca.key -out ca.pem 2>/dev/null
for name in caldav access; do
  host="$name.loadtest.test"
  openssl req -newkey rsa:2048 -nodes -subj "/CN=$host" -keyout "$name.key" -out "$name.csr" 2>/dev/null
  printf 'subjectAltName=DNS:%s\nextendedKeyUsage=serverAuth\n' "$host" > "$name.ext"
  openssl x509 -req -in "$name.csr" -CA ca.pem -CAkey ca.key -CAcreateserial -days 2 \
    -extfile "$name.ext" -out "$name.pem" 2>/dev/null
done
rm -f ca.key ./*.csr ./*.ext ca.srl
chown "$owner" ./*.pem ./*.key
chmod 0600 ./*.key

# The access lookup runs `python -I -S` with an empty environment, so only the
# system store can make it trust the synthetic service.
cp ca.pem /usr/local/share/ca-certificates/hosted-caldav-load.crt
update-ca-certificates > /dev/null

# The provider name resolves to loopback only inside run.py (the worker rejects
# non-public addresses); the access lookup uses the normal resolver.
printf '127.0.0.1 caldav.loadtest.test\n127.0.0.2 access.loadtest.test\n' >> /etc/hosts
sysctl -q -w net.ipv4.ip_unprivileged_port_start=443
