#!/usr/bin/env bash
set -euo pipefail

# Effective self-host Compose configuration check (CI, needs Docker Compose).
#
# The static contract tests assert what the tracked Compose file says. This
# asserts what Compose actually resolves it to, including the reverse-proxy
# override the installer generates, because that merged result is what an
# operator's stack really runs.
#
# It renders the configuration only. Nothing is pulled, started, or published,
# and every value below is a harmless placeholder.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

command -v docker >/dev/null 2>&1 || { echo "ERROR: docker is required" >&2; exit 2; }
docker compose version >/dev/null 2>&1 || { echo "ERROR: Docker Compose v2 is required" >&2; exit 2; }

WORKDIR="$(mktemp -d)"
trap 'rm -rf "$WORKDIR"' EXIT

PLACEHOLDER_IMAGE="ghcr.io/silent-suite/silentsuite-server@sha256:0000000000000000000000000000000000000000000000000000000000000000"
# The fixed database identity, asserted against what Compose actually renders.
EXPECTED_POSTGRES_IMAGE="postgres@sha256:81e77a4833487b8132fe4b00bedd39dc3f74b8641e387f19312a48f7de218c2e"
PROXY_NETWORK="silentsuite-effective-config-proxy"

cp "$ROOT/self-host/docker-compose.yml" "$WORKDIR/docker-compose.yml"
: > "$WORKDIR/success.html"
: > "$WORKDIR/etebase-server.ini"

# Render exactly what the installer writes.
eval "$(sed -n '/^generated_override() {/,/^}/p' "$ROOT/self-host/install.sh")"
generated_override "$PROXY_NETWORK" no > "$WORKDIR/docker-compose.override.yml"

cat > "$WORKDIR/.env" <<ENVEOF
SILENTSUITE_SERVER_IMAGE=$PLACEHOLDER_IMAGE
SERVER_PORT=3735
TRUSTED_PROXY_IPS=127.0.0.1
DATABASE_PASSWORD=placeholder-value-not-a-secret
SUPER_USER=admin
SUPER_PASS=placeholder-value-not-a-secret
ETEBASE_DISABLE_SIGNUP=false
ETEBASE_BOOTSTRAP_ADMIN_TOKEN=placeholder-value-not-a-secret
ETEBASE_DISABLE_DJANGO_ADMIN=true
PROXY_NETWORK=$PROXY_NETWORK
ENVEOF

echo "== Rendering the effective configuration =="
(
  cd "$WORKDIR"
  docker compose -f docker-compose.yml -f docker-compose.override.yml config --format json > effective.json

  # Render the separate source example with disabled, synthetic settings only.
  unset COMPOSE_PROFILES
  export ETEBASE_HOSTED_CALDAV_ENABLED=false
  export ETEBASE_HOSTED_CALDAV_SAFE_INGRESS=false
  export ETEBASE_HOSTED_CALDAV_ISOLATED_EGRESS=false
  export ETEBASE_HOSTED_CALDAV_ORIGIN=https://api.invalid
  export ETEBASE_HOSTED_CALDAV_WEB_ORIGIN=https://web.invalid
  export ETEBASE_HOSTED_CALDAV_DEPLOYMENT=synthetic
  export CALENDAR_KEYRING_FILE="$WORKDIR/keyring.json"
  export CALENDAR_WORKER_SECRET_FILE="$WORKDIR/worker-only"
  example=(docker compose -f docker-compose.yml -f docker-compose.override.yml
    -f "$ROOT/examples/connected-calendars/compose.yaml")
  "${example[@]}" config --services > selected.txt
  "${example[@]}" --profile connected-calendars config --format json > calendar.json
  for setting in ETEBASE_HOSTED_CALDAV_ENABLED ETEBASE_HOSTED_CALDAV_SAFE_INGRESS \
      ETEBASE_HOSTED_CALDAV_ISOLATED_EGRESS SILENTSUITE_SERVER_IMAGE; do
    if env "$setting=" "${example[@]}" --profile connected-calendars config >/dev/null 2>&1; then
      echo "ERROR: connected calendar example accepted empty $setting" >&2
      exit 1
    fi
  done
)

PLACEHOLDER_IMAGE="$PLACEHOLDER_IMAGE" PROXY_NETWORK="$PROXY_NETWORK" \
  EXPECTED_POSTGRES_IMAGE="$EXPECTED_POSTGRES_IMAGE" \
  python3 - "$WORKDIR/effective.json" <<'PY'
import json
import os
import sys
from pathlib import Path

effective = json.load(open(sys.argv[1], encoding="utf-8"))
failures = []


def check(condition, message):
    if not condition:
        failures.append(message)


