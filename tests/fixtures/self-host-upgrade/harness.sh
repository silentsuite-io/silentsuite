#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd -P)"
FIXTURE="$ROOT/tests/fixtures/self-host-upgrade"
export FIXTURE_REAL_DOCKER="$(command -v docker)"
export FIXTURE_REAL_CURL="$(command -v curl)"
export FIXTURE_WORK="$(mktemp -d)"
export FIXTURE_COMMIT="$(git -C "$ROOT" rev-parse HEAD)"
export FIXTURE_TRANSITIONAL=v0.5.24-beta
export FIXTURE_TRANSFERRED=v0.5.24-beta.2
export FIXTURE_NEXT=v0.5.24-beta.3
export COMPOSE_PROJECT_NAME=silentsuite-upgrade-ci
WEB_PROJECT=silentsuite-upgrade-web
ADDED_PROJECT=silentsuite-upgrade-added
PRIOR=v0.5.23-beta
PROXY=silentsuite-upgrade-ci-proxy
INSTALL="$FIXTURE_WORK/install"
RECOVERED="$FIXTURE_WORK/recovered"

cleanup() {
  local status=$?
  if [ "$status" -ne 0 ]; then
    printf 'Failed upgrade fixture. Docker states (no environment values) follow.\n' >&2
    "$FIXTURE_REAL_DOCKER" ps -a --format '{{.Names}} {{.Status}}' >&2 || true
  fi
  local project
  for project in "$COMPOSE_PROJECT_NAME" silentsuite-recovery "$WEB_PROJECT" "$ADDED_PROJECT"; do
    while IFS= read -r container; do
      [ -z "$container" ] || "$FIXTURE_REAL_DOCKER" rm -f "$container" >/dev/null
    done < <("$FIXTURE_REAL_DOCKER" ps -aq --filter "label=com.docker.compose.project=$project")
    while IFS= read -r volume; do
      [ -z "$volume" ] || "$FIXTURE_REAL_DOCKER" volume rm "$volume" >/dev/null
    done < <("$FIXTURE_REAL_DOCKER" volume ls -q --filter "label=com.docker.compose.project=$project")
    "$FIXTURE_REAL_DOCKER" network rm "${project}_silentsuite" "${project}_web" >/dev/null 2>&1 || true
  done
  "$FIXTURE_REAL_DOCKER" network rm "$PROXY" >/dev/null 2>&1 || true
  rm -rf -- "$FIXTURE_WORK"
}
trap cleanup EXIT
trap 'printf "Upgrade fixture stopped at line %s.\n" "$LINENO" >&2' ERR

retry_rejected() {
  if "$@"; then echo "Expected command to fail: $*" >&2; exit 1; fi
}

rejected_with() {
  local message="$1"
  shift
  if "$@" 2> "$FIXTURE_WORK/rejection"; then echo "Expected command to fail: $*" >&2; exit 1; fi
  grep -qF "$message" "$FIXTURE_WORK/rejection" || { cat "$FIXTURE_WORK/rejection" >&2; exit 1; }
}

server_id() { "$FIXTURE_REAL_DOCKER" inspect --format '{{.Id}}' silentsuite-server; }
server_health() { "$FIXTURE_REAL_DOCKER" inspect --format '{{.State.Health.Status}}' silentsuite-server; }
server_state() { "$FIXTURE_REAL_DOCKER" inspect --format '{{.State.Running}}' silentsuite-server; }

probe() {
  "$FIXTURE_REAL_DOCKER" exec -i silentsuite-server python - "$@" < "$FIXTURE/probe.py"
}

migration_table() {
  "$FIXTURE_REAL_DOCKER" exec silentsuite-postgres sh -ec '
    exec psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atqc "select to_regclass('\''public.upgrade_fixture_migrated'\'')"
  '
}

