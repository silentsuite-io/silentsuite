"""Compose compatibility contracts for self-hosted installations.

The self-host Compose file is operator-facing state: existing installations have
containers, named volumes, and a generated override bound to the identifiers in
it. These tests pin the identifiers that cannot change without breaking those
installations, and pin the image selector to the managed immutable value so a
stale digest or a mutable tag can never be reintroduced as source.
"""

from __future__ import annotations

import hashlib
import json
import re
import subprocess
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[1]
SELF_HOST = ROOT / "self-host"
COMPOSE = SELF_HOST / "docker-compose.yml"
INSTALLER = SELF_HOST / "install.sh"
ENV_EXAMPLE = SELF_HOST / ".env.example"
EFFECTIVE_CHECK = ROOT / "scripts" / "self-host-compose-effective-check.sh"
SELF_HOSTING = SELF_HOST / "SELF-HOSTING.md"

POSTGRES_IMAGE = "postgres@sha256:81e77a4833487b8132fe4b00bedd39dc3f74b8641e387f19312a48f7de218c2e"
MANAGED_IMAGE = "${SILENTSUITE_SERVER_IMAGE:?Set by the verified SilentSuite installer or updater}"
# Releases up to v0.5.24-beta stay in the first namespace; later ones use the second.
IMAGE_REPOSITORIES = ("ghcr.io/silent-suite/silentsuite-server", "ghcr.io/silentsuite-io/silentsuite-server")
IMAGE_REPOSITORY_PATTERN = "(?:" + "|".join(re.escape(name) for name in IMAGE_REPOSITORIES) + ")"

REQUIRED_SERVER_ENVIRONMENT = {
    "SUPER_USER",
    "SUPER_PASS",
    "ETEBASE_DISABLE_SIGNUP",
    "ETEBASE_BOOTSTRAP_ADMIN_TOKEN",
    "ETEBASE_DISABLE_DJANGO_ADMIN",
    "TRUSTED_PROXY_IPS",
    "ETEBASE_MAX_AUTH_REQUEST_BYTES",
    "ETEBASE_MAX_REQUEST_BYTES",
    "ETEBASE_MFA_ENROLLMENT_ENABLED",
    "ETEBASE_MFA_ENCRYPTION_KEY",
    "ETEBASE_WEBAUTHN_ORIGIN",
    "ETEBASE_CALENDAR_WAKE_ORIGIN",
    "ETEBASE_ITEM_PURGE_ENABLED",
    "ETEBASE_CLOUD_BACKUP_ENABLED",
    "ETEBASE_CLOUD_BACKUP_PUBLIC_KEY",
    "ETEBASE_CLOUD_BACKUP_ALLOW_PRIVATE",
}

# Operator-adjustable request-body limits and their documented defaults (bytes).
REQUEST_LIMIT_DEFAULTS = {
    "ETEBASE_MAX_AUTH_REQUEST_BYTES": "65536",
    "ETEBASE_MAX_REQUEST_BYTES": "67108864",
}
CONFIGURATION_DOC = ROOT / "apps" / "docs" / "self-hosting" / "configuration.md"


class StrictLoader(yaml.BaseLoader):
    """BaseLoader that refuses duplicate keys and YAML merge keys."""


def _construct_mapping(loader, node, deep=False):
    mapping = {}
    for key_node, value_node in node.value:
        if key_node.tag == "tag:yaml.org,2002:merge":
            raise AssertionError("YAML merge keys are not supported by Compose here")
        key = loader.construct_object(key_node, deep=deep)
        if key in mapping:
            raise AssertionError(f"duplicate Compose key: {key!r}")
        mapping[key] = loader.construct_object(value_node, deep=deep)
    return mapping


StrictLoader.add_constructor("tag:yaml.org,2002:map", _construct_mapping)


def parse(text: str) -> dict:
    return yaml.load(text, Loader=StrictLoader)


COMPOSE_SOURCE = COMPOSE.read_text(encoding="utf-8")
COMPOSE_DOCUMENT = parse(COMPOSE_SOURCE)


def override_function(script: str) -> str:
    source = (SELF_HOST / script).read_text(encoding="utf-8")
    match = re.search(r"^generated_override\(\) \{\n.*?^\}\n", source, re.DOTALL | re.MULTILINE)
    assert match, f"{script} must define generated_override"
    return match.group(0)