services = effective.get("services", {})
check(set(services) == {"server", "postgres"}, f"services are {sorted(services)}, expected server and postgres")
check(
    set(effective.get("volumes", {})) == {"pgdata", "server_data"},
    f"volumes are {sorted(effective.get('volumes', {}))}, expected pgdata and server_data",
)

server = services.get("server", {})
postgres = services.get("postgres", {})
check(
    server.get("image") == os.environ["PLACEHOLDER_IMAGE"],
    f"server image resolved to {server.get('image')!r}, expected the pinned digest from .env",
)
check(server.get("container_name") == "silentsuite-server", "server container_name changed")
check(postgres.get("container_name") == "silentsuite-postgres", "postgres container_name changed")

# The database identity has to survive the real renderer too: a tag reintroduced
# through an override would resolve here even though the static file looks fine.
postgres_image = postgres.get("image", "")
check(
    postgres_image == os.environ["EXPECTED_POSTGRES_IMAGE"],
    f"postgres image resolved to {postgres_image!r}, expected the pinned index digest",
)
for service_name, service in services.items():
    image = service.get("image", "")
    check(
        "@sha256:" in image,
        f"{service_name} resolved to {image!r}, which is not an immutable digest reference",
    )

server_volumes = {
    (volume.get("source"), volume.get("target"))
    for volume in server.get("volumes", [])
    if volume.get("type") == "volume"
}
check(("server_data", "/data") in server_volumes, f"server_data volume missing, got {server_volumes}")
postgres_volumes = {
    (volume.get("source"), volume.get("target"))
    for volume in postgres.get("volumes", [])
    if volume.get("type") == "volume"
}
check(
    ("pgdata", "/var/lib/postgresql/data") in postgres_volumes,
    f"pgdata volume missing, got {postgres_volumes}",
)

check(set(server.get("networks", {})) == {"silentsuite", "proxy"}, "server is not on both networks")
check(set(postgres.get("networks", {})) == {"silentsuite"}, "postgres left the internal network")

networks = effective.get("networks", {})
check(networks.get("silentsuite", {}).get("driver") == "bridge", "internal network driver changed")
check(networks.get("proxy", {}).get("external") is True, "proxy network is not external")
check(networks.get("proxy", {}).get("name") == os.environ["PROXY_NETWORK"], "proxy network name not honoured")

published = [
    (port.get("host_ip"), str(port.get("published")), str(port.get("target")))
    for port in server.get("ports", [])
]
check(published == [("127.0.0.1", "3735", "3735")], f"server port publication changed: {published}")

directory = Path(sys.argv[1]).parent
check(set((directory / "selected.txt").read_text().splitlines()) == {"server", "postgres"},
      "worker selected without the connected-calendars profile")
example = json.loads((directory / "calendar.json").read_text())["services"]
check(set(example) == {"server", "postgres", "calendar-worker"}, "unexpected example services")
api, worker = example["server"], example["calendar-worker"]
check(example["postgres"] == postgres, "example changed PostgreSQL")
check(api["image"] == worker["image"] == os.environ["PLACEHOLDER_IMAGE"], "example changed the verified image")
check(worker.get("profiles") == ["connected-calendars"], "missing explicit worker profile")
check(worker.get("command") == ["python", "manage.py", "hosted_caldav_worker"] and not worker.get("entrypoint"),
      "worker must bypass normal API startup")
check(worker.get("user") == "101:102" and worker.get("restart") == "no", "worker identity or restart changed")
check(worker.get("read_only") and worker.get("cap_drop") == ["ALL"]
      and worker.get("security_opt") == ["no-new-privileges:true"], "worker isolation changed")
check(not any(worker.get(k) for k in ("privileged", "cap_add", "devices", "ports", "secrets", "configs",
                                      "volumes_from", "network_mode", "pid", "ipc")),
      "worker has unexpected privileges or bindings")
check(set(worker["networks"]) == {"silentsuite"}, "worker joined unexpected network")
check({k: v["condition"] for k, v in worker["depends_on"].items()} ==
      {"server": "service_healthy", "postgres": "service_healthy"}, "worker startup dependencies changed")
check(worker.get("tmpfs") == ["/tmp:rw,noexec,nosuid,nodev,size=16m,mode=1777"], "unexpected worker scratch")
keyring = "/run/connected-calendars/keyring.json"
ini = "/etc/etebase-server/etebase-server.ini"
calendar_env = {
    "ETEBASE_HOSTED_CALDAV_ENABLED": "false",
    "ETEBASE_HOSTED_CALDAV_SAFE_INGRESS": "false",
    "ETEBASE_HOSTED_CALDAV_ISOLATED_EGRESS": "false",
    "ETEBASE_HOSTED_CALDAV_ORIGIN": "https://api.invalid",
    "ETEBASE_HOSTED_CALDAV_WEB_ORIGIN": "https://web.invalid",
    "ETEBASE_HOSTED_CALDAV_DEPLOYMENT": "synthetic",
    "ETEBASE_HOSTED_CALDAV_KEYRING": keyring,
}
check(worker["environment"] == calendar_env, "worker inherited extra settings or lost required configuration")
check(api["environment"] == server["environment"] | calendar_env, "unexpected merged API settings")
mounts = {keyring: "keyring.json", ini: "etebase-server.ini", "/data/secret.txt": "worker-only"}
check(len(worker["volumes"]) == len(mounts) and {v["target"] for v in worker["volumes"]} == set(mounts),
      "worker must mount only its own secret, the keyring and the INI")
