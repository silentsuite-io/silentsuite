"""Next-step text after `--login` (BRIDGE-03).

The CLI login stores the account in a separate process and does not contact a
running bridge. It prints one next step that holds either way: a running
bridge starts the account's worker on its next DAV request for it, otherwise
the user starts the bridge with the bare command name.
"""

import contextlib
import socket
import threading
import urllib.request
from unittest.mock import MagicMock, patch

import pytest

import silentsuite_bridge.auth_browser as auth_browser
from silentsuite_bridge import config
from silentsuite_bridge.radicale.creds import Credentials

PORT = 45123
NEXT_STEP = (
    "If the bridge is already running, it starts syncing this account "
    "the next time your calendar or contacts app connects."
)


@contextlib.contextmanager
def _completed_login():
    server = MagicMock()
    event = MagicMock()

    def complete_auth(*_args, **_kwargs):
        server.authenticated_email = "alice@example.com"
        return True

    event.wait.side_effect = complete_auth

    def no_network(*_args, **_kwargs):
        raise AssertionError("--login must not contact a running bridge")

    with (
        patch.object(auth_browser.config, "ensure_data_dir"),
        patch.object(auth_browser, "BoundedAuthHTTPServer", return_value=server),
        patch.object(auth_browser.threading, "Event", return_value=event),
        patch.object(auth_browser.threading, "Thread"),
        patch.object(auth_browser.webbrowser, "open"),
        patch.object(auth_browser, "_find_free_port", return_value=43999),
        patch.object(urllib.request.OpenerDirector, "open", no_network),
        patch.object(socket, "create_connection", no_network),
    ):
        yield


def test_cli_login_prints_one_next_step(monkeypatch, capsys):
    monkeypatch.setattr(config, "SERVER_HOSTS", f"127.0.0.1:{PORT}")
    monkeypatch.setattr(config, "get_platform", lambda: "linux")

    with _completed_login():
        assert auth_browser.browser_login() == "alice@example.com"
    out = capsys.readouterr().out

    assert NEXT_STEP in out
    assert "Otherwise start it with:\n    silentsuite-bridge\n" in out
    assert "./silentsuite-bridge" not in out
    assert "daemon" not in out


def test_cli_login_start_hint_on_windows_keeps_bridge_running(monkeypatch, capsys):
    monkeypatch.setattr(config, "SERVER_HOSTS", f"127.0.0.1:{PORT}")
    monkeypatch.setattr(config, "get_platform", lambda: "windows")

    with _completed_login():
        auth_browser.browser_login()

    assert "    silentsuite-bridge --background\n" in capsys.readouterr().out


def test_cli_login_start_hint_on_windows_names_the_running_executable(monkeypatch, capsys):
    monkeypatch.setattr(config, "SERVER_HOSTS", f"127.0.0.1:{PORT}")
    monkeypatch.setattr(config, "get_platform", lambda: "windows")
    monkeypatch.setattr(auth_browser.sys, "frozen", True, raising=False)
    monkeypatch.setattr(
        auth_browser.sys, "executable", "C:\\Users\\o'neil\\Downloads\\silentsuite-bridge-windows-x86_64.exe"
    )

    with _completed_login():
        auth_browser.browser_login()

    assert (
        "    & 'C:\\Users\\o''neil\\Downloads\\silentsuite-bridge-windows-x86_64.exe' --background\n"
        in capsys.readouterr().out
    )


def test_windows_start_hint_doubles_typographic_single_quotes(monkeypatch):
    monkeypatch.setattr(config, "get_platform", lambda: "windows")
    monkeypatch.setattr(auth_browser.sys, "frozen", True, raising=False)
    monkeypatch.setattr(auth_browser.sys, "executable", "C:\\Users\\O\u2019Neil\\silentsuite-bridge.exe")

    assert auth_browser._start_command() == "& 'C:\\Users\\O\u2019\u2019Neil\\silentsuite-bridge.exe' --background"


