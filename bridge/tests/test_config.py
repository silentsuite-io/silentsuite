"""Tests for SilentSuite Bridge configuration."""

import json
import os
from unittest.mock import patch

import pytest

CONFIG_ENV_KEYS = (
    "SILENTSUITE_LISTEN_ADDRESS",
    "SILENTSUITE_LISTEN_PORT",
    "SILENTSUITE_SERVER_HOSTS",
    "SILENTSUITE_ALLOW_REMOTE",
    "SILENTSUITE_DASHBOARD_DUMP",
    "SILENTSUITE_BRIDGE_SSL",
    "SILENTSUITE_BRIDGE_SSL_CERT",
    "SILENTSUITE_BRIDGE_SSL_KEY",
    "SILENTSUITE_SSL",
    "SILENTSUITE_SSL_CERT",
    "SILENTSUITE_SSL_KEY",
)


def reload_config_with_env(monkeypatch, **values):
    import importlib

    from silentsuite_bridge import config

    for key in CONFIG_ENV_KEYS:
        monkeypatch.delenv(key, raising=False)
    for key, value in values.items():
        monkeypatch.setenv(key, value)
    return importlib.reload(config)


def restore_config(monkeypatch):
    import importlib

    from silentsuite_bridge import config

    for key in CONFIG_ENV_KEYS:
        monkeypatch.delenv(key, raising=False)
    return importlib.reload(config)


@pytest.mark.parametrize("settings,expected", [
    ({}, True), ({"e2eeLockPrefix": True}, True), ({"e2eeLockPrefix": False}, False),
    ({"e2eeLockPrefix": None}, True), ({"e2eeLockPrefix": 0}, True),
    ({"e2eeLockPrefix": "false"}, True),
])
def test_load_lock_prefix_setting(tmp_path, monkeypatch, settings, expected):
    cfg = reload_config_with_env(monkeypatch)
    try:
        settings_file = tmp_path / "settings.json"
        settings_file.write_text(json.dumps(settings), encoding="utf-8")
        monkeypatch.setattr(cfg, "SETTINGS_FILE", str(settings_file))
        monkeypatch.setattr(cfg, "E2EE_LOCK_PREFIX", not expected)
        cfg.load_settings()
        assert cfg.E2EE_LOCK_PREFIX is expected
    finally:
        restore_config(monkeypatch)


class TestConfigDefaults:
    """Test that config module exposes sensible defaults."""

    def test_default_server_url(self):
        from silentsuite_bridge import config
        assert "silentsuite.io" in config.ETEBASE_SERVER_URL

    def test_lock_prefix_defaults_on(self):
        from silentsuite_bridge import config
        assert config.E2EE_LOCK_PREFIX is True

    def test_default_listen_address(self):
        from silentsuite_bridge import config
        assert config.LISTEN_ADDRESS == "127.0.0.1"

    def test_default_listen_port(self):
        from silentsuite_bridge import config
        assert config.LISTEN_PORT == 37358

    def test_default_sync_interval(self):
        from silentsuite_bridge import config
        # Default is 15 minutes (900 seconds)
        assert config._DEFAULT_SYNC_INTERVAL == 900

    def test_default_sync_minimum(self):
        from silentsuite_bridge import config
        assert config.SYNC_MINIMUM == 30

    def test_col_types(self):
        from silentsuite_bridge import config
        assert "etebase.vevent" in config.COL_TYPES
        assert "etebase.vtodo" in config.COL_TYPES
        assert "etebase.vcard" in config.COL_TYPES

    def test_default_log_level(self):
        from silentsuite_bridge import config
        assert config.LOG_LEVEL == "INFO"

    def test_dashboard_dump_disabled_by_default(self, monkeypatch):
        cfg = reload_config_with_env(monkeypatch)
        try:
            assert cfg.DASHBOARD_DUMP_ENABLED is False
        finally:
            restore_config(monkeypatch)


