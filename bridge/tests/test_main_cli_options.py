"""CLI tests: unknown options are refused instead of starting the bridge."""

import inspect
import re
import sys

import pytest

from silentsuite_bridge import __main__ as bridge_main
from silentsuite_bridge import windows_background

KNOWN = bridge_main._FLAG_OPTIONS | bridge_main._VALUE_OPTIONS


def _run_main(argv, monkeypatch):
    monkeypatch.setattr(sys, "argv", ["silentsuite-bridge", *argv])

    def _no_start(*_args, **_kwargs):
        raise AssertionError("an unknown option must not start the bridge")

    monkeypatch.setattr(bridge_main, "configure_logging", _no_start)
    monkeypatch.setattr(bridge_main, "run_server", _no_start)
    with pytest.raises(SystemExit) as exc:
        bridge_main.main()
    return exc.value.code


@pytest.mark.parametrize(
    "argv, shown",
    [
        (["--foo"], "--foo"),
        (["--lgout"], "--lgout"),
        (["--no-tray", "--lgout", "alice@example.com"], "--lgout"),
        (["--server=https://example.test"], "--server"),
        (["--server", "https://example.test", "--foo"], "--foo"),
        (["--logout", "--foo"], "--foo"),
        (["login"], "login"),
        (["-x"], "-x"),
    ],
)
def test_unknown_option_exits_2_without_starting(argv, shown, monkeypatch, capsys):
    code = _run_main(argv, monkeypatch)

    captured = capsys.readouterr()
    assert code == 2
    assert captured.err == f"Unknown option {shown}. Run silentsuite-bridge --help.\n"
    assert captured.out == ""


@pytest.mark.parametrize(
    "argv",
    [
        [],
        *[[flag] for flag in sorted(bridge_main._FLAG_OPTIONS)],
        ["--server", "https://example.test"],
        ["--server", "https://example.test", "--login"],
        ["--logout", "alice@example.com"],
        ["--remove-account", "alice@example.com"],
        ["--setup-macos-apple-accounts", "--dns-san", "bridge.local",
         "--ip-san", "192.0.2.10", "--replace-existing"],
        # Missing values stay with each option's own error message.
        ["--logout"],
        ["--server"],
        # Installer, service and Run-entry shapes.
        ["--no-tray"],
        ["--background"],
        windows_background.child_argv([], argv=["silentsuite-bridge", "--background", "--no-tray"]),
        windows_background.child_argv([], argv=["silentsuite-bridge", "--server", "https://dav.example", "--background"]),
        # Arguments the OS or a frozen runtime may add.
        ["-psn_0_12345"],
        ["--multiprocessing-fork", "parent_pid=1", "pipe_handle=2"],
    ],
)
def test_accepted_arguments(argv):
    assert bridge_main._unknown_option(argv) is None


def test_every_option_main_reads_is_known():
    literals = set(re.findall(r'"(--?[a-z][a-z-]*)"', inspect.getsource(bridge_main.main)))
    literals |= {windows_background.BACKGROUND_FLAG, windows_background.CHILD_FLAG}

    assert literals - KNOWN == set()


def test_every_option_in_help_is_known(monkeypatch, capsys):
    monkeypatch.setattr(sys, "argv", ["silentsuite-bridge", "--help"])
    with pytest.raises(SystemExit):
        bridge_main.main()

    shown = set(re.findall(r"(?<![\w-])--[a-z][a-z-]*", capsys.readouterr().out))
    assert shown
    assert shown - KNOWN == set()


# --- Client certificate password commands and startup reconciliation -----------

import hashlib  # noqa: E402
import json  # noqa: E402

from silentsuite_bridge import config, etebase_transport, external_host_store  # noqa: E402
from tests import mtls_fixtures  # noqa: E402
from tests.mtls_fixtures import SERVER_URL, MemoryKeyring, use_settings, write_pem, write_pkcs12  # noqa: E402


@pytest.fixture
def keyring(monkeypatch):
    backend = MemoryKeyring()
    monkeypatch.setattr(external_host_store, "_native_backend", lambda: backend)
    return backend


def _password_command(flag, monkeypatch, password=None):
    monkeypatch.setattr(sys, "argv", ["silentsuite-bridge", flag])
    asked = []

    def getpass(prompt):
        asked.append(prompt)
        return password

    monkeypatch.setattr("getpass.getpass", getpass)
    with pytest.raises(SystemExit) as exc:
        bridge_main.main()
    return exc.value.code, asked


def _saved(keyring):
    return [json.loads(value) for value in keyring.items.values()]


def test_save_checks_the_bundle_before_saving(tmp_path, monkeypatch, keyring, capsys):
    bundle = write_pkcs12(tmp_path)
    use_settings(monkeypatch, config, tmp_path, {"clientCertServerUrl": SERVER_URL, "clientPkcs12File": str(bundle)})
    code, asked = _password_command("--save-client-certificate-password", monkeypatch, "wrong-password")
    assert code == 1 and asked == ["PKCS#12 password: "] and keyring.items == {}
    assert "wrong-password" not in capsys.readouterr().err
    mtls_fixtures.reset_profile(monkeypatch, config)
    code, _ = _password_command("--save-client-certificate-password", monkeypatch, mtls_fixtures.PKCS12_PASSWORD)
    assert code == 0
    assert _saved(keyring) == [{
        "server": ["dav.example.test", 8443, "/sync"],
        "bundle": hashlib.sha256(bundle.read_bytes()).hexdigest(),
        "password": mtls_fixtures.PKCS12_PASSWORD,
    }]
    assert mtls_fixtures.PKCS12_PASSWORD not in (tmp_path / "data" / "settings.json").read_text()