def generated_override(proxy_network: str = "npm_proxy", web: str = "no") -> str:
    """The override install.sh writes for these two answers."""

    return subprocess.check_output(
        ["bash", "-c", override_function("install.sh") + 'generated_override "$1" "$2"', "_", proxy_network, web],
        text=True,
    )


def merge(base: dict, override: dict) -> dict:
    """Compose's merge semantics for the shapes these two files use."""

    merged = dict(base)
    for key, value in override.items():
        if isinstance(value, dict) and isinstance(merged.get(key), dict):
            merged[key] = merge(merged[key], value)
        else:
            merged[key] = value
    return merged


# ── Identities existing installations depend on ───────────────────────


def test_service_identities_are_unchanged():
    started = {name for name, service in COMPOSE_DOCUMENT["services"].items() if "profiles" not in service}
    assert started == {"postgres", "server"}
    assert COMPOSE_DOCUMENT["services"]["server"]["container_name"] == "silentsuite-server"
    assert COMPOSE_DOCUMENT["services"]["postgres"]["container_name"] == "silentsuite-postgres"


def test_named_volume_identities_are_unchanged():
    assert set(COMPOSE_DOCUMENT["volumes"]) == {"pgdata", "server_data", "cloud_backup_key"}
    assert "pgdata:/var/lib/postgresql/data" in COMPOSE_DOCUMENT["services"]["postgres"]["volumes"]
    assert "server_data:/data" in COMPOSE_DOCUMENT["services"]["server"]["volumes"]


def test_advertised_security_controls_stay_plumbed_through():
    environment = COMPOSE_DOCUMENT["services"]["server"]["environment"]
    assert REQUIRED_SERVER_ENVIRONMENT <= set(environment)
    assert environment["ETEBASE_DISABLE_DJANGO_ADMIN"] == "${ETEBASE_DISABLE_DJANGO_ADMIN:-true}"
    assert environment["ETEBASE_BOOTSTRAP_ADMIN_TOKEN"] == "${ETEBASE_BOOTSTRAP_ADMIN_TOKEN:-}"
    assert environment["TRUSTED_PROXY_IPS"] == "${TRUSTED_PROXY_IPS:-127.0.0.1}"


def test_request_limits_plumbed_with_documented_defaults():
    environment = COMPOSE_DOCUMENT["services"]["server"]["environment"]
    for name, default in REQUEST_LIMIT_DEFAULTS.items():
        assert environment.get(name) == f"${{{name}:-{default}}}", name


def test_mfa_settings_default_to_off_with_no_key():
    # update.sh accepts these entries arriving on an older installation only
    # with exactly these defaults, so changing them breaks existing upgrades.
    environment = COMPOSE_DOCUMENT["services"]["server"]["environment"]
    assert environment["ETEBASE_MFA_ENROLLMENT_ENABLED"] == "${ETEBASE_MFA_ENROLLMENT_ENABLED:-false}"
    assert environment["ETEBASE_MFA_ENCRYPTION_KEY"] == "${ETEBASE_MFA_ENCRYPTION_KEY:-}"
    assert environment["ETEBASE_WEBAUTHN_ORIGIN"] == "${ETEBASE_WEBAUTHN_ORIGIN:-}"
    assert environment["ETEBASE_CALENDAR_WAKE_ORIGIN"] == "${ETEBASE_CALENDAR_WAKE_ORIGIN:-}"
    assert environment["ETEBASE_ITEM_PURGE_ENABLED"] == "${ETEBASE_ITEM_PURGE_ENABLED:-true}"
    updater = (SELF_HOST / "update.sh").read_text(encoding="utf-8")
    assert '["ETEBASE_MFA_ENROLLMENT_ENABLED", "ETEBASE_MFA_ENCRYPTION_KEY"] as $mfa' in updater
    assert '== ["false", ""]' in updater


def test_configuration_docs_document_mfa_settings():
    text = CONFIGURATION_DOC.read_text(encoding="utf-8")
    assert "| `ETEBASE_MFA_ENROLLMENT_ENABLED` | No | `false` |" in text
    assert "| `ETEBASE_MFA_ENCRYPTION_KEY` | For 2FA | empty |" in text
    assert "| `ETEBASE_WEBAUTHN_ORIGIN` | No | empty |" in text
    assert "ETEBASE_WEBAUTHN_ORIGIN=" in ENV_EXAMPLE.read_text(encoding="utf-8").splitlines()
    for path in (CONFIGURATION_DOC, SELF_HOSTING, ENV_EXAMPLE):
        examples = path.read_text(encoding="utf-8")
        assert "https://app.silentsuite.io" in examples
        assert "https://cloud.example.org" in examples
    assert "## Multi-factor authentication" in text
    assert "experimental" in text.split("## Multi-factor authentication", 1)[1].split("\n## ", 1)[0]