assert_original_bindings() {
  # The server reads its welcome page through a bind mount, under its own user.
  "$FIXTURE_REAL_DOCKER" exec silentsuite-server cat /app/etebase_server/templates/success.html >/dev/null
  [ "$("$FIXTURE_REAL_DOCKER" inspect --format '{{.Id}}' silentsuite-postgres)" = "$PG_ID" ]
  [ "$("$FIXTURE_REAL_DOCKER" inspect --format '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}' silentsuite-server)" = "$SERVER_VOLUME" ]
  [ "$("$FIXTURE_REAL_DOCKER" inspect --format '{{range .Mounts}}{{if eq .Destination "/var/lib/postgresql/data"}}{{.Name}}{{end}}{{end}}' silentsuite-postgres)" = "$PG_VOLUME" ]
  [ "$("$FIXTURE_REAL_DOCKER" exec silentsuite-server sha256sum /data/secret.txt)" = "$ORIGINAL_KEY" ]
  [ "$("$FIXTURE_REAL_DOCKER" exec silentsuite-server stat -c '%u:%g:%a' /data/secret.txt)" = 101:102:600 ]
  [ "$("$FIXTURE_REAL_DOCKER" exec silentsuite-server awk '/^Uid:/ {print $3}' /proc/1/status)" = 101 ]
  cmp -s etebase-server.ini "$FIXTURE_WORK/original-ini"
  cmp -s docker-compose.override.yml "$FIXTURE_WORK/original-override"
  cmp -s <(grep -v '^SILENTSUITE_SERVER_IMAGE=' .env) <(grep -v '^SILENTSUITE_SERVER_IMAGE=' "$FIXTURE_WORK/original-env")
}

# Begin with the unchanged published archive and the installer it contains.
archive="silentsuite-self-host-$PRIOR.tar.gz"
installer_path=$PATH
if [ -n "${PRIOR_RELEASE:-}" ]; then
  cp "$PRIOR_RELEASE/$archive" "$PRIOR_RELEASE/prior-release.json" "$FIXTURE_WORK/"
  installer_path="$FIXTURE/prior-bin:$PATH"
else
  "$FIXTURE_REAL_CURL" -fsSL --retry 3 "https://github.com/silentsuite-io/silentsuite/releases/download/$PRIOR/$archive" -o "$FIXTURE_WORK/$archive"
  "$FIXTURE_REAL_CURL" -fsSL --retry 3 "https://api.github.com/repos/silentsuite-io/silentsuite/releases/tags/$PRIOR" -o "$FIXTURE_WORK/prior-release.json"
fi
printf '75e423c08b9626ce420a9ec1f41480351899adefea6e69a88543fe18f73769e5  %s\n' "$FIXTURE_WORK/$archive" | sha256sum --check
tar -xzf "$FIXTURE_WORK/$archive" -C "$FIXTURE_WORK"
PUBLISHED="$FIXTURE_WORK/silentsuite-self-host-$PRIOR"
"$FIXTURE_REAL_DOCKER" network create "$PROXY" >/dev/null
export SILENTSUITE_DIR="$INSTALL" SILENTSUITE_DOMAIN=localhost SILENTSUITE_PROXY_NETWORK="$PROXY"
setup_installer="shipped $PRIOR installer"
if ! PATH="$installer_path" bash "$PUBLISHED/install.sh" --version "$PRIOR" > "$FIXTURE_WORK/install-log" 2> "$FIXTURE_WORK/install-error"; then
  # The legacy verifier can stop on the full release response with pipefail.
  # Its successor can install the same archive with the original config
  # generator and a fixed parser. The installed files are the prior release.
  grep -q 'Broken pipe' "$FIXTURE_WORK/install-error" || { cat "$FIXTURE_WORK/install-error" >&2; exit 1; }
  printf 'The published installer hit SIGPIPE on the live release response (%s bytes).\n' "$(wc -c < "$FIXTURE_WORK/prior-release.json")"
  PATH="$installer_path" bash "$ROOT/self-host/install.sh" --version "$PRIOR" > "$FIXTURE_WORK/install-log"
  setup_installer="candidate installer after the shipped installer hit SIGPIPE"
fi
unset SILENTSUITE_DIR SILENTSUITE_DOMAIN SILENTSUITE_PROXY_NETWORK
cd "$INSTALL"
cmp -s "$PUBLISHED/install.sh" ./install.sh
[ "$(server_health)" = healthy ]
probe write "$(sed -n 's/^ETEBASE_BOOTSTRAP_ADMIN_TOKEN=//p' .env)"
./close-signups.sh >/dev/null
"$FIXTURE_REAL_DOCKER" compose up --wait server >/dev/null
SOURCE_ID="$(server_id)"
PG_ID="$("$FIXTURE_REAL_DOCKER" inspect --format '{{.Id}}' silentsuite-postgres)"
SERVER_VOLUME="${COMPOSE_PROJECT_NAME}_server_data"
PG_VOLUME="${COMPOSE_PROJECT_NAME}_pgdata"
ORIGINAL_KEY="$("$FIXTURE_REAL_DOCKER" exec silentsuite-server sha256sum /data/secret.txt)"
cp .env "$FIXTURE_WORK/original-env"
cp etebase-server.ini "$FIXTURE_WORK/original-ini"
cp docker-compose.override.yml "$FIXTURE_WORK/original-override"

