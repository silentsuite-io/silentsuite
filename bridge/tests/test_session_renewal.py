"""Session renewal after HTTP 401: saved-session rewrite, locked compare-and-swap, retry once."""

import base64
import json
import threading
import time

import msgpack
import pytest

from silentsuite_bridge import accounts, etebase_transport, scheduler_busy, session_renewal
from silentsuite_bridge.radicale.creds import Credentials

SERVER = "https://server.test"
OLD, NEW, OTHER = "A" * 40, "B" * 40, "C" * 40


def blob(token, server=SERVER):
    data = {"version": 1, "key": b"\x01" * 32, "user": {"username": "u"}, "serverUrl": server, "authToken": token}
    sealed = scheduler_busy.xchacha_seal(scheduler_busy.STORAGE_KEY, msgpack.packb(data, use_bin_type=True), bytes([1]))
    outer = msgpack.packb({"version": 1, "encryptedData": sealed}, use_bin_type=True)
    return base64.urlsafe_b64encode(outer).rstrip(b"=").decode()


def inner(stored):
    return session_renewal._open(session_renewal._sdk_blob(stored)[0])[1]


@pytest.fixture()
def creds_path(tmp_path):
    path = str(tmp_path / "credentials.json")
    creds = Credentials(path)
    creds.set_etebase("u@example.com", blob(OLD), SERVER, "grant-1")
    creds.save()
    return path


class FakeServer:
    """Answers whoami / refresh_session / logout like the server's renewal contract."""

    def __init__(self, refresh=(200, {"token": NEW, "refreshToken": "grant-2"}), whoami=401, during=None):
        self.calls = []
        self.refresh, self.whoami, self.during = refresh, whoami, during

    def __call__(self, base, method, path, authorization, timeout):
        self.calls.append((path, authorization))
        if path == "whoami/":
            if isinstance(self.whoami, Exception):
                raise self.whoami
            return self.whoami, b""
        if path == "refresh_session/":
            if self.during:
                self.during()
            if isinstance(self.refresh, Exception):
                raise self.refresh
            status, body = self.refresh
            return status, msgpack.packb(body)
        return 204, b""

    def paths(self):
        return [path for path, _ in self.calls]


def test_seal_is_the_inverse_of_open_and_keeps_everything_but_the_token():
    stored = blob(OLD)
    renewed = session_renewal.with_session_token(stored, NEW)
    assert renewed != stored
    assert session_renewal.session_token(renewed) == NEW
    before, after = inner(stored), inner(renewed)
    before.pop("authToken"), after.pop("authToken")
    assert before == after
    # The SDK's own reader (used for raw requests) sees the new token.
    outer = msgpack.unpackb(base64.urlsafe_b64decode(renewed + "=" * (-len(renewed) % 4)))
    data = msgpack.unpackb(scheduler_busy.xchacha_open(scheduler_busy.STORAGE_KEY, outer["encryptedData"], bytes([1])))
    assert data["authToken"] == NEW


def test_mtls_wrapper_survives_the_rewrite():
    stored = etebase_transport._SESSION_PREFIX + json.dumps([SERVER, blob(OLD)], separators=(",", ":"))
    renewed = session_renewal.with_session_token(stored, NEW)
    assert renewed.startswith(etebase_transport._SESSION_PREFIX)
    assert json.loads(renewed[len(etebase_transport._SESSION_PREFIX):])[0] == SERVER
    assert session_renewal.session_token(renewed) == NEW


def test_renewal_rotates_the_pair_and_keeps_report_ownership(creds_path, monkeypatch):
    before = Credentials(creds_path)
    generation, binding = before.report_generation("u@example.com"), before.session_binding("u@example.com")
    server = FakeServer()
    monkeypatch.setattr(session_renewal, "_auth_call", server)

    renewed = session_renewal.renew("u@example.com", SERVER, OLD, creds_path=creds_path)

    after = Credentials(creds_path)
    assert after.get_etebase("u@example.com") == renewed
    assert session_renewal.session_token(renewed) == NEW
    assert after.get_refresh_token("u@example.com") == "grant-2"
    assert after.report_generation("u@example.com") == generation
    assert after.session_binding("u@example.com") == binding
    assert server.calls == [("refresh_session/", "Refresh grant-1")]