def test_calendar_wake_setting_is_documented_and_off_by_default():
    text = CONFIGURATION_DOC.read_text(encoding="utf-8")
    assert "| `ETEBASE_CALENDAR_WAKE_ORIGIN` | No | empty |" in text
    assert "## Faster Android calendar updates" in text
    assert "ETEBASE_CALENDAR_WAKE_ORIGIN=" in ENV_EXAMPLE.read_text(encoding="utf-8").splitlines()


def test_item_purge_setting_is_documented_and_on_by_default():
    text = CONFIGURATION_DOC.read_text(encoding="utf-8")
    assert "| `ETEBASE_ITEM_PURGE_ENABLED` | No | `true` |" in text
    assert "ETEBASE_ITEM_PURGE_ENABLED=true" in ENV_EXAMPLE.read_text(encoding="utf-8").splitlines()


ORIGIN_UPGRADES = [
    (None, "", True),
    (None, "https://cloud.example.org", False),
    ("", "https://cloud.example.org", False),
    ("https://cloud.example.org", "https://cloud.example.org", True),
    ("https://cloud.example.org", "https://app.silentsuite.io", False),
    ("https://cloud.example.org", "", False),
    ("", None, False),
]
PURGE_UPGRADES = [(None, "true", True), (None, "false", False), (None, "", False), ("true", "false", False)]
CLOUD_BACKUP_UPGRADES = [(None, "false", True), (None, "true", False), ("true", "true", True), ("true", "false", False)]


@pytest.mark.parametrize(
    "name,before,after,accepted",
    [("ETEBASE_WEBAUTHN_ORIGIN", *case) for case in ORIGIN_UPGRADES]
    + [("ETEBASE_CALENDAR_WAKE_ORIGIN", *case) for case in ORIGIN_UPGRADES]
    + [("ETEBASE_ITEM_PURGE_ENABLED", *case) for case in PURGE_UPGRADES]
    + [("ETEBASE_CLOUD_BACKUP_ENABLED", *case) for case in CLOUD_BACKUP_UPGRADES]
    + [("ETEBASE_CLOUD_BACKUP_ALLOW_PRIVATE", *case) for case in CLOUD_BACKUP_UPGRADES]
    + [("ETEBASE_CLOUD_BACKUP_PUBLIC_KEY", None, "", True), ("ETEBASE_CLOUD_BACKUP_PUBLIC_KEY", None, "1:key", False)],
)
def test_upgrade_with_existing_mfa_settings(tmp_path, name, before, after, accepted):
    # Run the updater's actual normalization filter on MFA-aware installations.
    # The Docker upgrade fixture covers the older source with neither setting.
    updater = (SELF_HOST / "update.sh").read_text(encoding="utf-8")
    program = updater.split("""--slurpfile source "$RUN_DIR/source-config" '""", 1)[1].split("'", 1)[0]

    def config(origin):
        env = {"ETEBASE_MFA_ENROLLMENT_ENABLED": "true", "ETEBASE_MFA_ENCRYPTION_KEY": "fixture"}
        if origin is not None:
            env[name] = origin
        return {"services": {"server": {"environment": env}}}

    source = tmp_path / "source-config"
    source.write_text(json.dumps(config(before)), encoding="utf-8")
    normalized = subprocess.check_output(
        ["jq", "--slurpfile", "source", str(source), program], input=json.dumps(config(after)), text=True
    )
    assert (json.loads(normalized) == config(before)) is accepted


def test_env_example_documents_request_limits():
    text = ENV_EXAMPLE.read_text(encoding="utf-8")
    for name, default in REQUEST_LIMIT_DEFAULTS.items():
        assert re.search(rf"^{name}={default}$", text, re.MULTILINE), name


def _request_limit_rows(text: str) -> list[str]:
    """Only the request-limit rows of the configuration table."""
    return [line for line in text.splitlines() if line.startswith("| `ETEBASE_MAX_")]