# Build representative target images from the real production server image.
# The published .24 image cannot open the .23 private key on this real volume.
# Use a read-only mount and the image's default account for this control.
published_24=ghcr.io/silent-suite/silentsuite-server@sha256:155df5ae49b5c24c2887592796015f310595dc883a35b9f354edac07b8d0210f
"$FIXTURE_REAL_DOCKER" run --rm --network none --read-only --cap-drop ALL \
  --mount "type=volume,src=$SERVER_VOLUME,dst=/data,readonly,volume-nocopy" \
  --entrypoint python "$published_24" -Ic '
import os
assert (os.getuid(), os.getgid()) == (101, 102)
try:
    open("/data/secret.txt", "rb").close()
except PermissionError:
    pass
else:
    raise SystemExit("expected the published .24 image to be denied access to the .23 key")
'
# Build the actual candidate, so the first upgrade changes the file owner and
# the second starts with the same owner as a fresh .24 installation.
"$FIXTURE_REAL_DOCKER" build --build-arg "VCS_REF=$FIXTURE_COMMIT" \
  --tag silentsuite-upgrade-fixture:candidate -f "$ROOT/Dockerfile.server" "$ROOT"

# The unpublished fixture maps synthetic index values to these local images;
# revision, platform, migrations, runtime identity and volume writes are real.
: > "$FIXTURE_WORK/images"
mkdir "$FIXTURE_WORK/build"
# Depend on the newest real migration so the injected one stays the single leaf.
FIXTURE_MIGRATION_LEAF=$(cd "$ROOT/server/etebase_server/django/migrations" && ls 0*.py | sort | tail -n 1)
FIXTURE_MIGRATION_LEAF=${FIXTURE_MIGRATION_LEAF%.py}
cat > "$FIXTURE_WORK/build/0042_upgrade_fixture.py" <<PYTHON
from django.db import migrations


class Migration(migrations.Migration):
    dependencies = [("django_etebase", "$FIXTURE_MIGRATION_LEAF")]
    operations = [migrations.RunSQL("CREATE TABLE upgrade_fixture_migrated (verified integer)")]