def test_a_new_sign_in_changes_the_binding_and_drops_the_old_grant(creds_path):
    creds = Credentials(creds_path)
    binding = creds.session_binding("u@example.com")
    creds.set_etebase("u@example.com", blob(OTHER), SERVER)
    assert creds.session_binding("u@example.com") != binding
    assert creds.get_refresh_token("u@example.com") is None


def test_another_holder_already_renewed_so_the_stored_token_is_adopted_offline(creds_path, monkeypatch):
    creds = Credentials(creds_path)
    binding = creds.session_binding("u@example.com")
    creds.update_session("u@example.com", blob(OTHER), "grant-9")
    creds.save()
    monkeypatch.setattr(session_renewal, "_auth_call", pytest.fail)
    renewed = session_renewal.renew("u@example.com", SERVER, OLD, binding=binding, creds_path=creds_path)
    assert session_renewal.session_token(renewed) == OTHER


def test_a_new_sign_in_of_the_same_account_is_never_adopted(creds_path, monkeypatch):
    creds = Credentials(creds_path)
    binding = creds.session_binding("u@example.com")
    creds.set_etebase("u@example.com", blob(OTHER), SERVER, "grant-9")
    creds.save()
    monkeypatch.setattr(session_renewal, "_auth_call", pytest.fail)
    assert session_renewal.renew("u@example.com", SERVER, OLD, binding=binding, creds_path=creds_path) is None
    assert session_renewal.session_token(Credentials(creds_path).get_etebase("u@example.com")) == OTHER


@pytest.mark.parametrize("change", ["signed_out", "other_server", "no_grant"])
def test_no_network_call_without_an_entry_for_this_principal(creds_path, monkeypatch, change):
    creds = Credentials(creds_path)
    if change == "signed_out":
        creds.delete("u@example.com")
    elif change == "other_server":
        creds.set_etebase("u@example.com", blob(OLD), "https://other.test", "grant-1")
    else:
        creds.update_session("u@example.com", blob(OLD), None)
    creds.save()
    monkeypatch.setattr(session_renewal, "_auth_call", pytest.fail)
    assert session_renewal.renew("u@example.com", SERVER, OLD, creds_path=creds_path) is None


def test_refused_grant_is_cleared_and_ends_in_sign_in_again(creds_path, monkeypatch):
    monkeypatch.setattr(session_renewal, "_auth_call", FakeServer(refresh=(401, {"detail": "x"})))
    assert session_renewal.renew("u@example.com", SERVER, OLD, creds_path=creds_path) is None
    creds = Credentials(creds_path)
    assert creds.get_refresh_token("u@example.com") is None
    assert session_renewal.session_token(creds.get_etebase("u@example.com")) == OLD


@pytest.mark.parametrize("failure", [(503, {}), OSError("timed out"), ConnectionResetError()])
def test_transient_failure_keeps_the_grant_and_is_not_a_refusal(creds_path, monkeypatch, failure):
    monkeypatch.setattr(session_renewal, "_auth_call", FakeServer(refresh=failure))
    with pytest.raises((ConnectionError, OSError)):
        session_renewal.renew("u@example.com", SERVER, OLD, creds_path=creds_path)
    assert Credentials(creds_path).get_refresh_token("u@example.com") == "grant-1"


def _sign_in_elsewhere(path, token):
    def write():
        creds = Credentials(path)
        creds.set_etebase("u@example.com", blob(token), SERVER, "grant-new")
        creds.save()
    return write


def _sign_out_elsewhere(path):
    def write():
        creds = Credentials(path)
        creds.delete("u@example.com")
        creds.save()
    return write


@pytest.mark.parametrize("meanwhile", ["sign_in", "sign_out"])
def test_delayed_refresh_success_never_overwrites_a_change_made_meanwhile(creds_path, monkeypatch, meanwhile):
    during = _sign_in_elsewhere(creds_path, OTHER) if meanwhile == "sign_in" else _sign_out_elsewhere(creds_path)
    server = FakeServer(during=during)
    monkeypatch.setattr(session_renewal, "_auth_call", server)
    assert session_renewal.renew("u@example.com", SERVER, OLD, creds_path=creds_path) is None
    creds = Credentials(creds_path)
    if meanwhile == "sign_in":
        assert session_renewal.session_token(creds.get_etebase("u@example.com")) == OTHER
        assert creds.get_refresh_token("u@example.com") == "grant-new"
    else:
        assert "u@example.com" not in creds.list_users()
    # The orphaned new server session is ended, never stored.
    assert server.calls[-1] == ("logout/", f"Token {NEW}")