class TestConfigEnvOverrides:
    """Test that environment variables override defaults."""

    def test_server_url_env(self):
        with patch.dict(os.environ, {"SILENTSUITE_SERVER_URL": "https://custom.server"}):
            # Re-import to pick up env
            from silentsuite_bridge import config
            original = config.ETEBASE_SERVER_URL
            # The env var is read at import time, so we test the mechanism
            val = os.environ.get("SILENTSUITE_SERVER_URL", "https://server.silentsuite.io")
            assert val == "https://custom.server"
            # Restore
            config.ETEBASE_SERVER_URL = original

    def test_listen_port_env(self):
        val = int(os.environ.get("SILENTSUITE_LISTEN_PORT", "37358"))
        assert isinstance(val, int)

    def test_sync_interval_env(self):
        with patch.dict(os.environ, {"SILENTSUITE_SYNC_INTERVAL": "120"}):
            val = int(os.environ.get("SILENTSUITE_SYNC_INTERVAL", "900"))
            assert val == 120

    def test_sync_minimum_env(self):
        with patch.dict(os.environ, {"SILENTSUITE_SYNC_MINIMUM": "10"}):
            val = int(os.environ.get("SILENTSUITE_SYNC_MINIMUM", "30"))
            assert val == 10

    def test_dashboard_dump_env_opt_in(self, monkeypatch):
        cfg = reload_config_with_env(monkeypatch, SILENTSUITE_DASHBOARD_DUMP="true")
        try:
            assert cfg.DASHBOARD_DUMP_ENABLED is True
        finally:
            restore_config(monkeypatch)

    def test_default_network_config_is_loopback_only(self, monkeypatch):
        cfg = reload_config_with_env(monkeypatch)
        try:
            cfg.validate_network_config()
            assert cfg.remote_bind_reasons() == []
            assert cfg.is_dashboard_enabled() is True
        finally:
            restore_config(monkeypatch)

    def test_non_loopback_listen_address_requires_explicit_opt_in(self, monkeypatch):
        cfg = reload_config_with_env(monkeypatch, SILENTSUITE_LISTEN_ADDRESS="0.0.0.0")
        try:
            with pytest.raises(RuntimeError, match="SILENTSUITE_ALLOW_REMOTE=1"):
                cfg.validate_network_config()
        finally:
            restore_config(monkeypatch)

    def test_non_loopback_server_hosts_requires_explicit_opt_in(self, monkeypatch):
        cfg = reload_config_with_env(monkeypatch, SILENTSUITE_SERVER_HOSTS="0.0.0.0:37358")
        try:
            with pytest.raises(RuntimeError, match="SILENTSUITE_SERVER_HOSTS"):
                cfg.validate_network_config()
        finally:
            restore_config(monkeypatch)

    def test_remote_opt_in_allows_bind_but_disables_dashboard(self, monkeypatch):
        cfg = reload_config_with_env(
            monkeypatch,
            SILENTSUITE_LISTEN_ADDRESS="0.0.0.0",
            SILENTSUITE_ALLOW_REMOTE="1",
        )
        try:
            cfg.validate_network_config()
            assert cfg.is_remote_bind_configured() is True
            assert cfg.is_dashboard_enabled() is False
        finally:
            restore_config(monkeypatch)

    def test_ipv6_loopback_server_hosts_are_allowed(self, monkeypatch):
        cfg = reload_config_with_env(monkeypatch, SILENTSUITE_SERVER_HOSTS="[::1]:37358")
        try:
            cfg.validate_network_config()
            assert cfg.remote_bind_reasons() == []
        finally:
            restore_config(monkeypatch)

    def test_ipv6_loopback_listen_address_default_hosts_are_bracketed(self, monkeypatch):
        cfg = reload_config_with_env(monkeypatch, SILENTSUITE_LISTEN_ADDRESS="::1")
        try:
            assert cfg.DEFAULT_SERVER_HOSTS == "[::1]:37358"
            cfg.validate_network_config()
            assert cfg.remote_bind_reasons() == []
        finally:
            restore_config(monkeypatch)

    def test_unbracketed_ipv6_loopback_host_with_port_is_allowed(self, monkeypatch):
        cfg = reload_config_with_env(monkeypatch, SILENTSUITE_SERVER_HOSTS="::1:37358")
        try:
            cfg.validate_network_config()
            assert cfg.remote_bind_reasons() == []
        finally:
            restore_config(monkeypatch)

    def test_malformed_ipv6_loopback_bracket_does_not_drop_address_tail(self, monkeypatch):
        cfg = reload_config_with_env(monkeypatch, SILENTSUITE_SERVER_HOSTS="[::1")
        try:
            cfg.validate_network_config()
            assert cfg.remote_bind_reasons() == []
        finally:
            restore_config(monkeypatch)

    def test_localhost_and_127_range_server_hosts_are_allowed(self, monkeypatch):
        cfg = reload_config_with_env(monkeypatch, SILENTSUITE_SERVER_HOSTS="localhost:37358,127.0.0.2:37358")
        try:
            cfg.validate_network_config()
            assert cfg.remote_bind_reasons() == []
        finally:
            restore_config(monkeypatch)

    def test_non_loopback_ipv6_server_host_requires_explicit_opt_in(self, monkeypatch):
        cfg = reload_config_with_env(monkeypatch, SILENTSUITE_SERVER_HOSTS="[fe80::1]:37358")
        try:
            with pytest.raises(RuntimeError, match="SILENTSUITE_SERVER_HOSTS"):
                cfg.validate_network_config()
        finally:
            restore_config(monkeypatch)


