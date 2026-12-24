#!/usr/bin/env bash
# Starts Radicale and Nextcloud on a throwaway CI runner, behind nginx with a test CA.
# Usage: servers.sh DIR. The accounts and passwords are test values.
set -euo pipefail
dir=${1:?usage: servers.sh DIR}
mkdir -p "$dir"; cd "$dir"
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj "/CN=interop test CA" \
  -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign" -keyout ca.key -out ca.pem 2>/dev/null
openssl req -newkey rsa:2048 -nodes -subj "/CN=interop.test" -keyout tls.key -out tls.csr 2>/dev/null
printf 'subjectAltName=DNS:radicale.interop.test,DNS:nextcloud.interop.test\nextendedKeyUsage=serverAuth\n' >tls.ext
openssl x509 -req -in tls.csr -CA ca.pem -CAkey ca.key -CAcreateserial -days 2 -extfile tls.ext -out tls.pem 2>/dev/null
chmod 0644 tls.key

python3 -m venv radicale-env
radicale-env/bin/pip install -q radicale==3.9.2
echo 'qa:test-only-password' >users
cat >radicale.conf <<EOF
[server]
hosts = 127.0.0.1:5232
[auth]
type = htpasswd
htpasswd_filename = $dir/users
htpasswd_encryption = plain
[storage]
filesystem_folder = $dir/collections
EOF
nohup radicale-env/bin/python -m radicale --config "$dir/radicale.conf" >radicale.log 2>&1 &

docker run -d --name nextcloud -p 127.0.0.1:8080:80 -e SQLITE_DATABASE=nc -e NEXTCLOUD_ADMIN_USER=qa \
  -e NEXTCLOUD_ADMIN_PASSWORD=test-only-Password-1 -e NEXTCLOUD_TRUSTED_DOMAINS=nextcloud.interop.test \
  -e OVERWRITEPROTOCOL=https -e OVERWRITEHOST=nextcloud.interop.test nextcloud:32-apache >/dev/null

cat >nginx.conf <<'EOF'
events {}
http {
  access_log off;
  client_max_body_size 20m;
  ssl_certificate /etc/interop/tls.pem;
  ssl_certificate_key /etc/interop/tls.key;
  server { listen 127.0.0.2:443 ssl; server_name radicale.interop.test;
    location / { proxy_pass http://127.0.0.1:5232; proxy_set_header Host $host; } }
  server { listen 127.0.0.2:443 ssl; server_name nextcloud.interop.test;
    location / { proxy_pass http://127.0.0.1:8080; proxy_set_header Host $host; proxy_set_header X-Forwarded-Proto https; } }
}
EOF
sudo ss -ltnp "sport = :443" # the runner may already use this port on 127.0.0.1
docker run -d --name front --network host -v "$dir:/etc/interop:ro" -v "$dir/nginx.conf:/etc/nginx/nginx.conf:ro" nginx:1.28-alpine >/dev/null
for _ in $(seq 90); do
  if docker exec -u www-data nextcloud php occ status 2>/dev/null | grep -q 'installed: true' \
    && curl -so /dev/null http://127.0.0.1:5232/ \
    && curl -so /dev/null --cacert ca.pem --resolve radicale.interop.test:443:127.0.0.2 https://radicale.interop.test/ \
    && curl -so /dev/null --cacert ca.pem --resolve nextcloud.interop.test:443:127.0.0.2 https://nextcloud.interop.test/status.php; then echo "calendar servers ready"; exit 0; fi
  sleep 2
done
docker logs front 2>&1 | tail -20; docker logs nextcloud 2>&1 | tail -20; tail -20 radicale.log; exit 1