@pytest.mark.parametrize("meanwhile", ["sign_in", "sign_out"])
def test_delayed_refresh_401_never_clears_a_change_made_meanwhile(creds_path, monkeypatch, meanwhile):
    during = _sign_in_elsewhere(creds_path, OTHER) if meanwhile == "sign_in" else _sign_out_elsewhere(creds_path)
    monkeypatch.setattr(session_renewal, "_auth_call", FakeServer(refresh=(401, {}), during=during))
    assert session_renewal.renew("u@example.com", SERVER, OLD, creds_path=creds_path) is None
    creds = Credentials(creds_path)
    if meanwhile == "sign_in":
        assert creds.get_refresh_token("u@example.com") == "grant-new"
    else:
        assert "u@example.com" not in creds.list_users()


def test_concurrent_renewals_refresh_once_and_the_second_adopts(creds_path, monkeypatch):
    server = FakeServer(during=lambda: time.sleep(0.3))
    monkeypatch.setattr(session_renewal, "_auth_call", server)
    binding = Credentials(creds_path).session_binding("u@example.com")
    results = []
    threads = [
        threading.Thread(target=lambda: results.append(
            session_renewal.renew("u@example.com", SERVER, OLD, binding=binding, creds_path=creds_path)))
        for _ in range(2)
    ]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert server.paths().count("refresh_session/") == 1
    assert len(set(results)) == 1 and session_renewal.session_token(results[0]) == NEW


def test_sign_in_waits_for_a_running_renewal(creds_path):
    order = []
    held = threading.Event()

    def renewal():
        with session_renewal.renewal_lock(creds_path):
            held.set()
            time.sleep(0.3)
            order.append("renewal")

    thread = threading.Thread(target=renewal)
    thread.start()
    held.wait()
    with session_renewal.renewal_lock(creds_path):
        order.append("sign_in")
    thread.join()
    assert order == ["renewal", "sign_in"]


class FakeSdk:
    def __init__(self, token, outcomes):
        self.token, self.outcomes = token, outcomes

    def save(self, _key):
        return blob(self.token)

    def get_collection_manager(self):
        return self

    def list(self, *_args):
        outcome = self.outcomes[self.token].pop(0)
        if isinstance(outcome, Exception):
            raise outcome
        return outcome


def _renewing(creds_path, monkeypatch, outcomes):
    from etebase import etebase_python

    monkeypatch.setattr(
        etebase_transport, "restore",
        lambda _a, _c, _url, stored, **_k: FakeSdk(session_renewal.session_token(stored), outcomes),
    )
    account = session_renewal.RenewingAccount(
        FakeSdk(OLD, outcomes), "u@example.com", SERVER, blob(OLD),
        session_binding=Credentials(creds_path).session_binding("u@example.com"), creds_path=creds_path,
    )
    # The stored blob of the fake must be the one saved in credentials.json.
    account._stored = Credentials(creds_path).get_etebase("u@example.com")
    return account, etebase_python.Error


def test_sdk_401_renews_and_resends_the_request_once(creds_path, monkeypatch):
    from etebase import etebase_python

    server = FakeServer()
    monkeypatch.setattr(session_renewal, "_auth_call", server)
    outcomes = {OLD: [etebase_python.Error("Invalid token.")], NEW: ["page"]}
    account, _ = _renewing(creds_path, monkeypatch, outcomes)
    assert account.get_collection_manager().list() == "page"
    assert server.paths() == ["whoami/", "refresh_session/"]
    assert session_renewal.session_token(account.stored_session) == NEW


def test_sdk_401_after_a_new_sign_in_is_refused_without_a_resend(creds_path, monkeypatch):
    from etebase import etebase_python

    error = etebase_python.Error("Invalid token.")
    server = FakeServer()
    monkeypatch.setattr(session_renewal, "_auth_call", server)
    # A resend under the new sign-in would pop an OTHER outcome and fail the test.
    outcomes = {OLD: [error], OTHER: []}
    account, _ = _renewing(creds_path, monkeypatch, outcomes)
    creds = Credentials(creds_path)
    creds.set_etebase("u@example.com", blob(OTHER), SERVER, "grant-9")
    creds.save()
    with pytest.raises(etebase_python.Error) as raised:
        account.get_collection_manager().list()
    assert raised.value is error
    assert server.paths() == ["whoami/"]
    assert session_renewal.session_token(account.stored_session) == OLD