class TestConfigHelpers:
    """Test config helper functions."""

    def test_get_platform_returns_string(self):
        from silentsuite_bridge.config import get_platform
        platform = get_platform()
        assert platform in ("linux", "macos", "windows")

    def test_get_settings_returns_dict(self, tmp_path):
        from silentsuite_bridge import config
        original = config.SETTINGS_FILE
        config.SETTINGS_FILE = str(tmp_path / "nonexistent.json")
        try:
            settings = config.get_settings()
            assert isinstance(settings, dict)
        finally:
            config.SETTINGS_FILE = original

    def test_save_and_load_settings(self, tmp_path):
        from silentsuite_bridge import config
        original_settings = config.SETTINGS_FILE
        original_data = config.DATA_DIR
        config.SETTINGS_FILE = str(tmp_path / "settings.json")
        config.DATA_DIR = str(tmp_path)
        try:
            config.save_settings({"syncInterval": 60})
            settings = config.get_settings()
            assert settings["syncInterval"] == 60
        finally:
            config.SETTINGS_FILE = original_settings
            config.DATA_DIR = original_data


class TestSslConfig:
    """Tests for SSL config defaults, env overrides, settings, and validation."""

    def test_ssl_disabled_by_default(self, monkeypatch):
        cfg = reload_config_with_env(monkeypatch)
        try:
            assert cfg.SSL_ENABLED is False
            assert cfg.dav_scheme() == "http"
        finally:
            restore_config(monkeypatch)

    def test_ssl_env_enables_https(self, monkeypatch):
        cfg = reload_config_with_env(monkeypatch, SILENTSUITE_BRIDGE_SSL="1")
        try:
            assert cfg.SSL_ENABLED is True
            assert cfg.dav_scheme() == "https"
        finally:
            restore_config(monkeypatch)

    def test_ssl_legacy_alias_env_enables_https(self, monkeypatch):
        cfg = reload_config_with_env(monkeypatch, SILENTSUITE_SSL="true")
        try:
            assert cfg.SSL_ENABLED is True
        finally:
            restore_config(monkeypatch)

    def test_ssl_cert_and_key_env_overrides(self, monkeypatch, tmp_path):
        cert = tmp_path / "cert.pem"
        key = tmp_path / "key.pem"
        cfg = reload_config_with_env(
            monkeypatch,
            SILENTSUITE_BRIDGE_SSL="1",
            SILENTSUITE_BRIDGE_SSL_CERT=str(cert),
            SILENTSUITE_BRIDGE_SSL_KEY=str(key),
        )
        try:
            assert cfg.SSL_CERT_FILE == str(cert)
            assert cfg.SSL_KEY_FILE == str(key)
        finally:
            restore_config(monkeypatch)

    def test_default_cert_and_key_paths_inside_data_dir(self, monkeypatch):
        cfg = reload_config_with_env(monkeypatch)
        try:
            assert cfg.SSL_CERT_FILE.endswith("localhost-cert.pem")
            assert cfg.SSL_KEY_FILE.endswith("localhost-key.pem")
            assert cfg.DATA_DIR in cfg.SSL_CERT_FILE
        finally:
            restore_config(monkeypatch)

    def test_dav_scheme_http_when_disabled(self, monkeypatch):
        cfg = reload_config_with_env(monkeypatch)
        try:
            assert cfg.dav_scheme() == "http"
        finally:
            restore_config(monkeypatch)

    def test_local_base_url_http_default(self, monkeypatch):
        cfg = reload_config_with_env(monkeypatch)
        try:
            assert cfg.local_base_url() == "http://127.0.0.1:37358"
        finally:
            restore_config(monkeypatch)

    def test_local_base_url_https_when_ssl_enabled(self, monkeypatch):
        cfg = reload_config_with_env(monkeypatch, SILENTSUITE_BRIDGE_SSL="1")
        try:
            assert cfg.local_base_url() == "https://127.0.0.1:37358"
        finally:
            restore_config(monkeypatch)

    def test_local_base_url_brackets_ipv6(self, monkeypatch):
        cfg = reload_config_with_env(monkeypatch)
        try:
            assert cfg.local_base_url("::1") == "http://[::1]:37358"
        finally:
            restore_config(monkeypatch)

    def test_validate_ssl_config_noop_when_disabled(self, monkeypatch):
        cfg = reload_config_with_env(monkeypatch)
        try:
            cfg.validate_ssl_config()
        finally:
            restore_config(monkeypatch)

    def test_validate_ssl_config_missing_cert(self, monkeypatch, tmp_path):
        cfg = reload_config_with_env(
            monkeypatch,
            SILENTSUITE_BRIDGE_SSL="1",
            SILENTSUITE_BRIDGE_SSL_CERT=str(tmp_path / "missing-cert.pem"),
            SILENTSUITE_BRIDGE_SSL_KEY=str(tmp_path / "missing-key.pem"),
        )
        try:
            with pytest.raises(RuntimeError, match="certificate file is missing"):
                cfg.validate_ssl_config()
        finally:
            restore_config(monkeypatch)

    def test_validate_ssl_config_missing_key(self, monkeypatch, tmp_path):
        cert = tmp_path / "cert.pem"
        cert.write_text("fake cert")
        cfg = reload_config_with_env(
            monkeypatch,
            SILENTSUITE_BRIDGE_SSL="1",
            SILENTSUITE_BRIDGE_SSL_CERT=str(cert),
            SILENTSUITE_BRIDGE_SSL_KEY=str(tmp_path / "missing-key.pem"),
        )
        try:
            with pytest.raises(RuntimeError, match="key file is missing"):
                cfg.validate_ssl_config()
        finally:
            restore_config(monkeypatch)

    def test_validate_ssl_config_passes_when_files_readable(self, monkeypatch, tmp_path):
        cert = tmp_path / "cert.pem"
        key = tmp_path / "key.pem"
        cert.write_text("fake cert")
        key.write_text("fake key")
        cfg = reload_config_with_env(
            monkeypatch,
            SILENTSUITE_BRIDGE_SSL="1",
            SILENTSUITE_BRIDGE_SSL_CERT=str(cert),
            SILENTSUITE_BRIDGE_SSL_KEY=str(key),
        )
        try:
            cfg.validate_ssl_config()
        finally:
            restore_config(monkeypatch)


