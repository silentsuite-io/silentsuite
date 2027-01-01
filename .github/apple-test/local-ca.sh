#!/bin/bash
set -euo pipefail
umask 077
mkdir "${1:?new directory}"
cd "$1"
cat > root.cnf <<'CONFIG'
[req]
distinguished_name=dn
x509_extensions=ca
[dn]
[ca]
basicConstraints=critical,CA:TRUE,pathlen:0
keyUsage=critical,keyCertSign,cRLSign
CONFIG
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -sha256 -config root.cnf \
  -keyout ca.key -out ca.pem -subj '/CN=Disposable loopback tests'
openssl req -newkey rsa:2048 -nodes -keyout leaf.key -out leaf.csr -subj '/CN=ss-fixture.test'
cat > leaf.ext <<'CONFIG'
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=DNS:*.ss-fixture.test,DNS:*.other-fixture.test
CONFIG
openssl x509 -req -in leaf.csr -CA ca.pem -CAkey ca.key -CAcreateserial \
  -days 2 -sha256 -extfile leaf.ext -out leaf.pem
rm ca.key leaf.csr
openssl verify -CAfile ca.pem leaf.pem