def test_same_refusal_text_on_another_status_never_renews(creds_path, monkeypatch):
    from etebase import etebase_python

    error = etebase_python.Error("Invalid token.")
    server = FakeServer(whoami=200)  # the token is fine: the text came from elsewhere
    monkeypatch.setattr(session_renewal, "_auth_call", server)
    account, _ = _renewing(creds_path, monkeypatch, {OLD: [error]})
    with pytest.raises(etebase_python.Error) as raised:
        account.get_collection_manager().list()
    assert raised.value is error
    assert "refresh_session/" not in server.paths()


@pytest.mark.parametrize("text", ["Permission denied", "NotFound", "Temporary server error", "error sending request"])
def test_other_sdk_errors_never_probe_or_renew(creds_path, monkeypatch, text):
    from etebase import etebase_python

    monkeypatch.setattr(session_renewal, "_auth_call", pytest.fail)
    account, _ = _renewing(creds_path, monkeypatch, {OLD: [etebase_python.Error(text)]})
    with pytest.raises(etebase_python.Error):
        account.get_collection_manager().list()


def test_second_401_after_the_resend_goes_to_sign_in_again(creds_path, monkeypatch):
    from etebase import etebase_python

    server = FakeServer()
    monkeypatch.setattr(session_renewal, "_auth_call", server)
    outcomes = {OLD: [etebase_python.Error("Invalid token.")], NEW: [etebase_python.Error("Invalid token.")]}
    account, _ = _renewing(creds_path, monkeypatch, outcomes)
    with pytest.raises(etebase_python.Error):
        account.get_collection_manager().list()
    assert server.paths().count("refresh_session/") == 1


def test_transient_renewal_failure_surfaces_as_network_error(creds_path, monkeypatch):
    from etebase import etebase_python

    monkeypatch.setattr(session_renewal, "_auth_call", FakeServer(refresh=(502, {})))
    account, _ = _renewing(creds_path, monkeypatch, {OLD: [etebase_python.Error("Invalid token.")]})
    with pytest.raises(ConnectionError):
        account.get_collection_manager().list()


def test_raw_token_request_renews_on_401_only(creds_path, monkeypatch):
    server = FakeServer()
    monkeypatch.setattr(session_renewal, "_auth_call", server)
    account, _ = _renewing(creds_path, monkeypatch, {})
    sent = []

    def send(endpoint):
        sent.append(endpoint[1])
        if len(sent) == 1:
            raise scheduler_busy._Refused(401)
        return "ok"

    assert session_renewal.token_request(account, send) == "ok"
    assert sent == [OLD, NEW]
    assert server.paths() == ["refresh_session/"]

    def forbidden(_endpoint):
        raise scheduler_busy._Refused(403)

    with pytest.raises(scheduler_busy._Refused):
        session_renewal.token_request(account, forbidden)
    assert server.paths() == ["refresh_session/"]


def test_relay_asks_for_a_renewable_session_and_keeps_the_grant_from_the_sdk():
    capture = etebase_transport._GrantCapture()
    reply = capture.take(msgpack.packb({"token": NEW, "user": {"username": "u"}, "refreshToken": "grant-1"}))
    assert capture.value == "grant-1"
    assert msgpack.unpackb(reply) == {"token": NEW, "user": {"username": "u"}}
    old_server = etebase_transport._GrantCapture()
    body = msgpack.packb({"token": NEW})
    assert old_server.take(body) == body and old_server.value is None


def test_sign_out_clears_the_pair_and_logs_out_on_the_server_with_the_latest_grant(creds_path, monkeypatch):
    creds = Credentials(creds_path)
    creds.update_session("u@example.com", blob(NEW), "grant-latest")
    creds.save()
    sent = []
    monkeypatch.setattr(accounts, "stop_sync_thread", lambda _user: True)
    monkeypatch.setattr(accounts, "_external_calendar_idle", lambda *_: True)
    monkeypatch.setattr(
        accounts.session_renewal, "logout_on_server",
        lambda server, stored, grant, **_: sent.append((server, session_renewal.session_token(stored), grant)),
    )
    accounts.logout_account("u@example.com", credentials=Credentials(creds_path))
    assert "u@example.com" not in Credentials(creds_path).list_users()
    assert sent == [(SERVER, NEW, "grant-latest")]