@pytest.mark.parametrize("platform", ["linux", "windows"])
def test_tray_login_prints_no_start_hint(monkeypatch, capsys, platform):
    monkeypatch.setattr(config, "SERVER_HOSTS", f"127.0.0.1:{PORT}")
    monkeypatch.setattr(config, "get_platform", lambda: platform)

    with _completed_login():
        assert auth_browser.browser_login(running_bridge=True) == "alice@example.com"
    out = capsys.readouterr().out

    assert "The bridge is already running." in out
    assert NEXT_STEP not in out
    assert "Otherwise start it with:" not in out


class _ImpatientEvent(threading.Event):
    """Ends every limited wait at once, so the whole sign-in wait takes no time."""

    def wait(self, timeout=None):
        return super().wait(None if timeout is None else 0)


def _login_while(monkeypatch, tmp_path, action):
    """Run the CLI login; ``action`` happens while its own page stays unused."""
    monkeypatch.setattr(config, "CREDS_FILE", str(tmp_path / "credentials.json"))
    monkeypatch.setattr(config, "SERVER_HOSTS", f"127.0.0.1:{PORT}")
    monkeypatch.setattr(config, "ensure_data_dir", lambda: None)
    creds = Credentials()
    creds.set_etebase("bob@example.com", "saved-session", "https://server.test", "grant")
    creds.save()

    def open_browser(_url):
        other = Credentials()
        action(other)
        other.save()

    monkeypatch.setattr(auth_browser.webbrowser, "open", open_browser)
    monkeypatch.setattr(auth_browser.threading, "Event", _ImpatientEvent)
    return auth_browser.browser_login()


@pytest.mark.parametrize("email", ["alice@example.com", "bob@example.com"])
def test_cli_login_ends_when_the_sign_in_happens_in_the_dashboard(monkeypatch, tmp_path, capsys, email):
    def sign_in(creds):
        creds.set_etebase(email, "new-session", "https://server.test")

    assert _login_while(monkeypatch, tmp_path, sign_in) == email
    out = capsys.readouterr().out
    assert NEXT_STEP in out
    assert "timed out" not in out


@pytest.mark.parametrize(
    "change",
    [
        lambda creds: creds.update_session("bob@example.com", "renewed-session", "next-grant"),
        lambda creds: creds.content["users"].pop("bob@example.com"),
    ],
    ids=["renewed", "removed"],
)
def test_cli_login_still_times_out_without_a_new_sign_in(monkeypatch, tmp_path, capsys, change):
    assert _login_while(monkeypatch, tmp_path, change) is None
    assert "Authentication timed out. Please try again." in capsys.readouterr().out


def test_cli_login_leaves_a_sign_in_on_its_own_page_to_that_page(monkeypatch, tmp_path):
    """The page still has to show the DAV password, so its listener must stay."""
    monkeypatch.setattr(config, "CREDS_FILE", str(tmp_path / "credentials.json"))
    creds = Credentials()
    server = auth_browser.BoundedAuthHTTPServer(("127.0.0.1", 0), auth_browser.AuthCallbackHandler)
    server.auth_complete = threading.Event()
    server.csrf_token = "token"
    seen = []

    def sign_in(email, _password, _server_url, _owner):
        own = Credentials()
        own.set_etebase(email, "new-session", "https://server.test")
        own.save()
        seen.append(auth_browser._signed_in_elsewhere(server, creds, {}))
        return auth_browser.AuthenticatedAccount(email, "https://server.test", "dav-password")

    monkeypatch.setattr(auth_browser, "sign_in", sign_in)
    thread = threading.Thread(target=server.handle_request)
    thread.start()
    try:
        request = urllib.request.Request(
            f"http://127.0.0.1:{server.server_address[1]}/auth",
            data=b"email=alice%40example.com&password=secret&csrf_token=token",
        )
        with urllib.request.urlopen(request, timeout=5) as response:
            assert b"dav-password" in response.read()
    finally:
        thread.join(timeout=5)
        server.server_close()

    assert seen == [None]
    assert auth_browser._signed_in_elsewhere(server, creds, {}) is None
