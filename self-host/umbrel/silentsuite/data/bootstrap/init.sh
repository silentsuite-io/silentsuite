#!/bin/sh
# One-shot, network-less preparation of SilentSuite's own bind-mounted directories.
# Runs as root in the server image only to give that image's user ownership of /data
# and /config, and to write the private server configuration. It touches nothing else.
set -eu

case "${DATABASE_PASSWORD:-}" in
  '' | *[!0-9a-f]*)
    echo "[init] database password is missing or not lowercase hex" >&2
    exit 1
    ;;
esac

uid="$(id -u etebase)"
gid="$(id -g etebase)"

# Older pinned images already use the original account and lack this helper.
if [ -x /usr/local/libexec/upgrade-volume-owner ]; then
  /usr/local/libexec/upgrade-volume-owner
fi
# Keep the server user from replacing entries while root prepares the mounts.
chown 0:0 /data /config
chmod 700 /data /config
for path in /data/media /data/static /data/secret.txt /config/etebase-server.ini; do
  if [ -L "$path" ]; then
    echo "[init] refusing a symbolic link at $path" >&2
    exit 1
  fi
done
mkdir -p /data/media /data/static
chown -h "$uid:$gid" /data/media /data/static
if [ -e /data/secret.txt ]; then
  [ -f /data/secret.txt ] && [ "$(stat -c %h /data/secret.txt)" = 1 ] || exit 1
  chown -h "$uid:$gid" /data/secret.txt
  chmod 600 /data/secret.txt
fi

umask 077
tmp=$(mktemp /config/.etebase-server.ini.XXXXXX)
trap 'rm -f "$tmp"' EXIT
cat > "$tmp" <<EOF
[global]
secret_file = /data/secret.txt
debug = false
static_root = /data/static
media_root = /data/media

[allowed_hosts]
allowed_host1 = *

[database]
engine = django.db.backends.postgresql
name = silentsuite
user = silentsuite
password = ${DATABASE_PASSWORD}
host = silentsuite_postgres_1
port = 5432
EOF
chown "$uid:$gid" "$tmp"
chmod 600 "$tmp"
mv -T "$tmp" /config/etebase-server.ini
trap - EXIT
chown "$uid:$gid" /config /data
echo "[init] server directories prepared"