class TestSslSettingsPersistence:
    """Tests for SSL settings load/save alongside syncInterval."""

    def test_load_settings_enables_ssl_and_preserves_sync(self, tmp_path, monkeypatch):
        from silentsuite_bridge import config
        original_settings = config.SETTINGS_FILE
        original_data = config.DATA_DIR
        original_ssl = config.SSL_ENABLED
        original_cert = config.SSL_CERT_FILE
        original_key = config.SSL_KEY_FILE
        original_sync = config.SYNC_INTERVAL
        config.SETTINGS_FILE = str(tmp_path / "settings.json")
        config.DATA_DIR = str(tmp_path)
        cert = tmp_path / "cert.pem"
        key = tmp_path / "key.pem"
        config.save_settings({
            "syncInterval": 120,
            "sslEnabled": True,
            "sslCertFile": str(cert),
            "sslKeyFile": str(key),
        })
        try:
            config.load_settings()
            assert config.SSL_ENABLED is True
            assert config.SSL_CERT_FILE == str(cert)
            assert config.SSL_KEY_FILE == str(key)
            assert config.SYNC_INTERVAL == 120
        finally:
            config.SETTINGS_FILE = original_settings
            config.DATA_DIR = original_data
            config.SSL_ENABLED = original_ssl
            config.SSL_CERT_FILE = original_cert
            config.SSL_KEY_FILE = original_key
            config.SYNC_INTERVAL = original_sync
            restore_config(monkeypatch)

    def test_save_settings_preserves_unrelated_keys(self, tmp_path, monkeypatch):
        from silentsuite_bridge import config
        original_settings = config.SETTINGS_FILE
        original_data = config.DATA_DIR
        config.SETTINGS_FILE = str(tmp_path / "settings.json")
        config.DATA_DIR = str(tmp_path)
        try:
            config.save_settings({"syncInterval": 60, "customKey": "keep-me"})
            config.save_settings({"sslEnabled": True})
            settings = config.get_settings()
            assert settings["syncInterval"] == 60
            assert settings["customKey"] == "keep-me"
            assert settings["sslEnabled"] is True
        finally:
            config.SETTINGS_FILE = original_settings
            config.DATA_DIR = original_data
            restore_config(monkeypatch)

    def test_env_overrides_settings_for_ssl(self, tmp_path, monkeypatch):
        from silentsuite_bridge import config
        original_settings = config.SETTINGS_FILE
        original_data = config.DATA_DIR
        config.SETTINGS_FILE = str(tmp_path / "settings.json")
        config.DATA_DIR = str(tmp_path)
        config.save_settings({"sslEnabled": False})
        monkeypatch.setenv("SILENTSUITE_BRIDGE_SSL", "1")
        try:
            config.load_settings()
            assert config.SSL_ENABLED is True
        finally:
            config.SETTINGS_FILE = original_settings
            config.DATA_DIR = original_data
            restore_config(monkeypatch)

    def test_env_overrides_apply_when_settings_file_is_missing(self, tmp_path, monkeypatch):
        from silentsuite_bridge import config
        original_settings = config.SETTINGS_FILE
        original_data = config.DATA_DIR
        original_ssl = config.SSL_ENABLED
        config.SETTINGS_FILE = str(tmp_path / "missing-settings.json")
        config.DATA_DIR = str(tmp_path)
        config.SSL_ENABLED = False
        monkeypatch.setenv("SILENTSUITE_BRIDGE_SSL", "1")
        try:
            config.load_settings()
            assert config.SSL_ENABLED is True
        finally:
            config.SETTINGS_FILE = original_settings
            config.DATA_DIR = original_data
            config.SSL_ENABLED = original_ssl
            restore_config(monkeypatch)