PYTHON
for tag in "$FIXTURE_TRANSITIONAL" "$FIXTURE_TRANSFERRED" "$FIXTURE_NEXT"; do
  local_ref="silentsuite-upgrade-fixture:$tag"
  printf 'FROM %s\nLABEL org.opencontainers.image.revision=%s upgrade-fixture.release=%s\n' \
    silentsuite-upgrade-fixture:candidate "$FIXTURE_COMMIT" "$tag" > "$FIXTURE_WORK/build/Dockerfile"
  if [ "$tag" = "$FIXTURE_NEXT" ]; then
    printf 'COPY 0042_upgrade_fixture.py /app/etebase_server/django/migrations/\n' >> "$FIXTURE_WORK/build/Dockerfile"
  fi
  "$FIXTURE_REAL_DOCKER" build --tag "$local_ref" "$FIXTURE_WORK/build" >/dev/null
  digest="$("$FIXTURE_REAL_DOCKER" image inspect --format '{{.Id}}' "$local_ref")"
  # A stand-in for the web app: only its identity and lifecycle matter here.
  web_ref="silentsuite-upgrade-web-fixture:$tag"
  printf 'FROM %s\nLABEL org.opencontainers.image.revision=%s upgrade-fixture.release=%s\nCMD ["node", "-e", "%s"]\n' \
    "$(sed -nE 's/^FROM (node:22-alpine@sha256:[0-9a-f]{64}) AS runner$/\1/p' "$ROOT/Dockerfile.web")" "$FIXTURE_COMMIT" "$tag" \
    "require('http').createServer((q, s) => s.end('$tag')).listen(3000)" |
    "$FIXTURE_REAL_DOCKER" build --tag "$web_ref" - >/dev/null
  web_digest="$("$FIXTURE_REAL_DOCKER" image inspect --format '{{.Id}}' "$web_ref")"
  printf 'ghcr.io/silentsuite-io/silentsuite-web-selfhost@%s %s\n' "$web_digest" "$web_ref" >> "$FIXTURE_WORK/images"
  mkdir "$FIXTURE_WORK/$tag"
  python3 "$ROOT/scripts/build-self-host-bundle.py" --tag "$tag" --source-commit "$FIXTURE_COMMIT" \
    --index-digest "$digest" --amd64-digest "sha256:$(printf '%064d' 1)" --arm64-digest "sha256:$(printf '%064d' 2)" \
    --web-index-digest "$web_digest" \
    --self-host-dir "$ROOT/self-host" --output-dir "$FIXTURE_WORK/$tag"
  publisher=silentsuite-io
  if [ "$tag" = "$FIXTURE_TRANSITIONAL" ]; then
    publisher=silent-suite
    # Recreate the v0.5.24-like manifest under the same schema and closed
    # inventory. The bundle writer now uses silentsuite-io; releases up to
    # v0.5.24-beta name silent-suite.
    (
      cd "$FIXTURE_WORK/$tag"
      bundle="silentsuite-self-host-$tag.tar.gz"
      tar -xzf "$bundle"
      sed -i 's|ghcr.io/silentsuite-io/|ghcr.io/silent-suite/|' server-image.json
      cp server-image.json "silentsuite-self-host-$tag/server-image.json"
      tar -czf "$bundle" "silentsuite-self-host-$tag"
      sha256sum "$bundle" > "$bundle.sha256"
    )
  fi
  printf 'ghcr.io/%s/silentsuite-server@%s %s\n' "$publisher" "$digest" "$local_ref" >> "$FIXTURE_WORK/images"
done
export PATH="$FIXTURE/bin:$PATH"

STAGE="$FIXTURE_WORK/staged"
staging_installer="shipped $PRIOR installer"
if ! bash ./install.sh --version "$FIXTURE_TRANSITIONAL" --stage-only "$STAGE" 2> "$FIXTURE_WORK/stage-error"; then
  grep -q 'Broken pipe' "$FIXTURE_WORK/stage-error" || { cat "$FIXTURE_WORK/stage-error" >&2; exit 1; }
  printf 'The published stage-only entry point also hit SIGPIPE with full-size candidate metadata.\n'
  bash "$ROOT/self-host/install.sh" --version "$FIXTURE_TRANSITIONAL" --stage-only "$STAGE"
  staging_installer="candidate installer after the shipped installer hit SIGPIPE"
fi
upgrade=(bash "$STAGE/update.sh" upgrade --install-dir "$INSTALL")

# Refusals happen while the original container and data remain active.
FIXTURE_FAULT=digest retry_rejected "${upgrade[@]}"
cp docker-compose.override.yml "$FIXTURE_WORK/override"
printf '\n# operator override\n' >> docker-compose.override.yml
retry_rejected "${upgrade[@]}"
cp "$FIXTURE_WORK/override" docker-compose.override.yml
# The prior release passes no multi-factor settings; the target adds them.
# Only their disabled defaults may arrive, so a value set early is drift.
drift="The target changes the installed Compose services or resource bindings."
cp .env "$FIXTURE_WORK/env"
printf 'ETEBASE_WEBAUTHN_ORIGIN=https://cloud.example.org\n' >> .env
rejected_with "$drift" "${upgrade[@]}"
cp "$FIXTURE_WORK/env" .env
printf 'ETEBASE_CALENDAR_WAKE_ORIGIN=https://push.example.org\n' >> .env
rejected_with "$drift" "${upgrade[@]}"
cp "$FIXTURE_WORK/env" .env
printf 'ETEBASE_MFA_ENROLLMENT_ENABLED=true\n' >> .env
rejected_with "$drift" "${upgrade[@]}"
cp "$FIXTURE_WORK/env" .env
printf 'ETEBASE_MFA_ENCRYPTION_KEY=%s\n' "$(head -c 32 /dev/zero | base64 | tr '+/' '-_' | tr -d '=')" >> .env
rejected_with "$drift" "${upgrade[@]}"
cp "$FIXTURE_WORK/env" .env
[ "$(server_id)" = "$SOURCE_ID" ] && [ "$(server_health)" = healthy ]