def test_configuration_docs_document_request_limits():
    text = CONFIGURATION_DOC.read_text(encoding="utf-8")
    rows = _request_limit_rows(text)
    assert rows, "the request-limit rows are missing"
    for name, default in REQUEST_LIMIT_DEFAULTS.items():
        assert any(row.startswith(f"| `{name}` | No | `{default}` |") for row in rows), name
    recreate = [line for line in text.splitlines() if line.startswith("After changing a server runtime setting")]
    assert len(recreate) == 1
    for name in REQUEST_LIMIT_DEFAULTS:
        assert f"`{name}`" in recreate[0], name
    # Recovery guidance distinguishes the msgpack and billing JSON 413 responses.
    assert "request_too_large" in text
    assert "Request body too large" in text


def test_server_port_stays_bound_to_host_loopback():
    # install.sh trusts "docker-gateway" (the peer a host proxy arrives from
    # through this port). That is only safe while the port is loopback-only.
    assert COMPOSE_DOCUMENT["services"]["server"]["ports"] == ["127.0.0.1:${SERVER_PORT:-3735}:3735"]


# ── Managed image identity ────────────────────────────────────────────


def test_server_image_is_the_required_managed_interpolation():
    assert COMPOSE_DOCUMENT["services"]["server"]["image"] == MANAGED_IMAGE


def test_managed_image_has_no_default_so_an_unset_value_fails_loudly():
    image = COMPOSE_DOCUMENT["services"]["server"]["image"]
    assert image.startswith("${SILENTSUITE_SERVER_IMAGE:?"), "a :- default would silently run the wrong image"
    assert ":-" not in image


def test_no_tracked_self_host_file_hard_codes_a_server_image_digest():
    offenders = []
    for path in sorted(SELF_HOST.iterdir()):
        if not path.is_file():
            continue
        text = path.read_text(encoding="utf-8")
        for match in re.finditer(rf"{IMAGE_REPOSITORY_PATTERN}@sha256:[0-9a-f]{{64}}", text):
            offenders.append(f"{path.name}: {match.group(0)[:80]}")
    assert offenders == [], "the server image digest is release data, not source"


def test_no_tracked_self_host_file_makes_a_mutable_tag_the_runtime_authority():
    offenders = []
    for path in sorted(SELF_HOST.iterdir()):
        if not path.is_file():
            continue
        for line in path.read_text(encoding="utf-8").splitlines():
            if re.search(rf"{IMAGE_REPOSITORY_PATTERN}:[A-Za-z0-9._-]+", line):
                offenders.append(f"{path.name}: {line.strip()[:100]}")
    assert offenders == [], "the server image must always be selected by digest"


def test_postgres_runs_an_immutable_index_digest_not_a_tag():
    """A tag is a name, not an identity.

    The database container holds the password and every account and sync row, so
    a republished upstream tag must not be able to change what runs under an
    unchanged SilentSuite release.
    """

    image = COMPOSE_DOCUMENT["services"]["postgres"]["image"]
    assert image == POSTGRES_IMAGE
    assert "@sha256:" in image and ":16.16-alpine" not in image
    assert "${" not in image, "the database identity is fixed source, not release or env data"


@pytest.mark.parametrize("service", ["postgres", "server"])
def test_no_service_can_be_started_from_a_mutable_tag(service):
    image = COMPOSE_DOCUMENT["services"][service]["image"]
    assert "@sha256:" in image or image.startswith("${SILENTSUITE_SERVER_IMAGE"), image


def test_no_tracked_self_host_surface_starts_postgres_from_a_tag():
    """Including CI: the smoke fixture must exercise the operator's database."""

    for path in (COMPOSE, ROOT / "scripts" / "self-host-image-smoke.sh"):
        text = path.read_text(encoding="utf-8")
        for line in text.splitlines():
            stripped = line.strip()
            if stripped.startswith("#"):
                continue
            assert "postgres:16" not in stripped, f"{path.name}: {stripped}"
    smoke = (ROOT / "scripts" / "self-host-image-smoke.sh").read_text(encoding="utf-8")
    assert POSTGRES_IMAGE in smoke


def test_the_pinned_postgres_digest_is_traceable_to_its_source_tag():
    """The digest is unreadable on its own; the source comment is the provenance."""

    source = COMPOSE_SOURCE
    assert "docker.io/library/postgres:16.16-alpine" in source
    for child in (
        "sha256:a2f7e20374cd8fd8ed4a588b79549e10589bea7b1686e77922f5ac741b80b8a1",
        "sha256:40e58641410e030f5769096bca8372f68f243e1859c8ecdf11f227da390d514d",
    ):
        assert child in source, "both platform children stay recorded beside the index digest"