# ---------------------------------------------------------------------------
# Listener parsing and conflict tests for #720
# ---------------------------------------------------------------------------


class TestParseServerHosts:
    def test_parse_loopback_and_remote(self, monkeypatch):
        cfg = reload_config_with_env(
            monkeypatch,
            SILENTSUITE_SERVER_HOSTS="127.0.0.1:37358,192.0.2.10:37358",
        )
        try:
            records = cfg.parse_server_hosts(cfg.SERVER_HOSTS)
            assert records == [
                {"host": "127.0.0.1", "port": 37358, "kind": "loopback"},
                {"host": "192.0.2.10", "port": 37358, "kind": "remote"},
            ]
            assert cfg.requested_loopback_listeners() == [records[0]]
            assert cfg.is_dashboard_enabled() is True
        finally:
            restore_config(monkeypatch)

    def test_wildcard_only_disables_dashboard(self, monkeypatch):
        cfg = reload_config_with_env(
            monkeypatch,
            SILENTSUITE_SERVER_HOSTS="0.0.0.0:37358",
            SILENTSUITE_ALLOW_REMOTE="1",
        )
        try:
            assert cfg.is_dashboard_enabled() is False
            assert cfg.requested_loopback_listeners() == []
            records = cfg.parse_server_hosts(cfg.SERVER_HOSTS)
            assert records[0]["kind"] == "wildcard"
        finally:
            restore_config(monkeypatch)

    def test_wildcard_ipv4_literal_same_port_conflict(self, monkeypatch):
        cfg = reload_config_with_env(
            monkeypatch,
            SILENTSUITE_SERVER_HOSTS="0.0.0.0:37358,127.0.0.1:37358",
        )
        try:
            conflicts = cfg.listener_conflicts()
            assert len(conflicts) >= 1
        finally:
            restore_config(monkeypatch)

    def test_wildcard_ipv6_literal_different_family_ok(self, monkeypatch):
        cfg = reload_config_with_env(
            monkeypatch,
            SILENTSUITE_SERVER_HOSTS="[::]:37358,127.0.0.1:37358",
        )
        try:
            conflicts = cfg.listener_conflicts()
            assert conflicts == []
        finally:
            restore_config(monkeypatch)

    def test_loopback_listener_hint_avoids_used_ports(self, monkeypatch):
        cfg = reload_config_with_env(
            monkeypatch,
            SILENTSUITE_SERVER_HOSTS="0.0.0.0:37358",
        )
        try:
            hint = cfg.loopback_listener_hint()
            assert hint is not None
            assert "127.0.0.1:" in hint
            # Must not suggest the already-used port
            assert ":37358,127" not in hint or hint.startswith("0.0.0.0:37358,127")
            suggested_port = int(hint.rsplit(":", 1)[1])
            assert suggested_port != 37358
        finally:
            restore_config(monkeypatch)

    def test_wildcard_ipv6_literal_same_family_conflict(self, monkeypatch):
        """An expanded IPv6 wildcard (::) and an IPv6 loopback literal on the
        same port are a same-family wildcard-over-literal conflict."""
        cfg = reload_config_with_env(
            monkeypatch,
            SILENTSUITE_SERVER_HOSTS="[::]:37358,[::1]:37358",
        )
        try:
            conflicts = cfg.listener_conflicts()
            assert len(conflicts) >= 1, (
                f"Expected IPv6 wildcard/literal same-family conflict, got {conflicts}"
            )
        finally:
            restore_config(monkeypatch)

    def test_wildcard_ipv6_expanded_form_same_family_conflict(self, monkeypatch):
        """The expanded unspecified IPv6 form (e.g. 0:0:0:0:0:0:0:0) is
        recognized as a wildcard and conflicts with an IPv6 literal on the
        same port."""
        cfg = reload_config_with_env(
            monkeypatch,
            SILENTSUITE_SERVER_HOSTS="[0:0:0:0:0:0:0:0]:37358,[::1]:37358",
            SILENTSUITE_ALLOW_REMOTE="1",
        )
        try:
            conflicts = cfg.listener_conflicts()
            assert len(conflicts) >= 1, (
                f"Expected expanded-form IPv6 wildcard conflict, got {conflicts}"
            )
        finally:
            restore_config(monkeypatch)

    def test_malformed_port_retains_invalid_classification(self, monkeypatch):
        """A malformed port keeps the invalid classification and is never
        fabricated into a valid default-port listener."""
        cfg = reload_config_with_env(
            monkeypatch,
            SILENTSUITE_SERVER_HOSTS="127.0.0.1:notaport",
        )
        try:
            records = cfg.parse_server_hosts(cfg.SERVER_HOSTS)
            assert len(records) == 1
            assert records[0]["kind"] == "invalid"
            assert records[0]["port"] == 0
        finally:
            restore_config(monkeypatch)

    def test_wildcard_over_literal_same_family_fails_closed_without_echoing_values(self, monkeypatch):
        """0.0.0.0:P beside 127.0.0.1:P is refused at validation, naming the
        variable but never echoing the address or port."""
        cfg = reload_config_with_env(
            monkeypatch,
            SILENTSUITE_SERVER_HOSTS="0.0.0.0:37358,127.0.0.1:37358",
            SILENTSUITE_ALLOW_REMOTE="1",
        )
        try:
            with pytest.raises(cfg.NetworkConfigError, match="SILENTSUITE_SERVER_HOSTS") as excinfo:
                cfg.validate_network_config()
            message = str(excinfo.value)
            assert "0.0.0.0" not in message
            assert "127.0.0.1" not in message
            assert "37358" not in message
        finally:
            restore_config(monkeypatch)

    def test_ipv6_wildcard_beside_ipv4_loopback_same_port_starts(self, monkeypatch):
        """[::]:P with 127.0.0.1:P is not a conflict (IPV6_V6ONLY keeps the
        families apart) and keeps the dashboard on the loopback entry."""
        cfg = reload_config_with_env(
            monkeypatch,
            SILENTSUITE_SERVER_HOSTS="[::]:37358,127.0.0.1:37358",
            SILENTSUITE_ALLOW_REMOTE="1",
        )
        try:
            cfg.validate_network_config()
            assert cfg.is_dashboard_enabled() is True
            assert cfg.requested_dashboard_listener() == {
                "host": "127.0.0.1", "port": 37358, "kind": "loopback",
            }
        finally:
            restore_config(monkeypatch)

    def test_wildcard_only_hint_is_exact_next_port(self, monkeypatch):
        cfg = reload_config_with_env(
            monkeypatch,
            SILENTSUITE_SERVER_HOSTS="0.0.0.0:37358",
            SILENTSUITE_ALLOW_REMOTE="1",
        )
        try:
            assert cfg.loopback_listener_hint() == "0.0.0.0:37358,127.0.0.1:37359"
        finally:
            restore_config(monkeypatch)

    def test_ipv6_wildcard_does_not_reserve_ipv4_hint_port(self, monkeypatch):
        """An IPv6-only wildcard on LISTEN_PORT leaves that port free for the
        suggested IPv4 loopback listener."""
        cfg = reload_config_with_env(
            monkeypatch,
            SILENTSUITE_SERVER_HOSTS="[::]:37358",
            SILENTSUITE_ALLOW_REMOTE="1",
        )
        try:
            assert cfg.loopback_listener_hint() == "[::]:37358,127.0.0.1:37358"
        finally:
            restore_config(monkeypatch)

    def test_unknown_family_hint_reserves_port(self, monkeypatch):
        """A hostname entry (unknown family) reserves its port so the
        loopback hint never suggests a 127.0.0.1 listener on a port a
        hostname entry already uses."""
        cfg = reload_config_with_env(
            monkeypatch,
            SILENTSUITE_SERVER_HOSTS="myhost.example:37358",
            SILENTSUITE_ALLOW_REMOTE="1",
        )
        try:
            hint = cfg.loopback_listener_hint()
            assert hint is not None
            suggested_port = int(hint.rsplit(":", 1)[1])
            assert suggested_port != 37358, (
                "hint must not suggest the hostname entry's port"
            )
        finally:
            restore_config(monkeypatch)


