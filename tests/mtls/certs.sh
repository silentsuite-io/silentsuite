#!/usr/bin/env bash
# Synthetic certificates for the mutual TLS fixture. Nothing here is a real identity.
#
#   server-ca.pem              CA of the proxy's server certificate (clients trust it)
#   server.pem, server-key.pem localhost, 127.0.0.1 and the Android emulator's host 10.0.2.2
#   client-ca.pem              the device CA Caddy trusts, as in the self-hosting guide
#   allowed-devices.pem        the leaf allowlist: only the "allowed" device
#   <device>.pem, <device>-key.pem (PKCS#8), <device>-chain.pem, <device>.p12
#     allowed    issued by the device CA and in the allowlist
#     removed    issued by the device CA, but not in the allowlist (a lost device)
#     untrusted  issued by another CA
#
# Usage: certs.sh OUT_DIR   (PKCS#12 password: MTLS_P12_PASSWORD, default "fixture")
set -euo pipefail
out="$1"
password="${MTLS_P12_PASSWORD:-fixture}"
mkdir -p "$out"
cd "$out"
umask 077

ca() {  # name, subject
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 30 \
    -keyout "$1-key.pem" -out "$1.pem" -subj "/CN=$2" \
    -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign" \
    -addext "subjectKeyIdentifier=hash" 2>/dev/null
}

leaf() {  # name, issuer, subject, extensions
  printf '%b' "basicConstraints=critical,CA:FALSE\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid\n$4" > "$1.ext"
  openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes \
    -keyout "$1-key.pem" -out "$1.csr" -subj "/CN=$3" 2>/dev/null
  openssl x509 -req -in "$1.csr" -CA "$2.pem" -CAkey "$2-key.pem" -CAcreateserial \
    -days 30 -out "$1.pem" -extfile "$1.ext" 2>/dev/null
  cat "$1.pem" "$2.pem" > "$1-chain.pem"
  rm -f "$1.csr" "$1.ext"
}

ca server-ca "Fixture server CA"
leaf server server-ca localhost \
  "keyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:localhost,IP:127.0.0.1,IP:10.0.2.2\n"
ca client-ca "Fixture device CA"
ca other-ca "Fixture other CA"
for device in allowed removed untrusted; do
  issuer=client-ca
  [ "$device" = untrusted ] && issuer=other-ca
  leaf "$device" "$issuer" "fixture-$device" "keyUsage=critical,digitalSignature\nextendedKeyUsage=clientAuth\n"
  openssl pkcs12 -export -inkey "$device-key.pem" -in "$device.pem" -certfile "$issuer.pem" \
    -name "fixture-$device" -passout "pass:$password" -out "$device.p12"
done
cp allowed.pem allowed-devices.pem
# Caddy runs as another user in its container; the proxy files hold no client key.
chmod 644 server.pem server-key.pem client-ca.pem allowed-devices.pem server-ca.pem
echo "certificates in $out"