for service, targets in ((worker, mounts), (api, (ini, keyring))):
    for target in targets:
        entries = [v for v in service["volumes"] if v["target"] == target]
        check(len(entries) == 1 and entries[0]["type"] == "bind" and entries[0].get("read_only")
              and entries[0]["source"] == str(directory / mounts[target]), f"unsafe mount at {target}")
check({v["target"]: v for v in api["volumes"] if v["target"] != keyring}
      == {v["target"]: v for v in server["volumes"]}, "API storage changed beyond the shared keyring")
check({k: v for k, v in api.items() if k not in ("environment", "volumes")}
      == {k: v for k, v in server.items() if k not in ("environment", "volumes")},
      "example changed other API settings")

if failures:
    for failure in failures:
        print(f"ERROR: {failure}", file=sys.stderr)
    sys.exit(1)
print("effective configuration matches the self-host compatibility contract")
PY

echo "== The backup profile adds one worker and changes nothing else =="
(
  cd "$WORKDIR"
  docker compose --profile cloud-backup config --format json > backup.json
  python3 - <<'PY'
import json

base = json.load(open("effective.json"))
full = json.load(open("backup.json"))
worker = full["services"].pop("cloud-backup")
assert full["volumes"].pop("cloud_backup_key")
assert full == base, "the backup profile changed another service"
assert "ports" not in worker and set(worker["networks"]) == {"silentsuite"}
assert {(v["target"], v.get("read_only", False)) for v in worker["volumes"]} == {
    ("/backup-key", False), ("/data", True), ("/etc/etebase-server/etebase-server.ini", True)}
PY
)

echo "== The web app option adds one isolated service =="
mkdir "$WORKDIR/web"
cp "$WORKDIR/docker-compose.yml" "$WORKDIR/.env" "$WORKDIR/success.html" "$WORKDIR/etebase-server.ini" "$WORKDIR/web/"
cat >> "$WORKDIR/web/.env" <<ENVEOF
SILENTSUITE_WEB_IMAGE=ghcr.io/silentsuite-io/silentsuite-web-selfhost@sha256:0000000000000000000000000000000000000000000000000000000000000000
ETEBASE_OWNER_PASSWORD=placeholder-value-not-a-secret
ETEBASE_REGISTRATION_TOKEN=placeholder-value-not-a-secret
ENVEOF
(
  cd "$WORKDIR/web"
  docker compose -f docker-compose.yml config --format json > base.json
  for proxy in "" "$PROXY_NETWORK"; do
    generated_override "$proxy" yes > docker-compose.override.yml
    docker compose config --format json > web.json
    python3 - "$proxy" <<'PY'
import json
import sys

proxy = {"proxy"} if sys.argv[1] else set()
base = json.load(open("base.json"))
full = json.load(open("web.json"))
web = full["services"].pop("web")
server, before = full["services"]["server"], base["services"]["server"]
assert set(web["networks"]) == {"web"} | proxy, web["networks"]
assert [(p["host_ip"], str(p["published"]), str(p["target"])) for p in web["ports"]] == [("127.0.0.1", "3736", "3000")]
for name in ("ETEBASE_OWNER_PASSWORD", "ETEBASE_REGISTRATION_TOKEN"):
    assert server["environment"].pop(name)
assert before["environment"].pop("ETEBASE_BOOTSTRAP_ADMIN_TOKEN") == "placeholder-value-not-a-secret"
assert server["environment"].pop("ETEBASE_BOOTSTRAP_ADMIN_TOKEN") == ""
assert set(server.pop("networks")) == {"silentsuite"} | proxy
before.pop("networks")
assert full["services"] == base["services"], "the web app option changed another service"
assert full["volumes"] == base["volumes"]
PY
  done
)

echo "== An unset server image must fail closed =="
(
  cd "$WORKDIR"
  grep -v '^SILENTSUITE_SERVER_IMAGE=' .env > .env.unset
  mv .env.unset .env
  if docker compose -f docker-compose.yml -f docker-compose.override.yml config >/dev/null 2>&1; then
    echo "ERROR: Compose rendered a configuration without SILENTSUITE_SERVER_IMAGE" >&2
    exit 1
  fi
)

echo ""
echo "Self-host Compose compatibility contract verified against the real renderer."