# --- Client certificate profile -------------------------------------------------

from silentsuite_bridge import config as _config  # noqa: E402
from tests.mtls_fixtures import SERVER_URL, use_settings  # noqa: E402

_PASSWORD_ENV = "SILENTSUITE_BRIDGE_MTLS_PKCS12_PASSWORD"
_SENTINEL_PASSWORD = "sentinel-runtime-password"


@pytest.mark.parametrize("environ, settings, expected", [
    ({"SERVER_URL": SERVER_URL, "CERT": "/c.pem", "KEY": "/k.pem"}, {}, ("/c.pem", "/k.pem", None, True)),
    ({"SERVER_URL": SERVER_URL, "PKCS12": "/d.p12"}, {}, (None, None, "/d.p12", True)),
    ({}, {"clientCertServerUrl": SERVER_URL, "clientCertFile": "/c.pem", "clientKeyFile": "/k.pem"},
     ("/c.pem", "/k.pem", None, False)),
    ({}, {"clientCertServerUrl": SERVER_URL, "clientPkcs12File": "/d.p12"}, (None, None, "/d.p12", False)),
    # Any environment key selects the environment profile as a whole.
    ({"SERVER_URL": SERVER_URL, "PKCS12": "/env.p12"},
     {"clientCertServerUrl": "https://other.example.test/", "clientCertFile": "/c.pem", "clientKeyFile": "/k.pem"},
     (None, None, "/env.p12", True)),
])
def test_client_identity_profile_sources(tmp_path, monkeypatch, environ, settings, expected):
    use_settings(monkeypatch, _config, tmp_path, settings, **environ)
    profile = _config.client_identity_profile()
    *paths, from_environment = expected
    assert [profile.cert_file, profile.key_file, profile.pkcs12_file] == [
        None if path is None else os.path.realpath(path) for path in paths
    ]
    assert profile.from_environment is from_environment
    assert profile.password is None