def test_env_example_documents_the_managed_image_variable():
    text = ENV_EXAMPLE.read_text(encoding="utf-8")
    assert re.search(r"^SILENTSUITE_SERVER_IMAGE=$", text, re.MULTILINE)
    assert "linux/amd64" in text and "linux/arm64" in text


def test_installer_writes_the_immutable_index_digest_into_env():
    installer = INSTALLER.read_text(encoding="utf-8")
    assert 'SERVER_IMAGE="${IMAGE_REPOSITORY}@${INDEX_DIGEST}"' in installer
    assert "SILENTSUITE_SERVER_IMAGE=$SERVER_IMAGE" in installer
    for repository in IMAGE_REPOSITORIES:
        assert f'IMAGE_REPOSITORY="{repository}"' in installer


# ── Override compatibility ────────────────────────────────────────────


def test_generated_override_still_targets_the_existing_service_and_networks():
    override = parse(generated_override())
    assert set(override["services"]) <= set(COMPOSE_DOCUMENT["services"])
    assert set(override["services"]) == {"server"}
    assert override["services"]["server"]["networks"] == ["silentsuite", "proxy"]
    assert "image" not in override["services"]["server"], "the override must not re-pin the image"
    assert override["networks"]["proxy"]["external"] == "true"
    assert override["networks"]["proxy"]["name"] == "npm_proxy"


def test_existing_override_merges_without_losing_the_managed_image():
    merged = merge(COMPOSE_DOCUMENT, parse(generated_override()))
    assert set(merged["services"]) == {"postgres", "server", "cloud-backup"}
    assert merged["services"]["server"]["image"] == MANAGED_IMAGE
    assert merged["services"]["server"]["container_name"] == "silentsuite-server"
    assert merged["services"]["server"]["networks"] == ["silentsuite", "proxy"]
    assert set(merged["volumes"]) == {"pgdata", "server_data", "cloud_backup_key"}
    assert set(merged["networks"]) == {"silentsuite", "proxy"}


# What every installer before the web app option wrote. The updater compares an
# installed file with this text byte for byte, so it can never change.
PROXY_ONLY_OVERRIDE = """\
# Auto-generated: connects the server to your reverse proxy network.
# Delete this file if you no longer need proxy network integration.
services:
  server:
    networks:
      - silentsuite
      - proxy

networks:
  silentsuite:
    driver: bridge
  proxy:
    external: true
    name: npm_proxy
"""


def test_existing_proxy_overrides_stay_recognized():
    assert generated_override() == PROXY_ONLY_OVERRIDE


def test_installer_and_updater_generate_the_same_override():
    assert override_function("install.sh") == override_function("update.sh")


@pytest.mark.parametrize("proxy", ["", "npm_proxy"])
def test_web_app_override_adds_only_the_web_app_and_the_installation_password(proxy):
    override = parse(generated_override(proxy, "yes"))
    assert set(override["services"]) == {"server", "web"}
    server, web = override["services"]["server"], override["services"]["web"]
    assert server["environment"].pop("ETEBASE_BOOTSTRAP_ADMIN_TOKEN") == ""
    assert set(server["environment"]) == {"ETEBASE_OWNER_PASSWORD", "ETEBASE_REGISTRATION_TOKEN"}
    assert all(value.startswith("${" + name + ":?") for name, value in server["environment"].items())
    assert set(server) == {"environment"} | ({"networks"} if proxy else set())
    assert web["image"].startswith("${SILENTSUITE_WEB_IMAGE:?")
    assert web["ports"] == ["127.0.0.1:${WEB_PORT:-3736}:3000"]
    # Never on the network that reaches the database.
    assert web["networks"] == (["web", "proxy"] if proxy else ["web"])
    assert "volumes" not in web and "environment" not in web


def test_the_web_app_is_not_part_of_the_base_compose_file():
    """Installed updaters refuse a release that adds a service a plain "up" starts."""

    assert "web" not in COMPOSE_DOCUMENT["services"]
    assert COMPOSE_SOURCE.splitlines().count("# Web app image: set by the release build") == 1