FIXTURE_FAULT=backup retry_rejected "${upgrade[@]}"
[ "$(server_id)" = "$SOURCE_ID" ] && [ "$(server_health)" = healthy ]
FIXTURE_FAULT=interrupt-source retry_rejected "${upgrade[@]}"
[ "$(server_state)" = false ]
retry_rejected ./update.sh
retry_rejected ./close-signups.sh
retry_rejected "${upgrade[@]}"
[ "$(server_id)" = "$SOURCE_ID" ] && [ "$(server_health)" = healthy ]

"${upgrade[@]}"
[ "$(jq -r .tag server-image.json)" = "$FIXTURE_TRANSITIONAL" ]
assert_original_bindings
"$FIXTURE_REAL_DOCKER" inspect --format '{{range .Config.Env}}{{println .}}{{end}}' silentsuite-server > "$FIXTURE_WORK/server-env"
grep -qxF ETEBASE_MFA_ENROLLMENT_ENABLED=false "$FIXTURE_WORK/server-env"
grep -qxF ETEBASE_MFA_ENCRYPTION_KEY= "$FIXTURE_WORK/server-env"
grep -qxF ETEBASE_WEBAUTHN_ORIGIN= "$FIXTURE_WORK/server-env"
grep -qxF ETEBASE_CALENDAR_WAKE_ORIGIN= "$FIXTURE_WORK/server-env"
grep -qxF ETEBASE_ITEM_PURGE_ENABLED=true "$FIXTURE_WORK/server-env"
grep -qxF ETEBASE_CLOUD_BACKUP_ENABLED=false "$FIXTURE_WORK/server-env"
rm -- "$FIXTURE_WORK/server-env"
probe read
retry_rejected ./update.sh upgrade --version "$PRIOR"
FIXTURE_PUBLISHER_ID=999 retry_rejected ./update.sh upgrade --version "$FIXTURE_TRANSFERRED"
[ "$(server_health)" = healthy ]

./update.sh upgrade --version "$FIXTURE_TRANSFERRED"
[ "$(jq -r .imageRepository server-image.json)" = ghcr.io/silentsuite-io/silentsuite-server ]
assert_original_bindings
probe read
before_restart="$("$FIXTURE_REAL_DOCKER" inspect --format '{{.Image}}' silentsuite-server)"
./update.sh
[ "$("$FIXTURE_REAL_DOCKER" inspect --format '{{.Image}}' silentsuite-server)" = "$before_restart" ]

# The process is killed after starting the real pretraffic migration container.
# Repeating the normal command must stop it and retain the original backup.
FIXTURE_FAULT=interrupt-target retry_rejected ./update.sh upgrade --version "$FIXTURE_NEXT"
[ "$(server_state)" = false ]
[ "$(migration_table)" = upgrade_fixture_migrated ]
retry_rejected ./update.sh
retry_rejected ./close-signups.sh
retry_rejected ./update.sh upgrade --version "$FIXTURE_NEXT"
[ "$(server_state)" = false ]
[ -z "$("$FIXTURE_REAL_DOCKER" ps -q --filter "name=^/${COMPOSE_PROJECT_NAME}-upgrade-check$")" ]
read -r phase attempt < .silentsuite-upgrade-active
[ "$phase" = migration ]
run="$INSTALL/.silentsuite-upgrades/$attempt"

# Free the fixed names on this throwaway runner, keeping both original volumes.
# Then run the shipped recovery recipe into fresh volumes with a different
# project name, as operators would on a clean host.
"$FIXTURE_REAL_DOCKER" stop silentsuite-postgres >/dev/null
"$FIXTURE_REAL_DOCKER" rm silentsuite-server silentsuite-postgres >/dev/null
sed -n '/^### Recover an interrupted upgrade in fresh volumes/,/^### Never type a volume name/p' "$run/target/SELF-HOSTING.md" |
  awk '/^```bash$/ { code=1; next } /^```$/ { code=0 } code' |
  sed -e "s|^BACKUP=.*|BACKUP=$run/backup|" -e "s|^SOURCE=.*|SOURCE=$run/source|" -e "s|^RECOVERY=.*|RECOVERY=$RECOVERED|" > "$FIXTURE_WORK/recover.sh"