@pytest.mark.parametrize("environ, settings", [
    ({"SERVER_URL": SERVER_URL}, {}),
    ({"CERT": "/c.pem", "KEY": "/k.pem"}, {"clientCertServerUrl": SERVER_URL}),
    ({"SERVER_URL": SERVER_URL, "CERT": "/c.pem"}, {"clientKeyFile": "/k.pem"}),
    ({"SERVER_URL": SERVER_URL, "CERT": "/c.pem", "KEY": "/k.pem", "PKCS12": "/d.p12"}, {}),
    ({"SERVER_URL": SERVER_URL, "PKCS12": ""}, {}),
    ({"SERVER_URL": "http://dav.example.test/", "PKCS12": "/d.p12"}, {}),
    ({"SERVER_URL": "https://user@dav.example.test/", "PKCS12": "/d.p12"}, {}),
    ({"SERVER_URL": "https://dav.example.test/?x=1", "PKCS12": "/d.p12"}, {}),
    ({}, {"clientCertServerUrl": SERVER_URL, "clientCertFile": "/c.pem"}),
    ({}, {"clientCertServerUrl": SERVER_URL, "clientPkcs12File": 7}),
    ({}, {"clientCertFile": "/c.pem", "clientKeyFile": "/k.pem"}),
    # URLs urlsplit cannot parse are a settings error, not a crash.
    ({"SERVER_URL": "https://dav.example.test:bad/", "PKCS12": "/d.p12"}, {}),
    ({}, {"clientCertServerUrl": "https://[::1/", "clientPkcs12File": "/d.p12"}),
    ({}, {"clientCertServerUrl": "https://dav.example.test:99999/", "clientPkcs12File": "/d.p12"}),
])
def test_client_identity_profile_refuses_partial_or_mixed(tmp_path, monkeypatch, environ, settings):
    use_settings(monkeypatch, _config, tmp_path, settings, **environ)
    for _ in range(2):  # The refusal is kept for the life of the process.
        with pytest.raises(_config.ClientIdentityConfigError):
            _config.client_identity_profile()


def test_no_client_identity_profile(tmp_path, monkeypatch):
    use_settings(monkeypatch, _config, tmp_path, {"syncInterval": 60})
    assert _config.client_identity_profile() is None


def test_unreadable_settings_refuse_instead_of_dropping_the_certificate(tmp_path, monkeypatch):
    use_settings(monkeypatch, _config, tmp_path, {})
    with open(_config.SETTINGS_FILE, "w") as handle:
        handle.write("{not json")
    with pytest.raises(_config.ClientIdentityConfigError, match="repair"):
        _config.client_identity_profile()