def test_save_needs_a_configured_bundle(tmp_path, monkeypatch, keyring):
    cert, key = write_pem(tmp_path)
    use_settings(monkeypatch, config, tmp_path, {}, SERVER_URL=SERVER_URL, CERT=str(cert), KEY=str(key))
    code, asked = _password_command("--save-client-certificate-password", monkeypatch, "x")
    assert code == 1 and not asked and keyring.calls == 0


@pytest.mark.parametrize("argv", [
    ["--save-client-certificate-password", "secret"],
    ["--forget-client-certificate-password", "--no-tray"],
])
def test_password_commands_run_alone_and_take_no_secret_argument(argv, monkeypatch, keyring):
    monkeypatch.setattr(sys, "argv", ["silentsuite-bridge", *argv])
    with pytest.raises(SystemExit) as exc:
        bridge_main.main()
    assert exc.value.code == 2 and keyring.calls == 0


def test_forget_works_after_settings_and_bundle_are_gone(tmp_path, monkeypatch, keyring):
    bundle = write_pkcs12(tmp_path)
    use_settings(monkeypatch, config, tmp_path, {"clientCertServerUrl": SERVER_URL, "clientPkcs12File": str(bundle)})
    _password_command("--save-client-certificate-password", monkeypatch, mtls_fixtures.PKCS12_PASSWORD)
    assert keyring.items
    bundle.unlink()
    with open(config.SETTINGS_FILE, "w") as handle:
        handle.write("{damaged")
    mtls_fixtures.reset_profile(monkeypatch, config)
    keyring.fail_delete = True
    code, _ = _password_command("--forget-client-certificate-password", monkeypatch)
    assert code == 1 and (tmp_path / "data" / ".mtls-removal-pending").exists()
    keyring.fail_delete = False
    code, _ = _password_command("--forget-client-certificate-password", monkeypatch)
    assert code == 0 and keyring.items == {}
    assert not (tmp_path / "data" / ".mtls-removal-pending").exists()


def test_startup_without_profile_or_pending_removal_never_touches_the_store(tmp_path, monkeypatch):
    use_settings(monkeypatch, config, tmp_path, {"syncInterval": 60})

    def unexpected():
        raise AssertionError("credential store opened at startup")

    monkeypatch.setattr(external_host_store, "_native_backend", unexpected)
    bridge_main._reconcile_client_certificate_password()


def _saved_for(keyring, bundle):
    external_host_store.save_client_certificate_password(
        etebase_transport._server_key(SERVER_URL), hashlib.sha256(bundle.read_bytes()).hexdigest(),
        mtls_fixtures.PKCS12_PASSWORD,
    )
    assert keyring.items


@pytest.mark.parametrize("change, kept", [
    ("unchanged", True),
    ("bundle-replaced", False),
    ("server-changed", False),
    ("pem-enrolled", False),
    ("environment-override", True),
    ("settings-unreadable", True),
    ("bundle-unreadable", True),
])
def test_startup_reconciles_the_saved_password(tmp_path, monkeypatch, keyring, change, kept):
    bundle = write_pkcs12(tmp_path)
    settings = {"clientCertServerUrl": SERVER_URL, "clientPkcs12File": str(bundle)}
    use_settings(monkeypatch, config, tmp_path, settings)
    _saved_for(keyring, bundle)
    environ = {}
    if change == "bundle-replaced":
        write_pkcs12(tmp_path)
    elif change == "server-changed":
        settings["clientCertServerUrl"] = "https://dav.example.test:8443/other/"
    elif change == "pem-enrolled":
        cert, key = write_pem(tmp_path)
        settings = {"clientCertServerUrl": SERVER_URL, "clientCertFile": str(cert), "clientKeyFile": str(key)}
    elif change == "environment-override":
        cert, key = write_pem(tmp_path)
        environ = {"SERVER_URL": SERVER_URL, "CERT": str(cert), "KEY": str(key)}
    elif change == "bundle-unreadable":
        bundle.unlink()
    use_settings(monkeypatch, config, tmp_path, settings, **environ)
    if change == "settings-unreadable":
        with open(config.SETTINGS_FILE, "w") as handle:
            handle.write("[]")
    bridge_main._reconcile_client_certificate_password()
    assert bool(keyring.items) is kept


def test_startup_finishes_a_pending_removal(tmp_path, monkeypatch, keyring):
    bundle = write_pkcs12(tmp_path)
    use_settings(monkeypatch, config, tmp_path, {})
    _saved_for(keyring, bundle)
    marker = tmp_path / "data" / ".mtls-removal-pending"
    marker.touch()
    keyring.locked = True
    bridge_main._reconcile_client_certificate_password()  # Logged, never blocks startup.
    assert marker.exists() and keyring.items
    keyring.locked = False
    bridge_main._reconcile_client_certificate_password()
    assert not marker.exists() and keyring.items == {}