bash "$FIXTURE_WORK/recover.sh"
probe read
[ -z "$(migration_table)" ]
[ "$("$FIXTURE_REAL_DOCKER" exec silentsuite-server sha256sum /data/secret.txt)" = "$ORIGINAL_KEY" ]
"$FIXTURE_REAL_DOCKER" volume inspect "$SERVER_VOLUME" "$PG_VOLUME" >/dev/null

# The helpers find the recovered stack from its own directory.
(
  unset COMPOSE_PROJECT_NAME
  cd "$RECOVERED"
  ./backup.sh inspect >/dev/null
  ./close-signups.sh >/dev/null
)
"$FIXTURE_REAL_DOCKER" exec silentsuite-server cat /app/etebase_server/templates/success.html >/dev/null

# An installation that hosts the web app, from the installer through an upgrade.
"$FIXTURE_REAL_DOCKER" rm -f silentsuite-server silentsuite-postgres >/dev/null
export COMPOSE_PROJECT_NAME="$WEB_PROJECT"
WEB_INSTALL="$FIXTURE_WORK/web-install"
SILENTSUITE_DIR="$WEB_INSTALL" SILENTSUITE_DOMAIN=localhost SILENTSUITE_PROXY_NETWORK="$PROXY" SILENTSUITE_WEB_APP=yes \
  bash "$ROOT/self-host/install.sh" --version "$FIXTURE_TRANSFERRED" > "$FIXTURE_WORK/web-install-log"
cd "$WEB_INSTALL"
web_field() { "$FIXTURE_REAL_DOCKER" inspect --format "$1" silentsuite-web; }
web_release() { web_field '{{index .Config.Labels "upgrade-fixture.release"}}'; }
[ "$(web_release)" = "$FIXTURE_TRANSFERRED" ]
[ "$("$FIXTURE_REAL_CURL" -fsS http://127.0.0.1:3736/login)" = "$FIXTURE_TRANSFERRED" ]
[ "$(web_field '{{range $name, $_ := .NetworkSettings.Networks}}{{$name}} {{end}}')" = "$PROXY ${WEB_PROJECT}_web " ]
# verify.sh asks the running containers, not the release fixtures.
PATH="${PATH#"$FIXTURE/bin:"}" ./verify.sh
# The installation password the installer wrote unlocks sign-up; anything else does not.
owner_login() {
  "$FIXTURE_REAL_CURL" -sS -o "$FIXTURE_WORK/owner-reply" -w '%{http_code}' -H 'Host: localhost' -H 'Origin: https://localhost' \
    -H 'X-Forwarded-Proto: https' -H 'Content-Type: application/json' \
    --data "{\"password\":\"$1\",\"username\":\"fixture@example.test\"}" http://127.0.0.1:3735/api/v1/owner/login/
}
[ "$(owner_login "$(sed -n 's/^ETEBASE_OWNER_PASSWORD=//p' .env)")" = 200 ]
jq -e '.registration_token | length > 0' "$FIXTURE_WORK/owner-reply" >/dev/null
[ "$(owner_login wrong-installation-password-000000)" = 403 ]
rm -- "$FIXTURE_WORK/owner-reply"
cp docker-compose.override.yml "$FIXTURE_WORK/web-override"
grep -v '_IMAGE=' .env > "$FIXTURE_WORK/web-env"
# A hand-edited override is still refused before anything stops.
printf '\n# operator override\n' >> docker-compose.override.yml
rejected_with "Only the override file generated by the installer is supported." ./update.sh upgrade --version "$FIXTURE_NEXT"
cp "$FIXTURE_WORK/web-override" docker-compose.override.yml
[ "$(web_release)" = "$FIXTURE_TRANSFERRED" ]
./update.sh upgrade --version "$FIXTURE_NEXT"
[ "$(jq -r .tag server-image.json)" = "$FIXTURE_NEXT" ]
[ "$(server_health)" = healthy ]
[ "$(migration_table)" = upgrade_fixture_migrated ]
[ "$(web_release)" = "$FIXTURE_NEXT" ]
[ "$(web_field '{{.State.Health.Status}}')" = healthy ]
cmp -s docker-compose.override.yml "$FIXTURE_WORK/web-override"
cmp -s <(grep -v '_IMAGE=' .env) "$FIXTURE_WORK/web-env"
./update.sh >/dev/null
[ "$(web_release)" = "$FIXTURE_NEXT" ]
./close-signups.sh >/dev/null
[ "$(web_release)" = "$FIXTURE_NEXT" ]
printf 'Installed and upgraded an installation that hosts the web app.\n'