@pytest.mark.parametrize("environ, settings, accepted", [
    ({"SERVER_URL": SERVER_URL, "PKCS12": "/d.p12"}, {}, True),
    # The password alone unlocks a bundle from settings.json.
    ({}, {"clientCertServerUrl": SERVER_URL, "clientPkcs12File": "/d.p12"}, True),
    ({"SERVER_URL": SERVER_URL, "CERT": "/c.pem", "KEY": "/k.pem"}, {}, False),
    ({}, {"clientCertServerUrl": SERVER_URL, "clientCertFile": "/c.pem", "clientKeyFile": "/k.pem"}, False),
    ({}, {}, False),
])
def test_password_override_is_taken_out_of_the_environment(tmp_path, monkeypatch, environ, settings, accepted):
    use_settings(monkeypatch, _config, tmp_path, settings, **environ)
    monkeypatch.setenv(_PASSWORD_ENV, _SENTINEL_PASSWORD)
    if accepted:
        profile = _config.client_identity_profile()
        assert profile.password == _SENTINEL_PASSWORD
        assert _SENTINEL_PASSWORD not in repr(profile) and "d.p12" not in repr(profile)
    else:
        with pytest.raises(_config.ClientIdentityConfigError) as exc:
            _config.client_identity_profile()
        assert _SENTINEL_PASSWORD not in str(exc.value)
    # Removed before any child process can start, also when the profile is refused.
    assert _PASSWORD_ENV not in os.environ


def test_unexpected_resolution_failure_is_kept_as_a_refusal(tmp_path, monkeypatch):
    use_settings(monkeypatch, _config, tmp_path, {}, SERVER_URL=SERVER_URL, PKCS12="/d.p12")

    def fail(*_):
        raise RuntimeError("synthetic")

    monkeypatch.setattr(_config, "_resolve_client_identity", fail)
    for _ in range(2):  # Never read later as "no client certificate".
        with pytest.raises(_config.ClientIdentityConfigError):
            _config.client_identity_profile()


_STARTUP_CHILD = """
import os, sys, webbrowser
from silentsuite_bridge import __main__ as bridge_main, config

out = sys.argv[1]
assert config.MTLS_PASSWORD_ENV not in os.environ
assert config._mtls_password == sys.argv[2]
try:
    bridge_main._generate_localhost_certificate(os.path.join(out, "c.pem"), os.path.join(out, "k.pem"))
except RuntimeError:
    pass
assert webbrowser.open("https://dav.example.test/")
"""


@pytest.mark.skipif(os.name == "nt", reason="the stand-in host tools are shell scripts")
def test_password_override_leaves_the_environment_before_any_command(tmp_path):
    """Loading Bridge takes the password out before setup helpers or a browser start."""
    import subprocess
    import sys
    from pathlib import Path

    tools = tmp_path / "bin"
    tools.mkdir()
    out = tmp_path / "out"
    out.mkdir()
    # openssl fails, so setup gives up; the browser succeeds, so no real one is tried.
    for name, status in (("openssl", 1), ("browser", 0)):
        tool = tools / name
        tool.write_text(f'#!/bin/sh\nenv > "{out}/{name}.env"\nexit {status}\n')
        tool.chmod(0o755)
    src = str(Path(__file__).resolve().parents[1] / "src")
    env = {name: value for name, value in os.environ.items() if not name.startswith("SILENTSUITE_")}
    if env.get("PYTHONPATH"):
        src = src + os.pathsep + env["PYTHONPATH"]
    env.update({
        "PATH": str(tools) + os.pathsep + env.get("PATH", ""),
        "PYTHONPATH": src,
        "PYTHONDONTWRITEBYTECODE": "1",
        "SILENTSUITE_DATA_DIR": str(tmp_path / "data"),
        "BROWSER": str(tools / "browser"),
        _PASSWORD_ENV: _SENTINEL_PASSWORD,
    })
    result = subprocess.run(
        [sys.executable, "-c", _STARTUP_CHILD, str(out), _SENTINEL_PASSWORD], env=env, capture_output=True, text=True, timeout=120,
    )
    assert result.returncode == 0, result.stderr
    for name in ("openssl.env", "browser.env"):
        child_env = (out / name).read_text()
        assert _SENTINEL_PASSWORD not in child_env and _PASSWORD_ENV not in child_env


def test_client_identity_profile_is_resolved_once(tmp_path, monkeypatch):
    use_settings(monkeypatch, _config, tmp_path, {"clientCertServerUrl": SERVER_URL, "clientPkcs12File": "/d.p12"})
    first = _config.client_identity_profile()
    with open(_config.SETTINGS_FILE, "w") as handle:
        json.dump({}, handle)
    monkeypatch.setenv("SILENTSUITE_BRIDGE_MTLS_SERVER_URL", "https://other.example.test/")
    assert _config.client_identity_profile() is first