@pytest.mark.parametrize("request_grant", [True, False])
def test_relayed_sign_in_asks_for_a_renewable_session_and_takes_the_grant(request_grant):
    import http.client
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    from urllib.parse import urlsplit

    seen = []

    class Upstream(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_POST(self):  # noqa: N802
            self.rfile.read(int(self.headers["Content-Length"]))
            seen.append(self.path)
            payload = msgpack.packb({"token": NEW, "user": {"username": "u"}, "refreshToken": "grant-1"})
            self.send_response(200)
            self.send_header("Content-Type", "application/msgpack")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

    upstream = ThreadingHTTPServer(("127.0.0.1", 0), Upstream)
    threading.Thread(target=upstream.serve_forever, daemon=True).start()
    grant = etebase_transport._GrantCapture(request=request_grant)
    relay, (_, login_url) = etebase_transport._bind_relay(("127.0.0.1", upstream.server_port, "/base"), None, grant=grant)
    threading.Thread(target=relay.serve_forever, daemon=True).start()
    try:
        connection = http.client.HTTPConnection("127.0.0.1", relay.server_port, timeout=5)
        # Proxy-form request, as the SDK in the login worker sends it.
        connection.request("POST", login_url + "api/v1/authentication/login/", msgpack.packb({"fixture": 1}),
                           {"Host": urlsplit(login_url).netloc, "Content-Type": "application/msgpack"})
        response = connection.getresponse()
        reply = msgpack.unpackb(response.read())
    finally:
        relay.shutdown()
        relay.server_close()
        upstream.shutdown()
        upstream.server_close()
    if request_grant:
        assert seen == ["/base/api/v1/authentication/login/?refreshable=true"]
        assert grant.value == "grant-1"
    else:
        # Remote plain http: a plain login, and a grant the server sends anyway is dropped.
        assert seen == ["/base/api/v1/authentication/login/"]
        assert grant.value is None
    assert reply == {"token": NEW, "user": {"username": "u"}}


def test_only_the_sdks_own_account_class_signs_in_through_the_relay():
    import etebase

    class Wrapper:
        pass

    # The test suite's etebase is a mock, so even its Account is not the SDK class.
    assert not etebase_transport._is_sdk_account(Wrapper)
    assert not etebase_transport._is_sdk_account(etebase.Account)


@pytest.mark.parametrize(
    "sdk_text",
    [
        "User not found",
        "Server error",
        "Temporary server error",
        "error sending request for url (http://server.test/capability/api/v1/authentication/login/)",
        "request or response body error",
        "error decoding response body",
        'Failed to decode error response (HTTP 502): "capability"',
        'Failed to decode error response (HTTP 401): "capability"',
        'HTTP error 405! Failed to decode error response (HTTP 405): "capability"',
        "NotFound",
        "Got a redirect - should never happen",
        "HTTP error 405! No details provided.",
        "invalid type: integer `60`, expected struct LoginResponse",
        "Login challenge has expired",
    ],
)
def test_relayed_sign_in_keeps_the_message_a_direct_sign_in_shows(monkeypatch, sdk_text):
    import os

    import etebase
    from etebase import etebase_python

    from silentsuite_bridge import auth_browser

    def login(*_args):
        raise etebase_python.Error(sdk_text)

    class Pipe:
        def __enter__(self):
            return self

        def __exit__(self, *_args):
            pass

        def send(self, message):
            sent.append(message)

    sent = []
    # The worker rewrites its own proxy settings; keep them to this test.
    monkeypatch.setattr(os, "environ", dict(os.environ))
    monkeypatch.setattr(etebase.Account, "login", login)
    etebase_transport._login_worker(Pipe(), "http://127.0.0.1:1", "http://server.test/c/", SERVER, "u", "pw")

    assert os.environ["HTTP_PROXY"] == "http://127.0.0.1:1"
    # Never empty: the SDK would fall back to the Windows proxy exception list.
    assert os.environ["NO_PROXY"] == "relay-only.invalid"
    [(result, detail)] = sent
    assert result == "error"
    # The worker never passes on SDK URLs or remote text, but the user is
    # shown the same kind of failure as a direct sign-in would show.
    assert "capability" not in detail and "LoginResponse" not in detail
    assert auth_browser._auth_error_message(etebase_python.Error(detail)) == (
        auth_browser._auth_error_message(etebase_python.Error(sdk_text))
    )


@pytest.mark.parametrize("alert", [etebase_transport._CERT_REQUIRED, None])
def test_relayed_sign_in_probes_for_a_client_certificate_when_the_server_drops_it(monkeypatch, alert):
    import http.client
    import socket
    from urllib.parse import urlsplit

    from etebase import etebase_python

    for key in ("HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"):
        monkeypatch.delenv(key, raising=False)
    # A port nothing listens on: the relay's connection fails, as it does when
    # a server that requires a certificate resets it before its alert arrives.
    with socket.socket() as unused:
        unused.bind(("127.0.0.1", 0))
        port = unused.getsockname()[1]

    def start(_target, relay_proxy, login_url, *_args):
        relay = urlsplit(relay_proxy)
        connection = http.client.HTTPConnection(relay.hostname, relay.port, timeout=10)
        try:
            connection.request(
                "POST", login_url + "api/v1/authentication/login/", msgpack.packb({"fixture": 1}),
                {"Host": urlsplit(login_url).netloc, "Content-Type": "application/msgpack"},
            )
            response = connection.getresponse()
            assert (response.status, msgpack.unpackb(response.read())) == (
                502, {"detail": etebase_transport._TEMPORARY_ERROR},
            )
        finally:
            connection.close()
        return None, ("error", etebase_transport._TEMPORARY_ERROR)

    probed = []
    monkeypatch.setattr(etebase_transport, "_is_sdk_account", lambda _account: True)
    monkeypatch.setattr(etebase_transport, "_start_worker", start)
    monkeypatch.setattr(etebase_transport, "_receive_worker", lambda result, _timeout: result)
    monkeypatch.setattr(etebase_transport, "_stop_worker", lambda _process: None)
    monkeypatch.setattr(etebase_transport, "_probe_client_certificate", lambda url: probed.append(url) or alert)
    server_url = f"https://127.0.0.1:{port}/sync/"

    expected = etebase_transport.ClientCertificateError if alert else etebase_python.Error
    with pytest.raises(expected) as raised:
        etebase_transport.login_session(object, None, server_url, "u", "pw")
    assert probed == [server_url]
    if alert is None:
        assert str(raised.value) == etebase_transport._TEMPORARY_ERROR


class _Connections:
    """Stands in for http.client connections on a network without direct egress."""

    def __init__(self, reachable, status=401):
        self.reachable, self.status, self.opened = reachable, status, []

    def __call__(self, host, port=None, **_kwargs):
        fake = self

        class Connection:
            def __init__(self):
                self.target = (host, port)
                fake.opened.append(self)

            def set_tunnel(self, tunnel_host, tunnel_port=None, headers=None):
                self.target = ("tunnel", host, port, tunnel_host)

            def request(self, *_args, **_kwargs):
                if host != fake.reachable:
                    raise ConnectionRefusedError("no direct route")

            def getresponse(self):
                response = SimpleResponse(fake.status)
                return response

            def close(self):
                pass

        return Connection()


class SimpleResponse:
    def __init__(self, status):
        self.status = status

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        pass

    def read(self, *_args):
        return b""


def _proxy_settings(monkeypatch, proxy, no_proxy=None):
    for key in ("http_proxy", "https_proxy", "all_proxy", "no_proxy"):
        monkeypatch.delenv(key, raising=False)
        monkeypatch.delenv(key.upper(), raising=False)
    monkeypatch.setenv("https_proxy", proxy)
    if no_proxy:
        monkeypatch.setenv("no_proxy", no_proxy)


def test_renewal_requests_take_the_sign_in_proxy_route_without_direct_egress(monkeypatch):
    import http.client

    _proxy_settings(monkeypatch, "http://proxy.test:3128")
    connections = _Connections(reachable="proxy.test")
    monkeypatch.setattr(http.client, "HTTPSConnection", connections)
    route = session_renewal._session_route(SERVER, blob(OLD))
    assert session_renewal._token_refused(route, OLD)
    assert [c.target for c in connections.opened] == [("tunnel", "proxy.test", 3128, "server.test")]

    # NO_PROXY sends it directly, as the sign-in does; here that cannot connect,
    # which is a temporary failure, not a refusal.
    _proxy_settings(monkeypatch, "http://proxy.test:3128", no_proxy="server.test")
    with pytest.raises(ConnectionError):
        session_renewal._token_refused(session_renewal._session_route(SERVER, blob(OLD)), OLD)
    assert connections.opened[-1].target == ("server.test", None)


def test_a_proxy_the_relay_cannot_use_is_never_bypassed(monkeypatch):
    _proxy_settings(monkeypatch, "socks5://proxy.test:1080")
    with pytest.raises(ConnectionError):
        session_renewal._session_route(SERVER, blob(OLD))


def test_a_certificate_enrolled_session_keeps_its_local_relay(monkeypatch):
    _proxy_settings(monkeypatch, "http://proxy.test:3128")
    monkeypatch.setattr(etebase_transport, "_relay", lambda _url: ("http://127.0.0.1:5555/relay/", None))
    stored = etebase_transport._SESSION_PREFIX + json.dumps([SERVER, blob(OLD)], separators=(",", ":"))
    assert session_renewal._session_route(SERVER, stored) == ("http://127.0.0.1:5555/relay/", None)


def test_grantless_session_keeps_the_sign_in_again_refusal_without_a_network_call(creds_path, monkeypatch):
    from etebase import etebase_python

    creds = Credentials(creds_path)
    creds.update_session("u@example.com", creds.get_etebase("u@example.com"), None)
    creds.save()
    # No direct egress and no proxy the relay can use: any request would fail.
    _proxy_settings(monkeypatch, "socks5://proxy.test:1080")
    monkeypatch.setattr(session_renewal, "_auth_call", pytest.fail)
    error = etebase_python.Error("Invalid token.")
    account, _ = _renewing(creds_path, monkeypatch, {OLD: [error]})
    with pytest.raises(etebase_python.Error) as raised:
        account.get_collection_manager().list()
    assert raised.value is error


@pytest.mark.parametrize("whoami", [503, ConnectionRefusedError("no route"), TimeoutError()])
def test_unconfirmed_refusal_with_a_grant_is_temporary(creds_path, monkeypatch, whoami):
    from etebase import etebase_python

    server = FakeServer(whoami=whoami)
    monkeypatch.setattr(session_renewal, "_auth_call", server)
    account, _ = _renewing(creds_path, monkeypatch, {OLD: [etebase_python.Error("Invalid token.")]})
    with pytest.raises(ConnectionError):
        account.get_collection_manager().list()
    assert server.paths() == ["whoami/"]
    assert Credentials(creds_path).get_refresh_token("u@example.com") == "grant-1"


@pytest.mark.parametrize("grant", ["grant-1", None])
def test_sign_out_ends_the_session_on_the_server_with_or_without_a_grant(monkeypatch, grant):
    server = FakeServer()
    monkeypatch.setattr(session_renewal, "_auth_call", server)
    thread = session_renewal.logout_on_server(SERVER, blob(OLD), grant)
    thread.join(5)
    assert server.calls == [("logout/", f"Refresh {grant}" if grant else f"Token {OLD}")]


@pytest.mark.parametrize("second", [None, scheduler_busy._Refused(409)])
def test_calendar_choice_renews_once_and_resends_the_same_revision(creds_path, monkeypatch, second):
    from types import SimpleNamespace

    from silentsuite_bridge import birthdays, hosted_plan

    server = FakeServer()
    monkeypatch.setattr(session_renewal, "_auth_call", server)
    account, _ = _renewing(creds_path, monkeypatch, {})
    monkeypatch.setattr(hosted_plan, "_endpoint", lambda owner: (
        "https://server.silentsuite.io", session_renewal.session_token(owner.stored_session),
    ))
    sent = []

    def request(endpoint, method, route, body=None, **_kwargs):
        sent.append((endpoint[1], method, route, body))
        if len(sent) == 1:
            raise scheduler_busy._Refused(401)
        if second is not None:
            raise second

    monkeypatch.setattr(scheduler_busy, "_request", request)
    fresh = hosted_plan.Plan("free", revision=8)
    monkeypatch.setattr(hosted_plan, "for_service", lambda _service: fresh)
    service = SimpleNamespace(etebase=account, _assert_session_current=lambda: None)
    calendars = [
        SimpleNamespace(uid=uid, col_type=birthdays.CALENDAR_TYPE, col=SimpleNamespace(content=content))
        for uid, content in (("generated", birthdays.marker_content("active")), ("personal", b""))
    ]
    plan = hosted_plan.Plan("free", frozenset({"generated", "personal"}), editable=frozenset({"generated"}), revision=6)

    # A success and a stale revision (409) both end in a fresh read, never a replay.
    assert hosted_plan.reconcile_calendar_slot(service, plan, calendars) == fresh
    body = {"editableCollection": "personal", "revision": 6}
    assert sent == [(OLD, "POST", "/api/v1/hosted-plan/", body), (NEW, "POST", "/api/v1/hosted-plan/", body)]
    assert server.paths() == ["refresh_session/"]


# --- Grant only over https or loopback http -------------------------------------

REMOTE_HTTP, LOOPBACK_HTTP = "http://server.test", "http://127.0.0.1:8000"


@pytest.mark.parametrize(("url", "allowed"), [
    (SERVER, True),
    ("https://192.168.1.5", True),
    (LOOPBACK_HTTP, True),
    ("http://localhost:8000/sync/", True),
    ("http://[::1]:8000", True),
    (REMOTE_HTTP, False),
    ("http://192.168.1.5:8000", False),
    ("http://localhost.server.test", False),
    ("ftp://server.test", False),
])
def test_grant_only_over_https_or_loopback_http(url, allowed):
    assert etebase_transport.grant_route_ok(url) is allowed


@pytest.mark.parametrize(("url", "requested"), [(SERVER, True), (LOOPBACK_HTTP, True), (REMOTE_HTTP, False)])
def test_sign_in_asks_for_a_grant_only_over_https_or_loopback_http(monkeypatch, url, requested):
    monkeypatch.delenv("SILENTSUITE_BRIDGE_MTLS_SERVER_URL", raising=False)
    monkeypatch.setattr(etebase_transport, "getproxies", lambda: {})
    monkeypatch.setattr(etebase_transport, "_is_sdk_account", lambda _cls: True)
    seen = []

    def bind_relay(server, tls, mfa=None, proxy=None, *, endpoint=None, grant=None):
        seen.append(grant.request)
        raise RuntimeError("stop before the login worker")

    monkeypatch.setattr(etebase_transport, "_bind_relay", bind_relay)
    with pytest.raises(RuntimeError):
        etebase_transport.login_session(object, object, url, "u", "pw")
    assert seen == [requested]


def _saved_on(creds_path, url):
    creds = Credentials(creds_path)
    creds.set_etebase("u@example.com", blob(OLD, server=url), url, "grant-1")
    creds.save()


@pytest.mark.parametrize("url", [SERVER, LOOPBACK_HTTP])
def test_renewal_sends_the_grant_over_https_or_loopback_http(creds_path, monkeypatch, url):
    monkeypatch.setattr(etebase_transport, "getproxies", lambda: {})
    _saved_on(creds_path, url)
    server = FakeServer()
    monkeypatch.setattr(session_renewal, "_auth_call", server)
    renewed = session_renewal.renew("u@example.com", url, OLD, creds_path=creds_path)
    assert session_renewal.session_token(renewed) == NEW
    assert server.calls == [("refresh_session/", "Refresh grant-1")]


def test_renewal_never_sends_a_grant_to_a_remote_http_server(creds_path, monkeypatch):
    monkeypatch.setattr(etebase_transport, "getproxies", lambda: {})
    _saved_on(creds_path, REMOTE_HTTP)
    monkeypatch.setattr(session_renewal, "_auth_call", pytest.fail)
    # No renewal: the existing sign-in-again path applies.
    assert session_renewal.renew("u@example.com", REMOTE_HTTP, OLD, creds_path=creds_path) is None
    assert session_renewal.session_token(Credentials(creds_path).get_etebase("u@example.com")) == OLD


@pytest.mark.parametrize(("url", "authorization"), [
    (SERVER, "Refresh grant-1"), (LOOPBACK_HTTP, "Refresh grant-1"), (REMOTE_HTTP, f"Token {OLD}"),
])
def test_sign_out_sends_the_grant_only_over_https_or_loopback_http(monkeypatch, url, authorization):
    monkeypatch.setattr(etebase_transport, "getproxies", lambda: {})
    server = FakeServer()
    monkeypatch.setattr(session_renewal, "_auth_call", server)
    session_renewal.logout_on_server(url, blob(OLD, server=url), "grant-1").join(5)
    assert server.calls == [("logout/", authorization)]


def test_a_grant_is_never_written_to_a_remote_http_connection(monkeypatch):
    import http.client

    monkeypatch.setattr(http.client, "HTTPConnection", pytest.fail)
    with pytest.raises(ValueError):
        session_renewal._auth_call((REMOTE_HTTP, None), "POST", "refresh_session/", "Refresh grant-1", 5)