def test_only_the_optional_backup_worker_gets_the_private_key():
    server, worker = COMPOSE_DOCUMENT["services"]["server"], COMPOSE_DOCUMENT["services"]["cloud-backup"]
    assert worker["profiles"] == ["cloud-backup"]
    assert worker["image"] == MANAGED_IMAGE
    assert "cloud_backup_key:/backup-key" in worker["volumes"]
    assert worker["environment"]["ETEBASE_CLOUD_BACKUP_KEYRING"].startswith("/backup-key/")
    assert "ports" not in worker
    assert not any("backup" in volume for volume in server["volumes"])
    assert "ETEBASE_CLOUD_BACKUP_KEYRING" not in server["environment"]


def test_cloud_backups_are_off_by_default_and_their_setup_is_documented():
    environment = COMPOSE_DOCUMENT["services"]["server"]["environment"]
    assert environment["ETEBASE_CLOUD_BACKUP_ENABLED"] == "${ETEBASE_CLOUD_BACKUP_ENABLED:-false}"
    assert environment["ETEBASE_CLOUD_BACKUP_PUBLIC_KEY"] == "${ETEBASE_CLOUD_BACKUP_PUBLIC_KEY:-}"
    assert environment["ETEBASE_CLOUD_BACKUP_ALLOW_PRIVATE"] == "${ETEBASE_CLOUD_BACKUP_ALLOW_PRIVATE:-false}"
    # The CI job that runs the whole stack takes its setup command from this file.
    setup = [line for line in ENV_EXAMPLE.read_text(encoding="utf-8").splitlines() if "docker compose run" in line]
    assert len(setup) == 1 and "/backup-key/keyring.json" in setup[0]


@pytest.mark.parametrize("service", ["server", "postgres"])
def test_both_services_stay_on_the_internal_network(service):
    assert COMPOSE_DOCUMENT["services"][service]["networks"] == ["silentsuite"]


# ── Effective-configuration check (executed by CI, which has Compose) ──


def test_effective_config_check_uses_the_installer_generated_override():
    source = EFFECTIVE_CHECK.read_text(encoding="utf-8")
    assert "sed -n '/^generated_override() {/,/^}/p' \"$ROOT/self-host/install.sh\"" in source


def test_effective_config_check_asserts_the_compatibility_identities():
    source = EFFECTIVE_CHECK.read_text(encoding="utf-8")
    assert 'config --format json' in source
    for required in (
        '{"server", "postgres"}',
        '{"pgdata", "server_data"}',
        '"silentsuite-server"',
        '"silentsuite-postgres"',
        '("server_data", "/data")',
        '("pgdata", "/var/lib/postgresql/data")',
        '{"silentsuite", "proxy"}',
        '"127.0.0.1"',
        "An unset server image must fail closed",
    ):
        assert required in source, f"effective-config check does not assert {required}"
    # Rendering only: nothing may be pulled, started, pushed, or published.
    for forbidden in ("docker compose up", "docker compose pull", "docker push", "docker pull"):
        assert forbidden not in source, f"the effective-config check must not run {forbidden}"


def test_effective_config_check_uses_only_placeholder_values():
    source = EFFECTIVE_CHECK.read_text(encoding="utf-8")
    assert "placeholder-value-not-a-secret" in source
    assert "sha256:" + "0" * 64 in source


def test_the_guide_uses_the_verified_cross_version_upgrade_procedure():
    """Direct maintenance commands bypass the updater's verification."""

    guide = SELF_HOSTING.read_text(encoding="utf-8")
    upgrade_section = guide.split("## Upgrading to a new version", 1)[1].split("\n## ", 1)[0]
    assert "./update.sh upgrade --version" in upgrade_section
    assert "update.sh upgrade --install-dir" in upgrade_section
    assert "--stage-only" in upgrade_section, "staging a release stays a safe, non-mutating action"
    for unsafe in ("docker volume rm", "docker compose down", "manage.py migrate", "curl -fsSL"):
        assert unsafe not in upgrade_section, f"the upgrade section must not script {unsafe!r}"


def test_the_web_app_override_text_is_frozen():
    """Installed updaters accept only the exact override text of their own release.

    Changing it makes existing web app installations impossible to upgrade.
    """

    digests = {
        proxy: hashlib.sha256(generated_override(proxy, "yes").encode()).hexdigest() for proxy in ("", "npm_proxy")
    }
    assert digests == {
        "": "29e3da2c36f2ff9a2315afbe37ff20e5259ec9e72ddbec42c1c7586e81428d69",
        "npm_proxy": "605074a92bbcc89f2fe42a79b929cc36a5406d4f58d5d59664a2b1230789eed0",
    }