# An installation set up without the web app adds it later, keeps its data and
# can still be upgraded.
"$FIXTURE_REAL_DOCKER" rm -f silentsuite-server silentsuite-postgres silentsuite-web >/dev/null
export COMPOSE_PROJECT_NAME="$ADDED_PROJECT"
SILENTSUITE_DIR="$FIXTURE_WORK/added-install" SILENTSUITE_DOMAIN=localhost SILENTSUITE_PROXY_NETWORK= SILENTSUITE_WEB_APP=no \
  bash "$ROOT/self-host/install.sh" --version "$FIXTURE_TRANSFERRED" > "$FIXTURE_WORK/added-install-log"
cd "$FIXTURE_WORK/added-install"
[ ! -e docker-compose.override.yml ]
database_id() { "$FIXTURE_REAL_DOCKER" exec silentsuite-postgres sh -ec 'exec psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atqc "select system_identifier from pg_control_system()"'; }
ADDED_DATABASE="$(database_id)"
ADDED_KEY="$("$FIXTURE_REAL_DOCKER" exec silentsuite-server sha256sum /data/secret.txt)"
# Another project name would start a second, empty stack.
(
  export COMPOSE_PROJECT_NAME=silentsuite-upgrade-other
  rejected_with "Set COMPOSE_PROJECT_NAME=$ADDED_PROJECT in .env first." ./update.sh enable-web-app
)
[ ! -e docker-compose.override.yml ]
# Block the second write, then recreate the server from the saved settings.
bootstrap="$(sed -n 's/^ETEBASE_BOOTSTRAP_ADMIN_TOKEN=//p' .env)"
[ -n "$bootstrap" ]
mkdir docker-compose.override.yml.new
rejected_with 'docker-compose.override.yml.new' ./update.sh enable-web-app
rmdir docker-compose.override.yml.new
[ ! -e docker-compose.override.yml ]
password="$(sed -n 's/^ETEBASE_OWNER_PASSWORD=//p' .env)"
[ -n "$password" ]
"$FIXTURE_REAL_DOCKER" rm -f silentsuite-server >/dev/null
./update.sh >/dev/null
probe require-bootstrap
./update.sh enable-web-app > "$FIXTURE_WORK/added-log"
grep -qF "$password" "$FIXTURE_WORK/added-log"
[ "$(sed -n 's/^ETEBASE_BOOTSTRAP_ADMIN_TOKEN=//p' .env)" = "$bootstrap" ]
"$FIXTURE_REAL_DOCKER" exec silentsuite-server sh -ec 'test -z "$ETEBASE_BOOTSTRAP_ADMIN_TOKEN"'
[ "$(grep -c 'bootstrap_token=' .env)" = 0 ]
[ "$(stat -c %a .env)" = 600 ]
[ "$(web_release)" = "$FIXTURE_TRANSFERRED" ]
[ "$(owner_login "$(sed -n 's/^ETEBASE_OWNER_PASSWORD=//p' .env)")" = 200 ]
[ "$(owner_login wrong-installation-password-000000)" = 403 ]
rm -- "$FIXTURE_WORK/owner-reply"
[ "$(database_id)" = "$ADDED_DATABASE" ]
[ "$("$FIXTURE_REAL_DOCKER" exec silentsuite-server sha256sum /data/secret.txt)" = "$ADDED_KEY" ]
# Repeating it changes no setting.
cp .env "$FIXTURE_WORK/added-env"
./update.sh enable-web-app >/dev/null
cmp -s .env "$FIXTURE_WORK/added-env"
./update.sh upgrade --version "$FIXTURE_NEXT"
[ "$(web_release)" = "$FIXTURE_NEXT" ]
[ "$(server_health)" = healthy ]
[ "$(database_id)" = "$ADDED_DATABASE" ]
printf 'Added the web app to an existing installation and upgraded it.\n'
printf 'Installed the verified %s archive with the %s.\n' "$PRIOR" "$setup_installer"
printf 'Staged the first upgrade target with the %s.\n' "$staging_installer"
printf 'Verified the staged updater, local upgrade, transfer identity, interruption and fresh-volume recovery.\n'
