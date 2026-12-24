"""Unconfirmed server sign-outs: kept with one credential, retried hourly, removed on an answer or after 7 days."""

import base64
import contextlib
import json
import threading
import time

import msgpack
import pytest

from silentsuite_bridge import accounts, scheduler_busy, session_renewal
from silentsuite_bridge.accounts import AccountOperationResult
from silentsuite_bridge.radicale.creds import Credentials

SERVER = "https://server.test"
OLD, NEW = "A" * 40, "B" * 40
USER, OTHER_USER = "u@example.com", "b@example.com"
WEEK = 7 * 24 * 3600


def blob(token, server=SERVER):
    data = {"version": 1, "key": b"\x01" * 32, "user": {"username": "u"}, "authToken": token}
    if server is not None:
        data["serverUrl"] = server
    sealed = scheduler_busy.xchacha_seal(scheduler_busy.STORAGE_KEY, msgpack.packb(data, use_bin_type=True), bytes([1]))
    outer = msgpack.packb({"version": 1, "encryptedData": sealed}, use_bin_type=True)
    return base64.urlsafe_b64encode(outer).rstrip(b"=").decode()


class Server:
    """Answers every logout with the next status (the last one repeats) or raises it."""

    def __init__(self, *answers):
        self.answers, self.calls = list(answers), []

    def __call__(self, base, method, path, authorization, timeout):
        self.calls.append((path, authorization))
        answer = self.answers.pop(0) if len(self.answers) > 1 else self.answers[0]
        if isinstance(answer, BaseException):
            raise answer
        return answer, b""


def sign_in(path, user, stored, grant, server=SERVER):
    creds = Credentials(path)
    creds.set_etebase(user, stored, server, grant)
    creds.save()


@pytest.fixture()
def creds_path(tmp_path, monkeypatch):
    monkeypatch.setattr(accounts, "stop_sync_thread", lambda _user: True)
    monkeypatch.setattr(accounts, "_external_calendar_idle", lambda *_: True)
    path = str(tmp_path / "credentials.json")
    sign_in(path, USER, blob(OLD), "grant-1")
    return path


def sign_out(path, server):
    session_renewal._auth_call = server
    return accounts.logout_account(USER, credentials=Credentials(path))


def pending(path):
    return Credentials(path).pending_logouts()


@pytest.fixture(autouse=True)
def _restore_auth_call(monkeypatch):
    monkeypatch.setattr(session_renewal, "_auth_call", session_renewal._auth_call)


@pytest.mark.parametrize("status", [204, 200, 401])
def test_an_answer_ends_the_sign_out_without_a_saved_record(creds_path, status):
    server = Server(status)
    result = sign_out(creds_path, server)
    assert result.existed and result.server_logout is None
    assert server.calls == [("logout/", "Refresh grant-1")]
    assert USER not in Credentials(creds_path).list_users()
    assert pending(creds_path) == {}


@pytest.mark.parametrize("failure", [503, 404, 403, ConnectionRefusedError("down"), TimeoutError()])
def test_no_answer_keeps_one_credential_for_7_days(creds_path, failure):
    before = time.time()
    result = sign_out(creds_path, Server(failure))
    assert result.server_logout == "pending"
    assert USER not in Credentials(creds_path).list_users()
    [record] = pending(creds_path).values()
    assert record == {"server": SERVER, "relay": False, "authorization": "Refresh grant-1", "until": record["until"]}
    assert int(before) + WEEK <= record["until"] <= time.time() + WEEK
    assert OLD not in json.dumps(record)  # never the saved session or its token beside the grant


def test_without_a_grant_the_token_is_kept(creds_path):
    sign_in(creds_path, USER, blob(OLD), None)
    sign_out(creds_path, Server(503))
    assert [r["authorization"] for r in pending(creds_path).values()] == [f"Token {OLD}"]


def test_a_remote_plain_http_session_never_keeps_the_grant(creds_path, monkeypatch):
    from silentsuite_bridge import etebase_transport

    monkeypatch.setattr(etebase_transport, "getproxies", lambda: {})
    remote = "http://remote.example"
    sign_in(creds_path, USER, blob(OLD, server=remote), "grant-1", server=remote)
    sign_out(creds_path, Server(503))
    assert [r["authorization"] for r in pending(creds_path).values()] == [f"Token {OLD}"]


def test_retry_removes_the_record_on_an_answer_and_keeps_it_otherwise(creds_path):
    sign_out(creds_path, Server(503))
    session_renewal._auth_call = Server(503)
    session_renewal.retry_pending_logouts(creds_path)
    assert len(pending(creds_path)) == 1
    session_renewal._auth_call = server = Server(401)
    session_renewal.retry_pending_logouts(creds_path)
    assert server.calls == [("logout/", "Refresh grant-1")]
    assert pending(creds_path) == {}


def test_after_7_days_the_record_is_deleted_unconfirmed_without_a_request(creds_path):
    sign_out(creds_path, Server(503))
    session_renewal._auth_call = pytest.fail
    session_renewal.retry_pending_logouts(creds_path, clock=lambda: time.time() + WEEK + 1)
    assert pending(creds_path) == {}


def test_a_bad_record_is_dropped_and_its_valid_siblings_kept(creds_path):
    creds = Credentials(creds_path)
    good = creds.add_pending_logout(session_renewal.pending_logout(SERVER, blob(OLD), "grant-x"))
    creds.add_pending_logout({"server": SERVER})
    ahead = session_renewal.pending_logout(SERVER, blob(OLD), "grant-y", now=time.time() + 30 * 86400)
    creds.add_pending_logout(ahead)
    creds.save()
    session_renewal._auth_call = Server(503)
    session_renewal.retry_pending_logouts(creds_path)
    assert list(pending(creds_path)) == [good]


def test_expired_and_invalid_records_are_gone_before_the_first_request(creds_path):
    creds = Credentials(creds_path)
    good = creds.add_pending_logout(session_renewal.pending_logout(SERVER, blob(OLD), "grant-x"))
    creds.add_pending_logout(session_renewal.pending_logout(SERVER, blob(OLD), "grant-y", now=time.time() - WEEK - 1))
    creds.add_pending_logout({"server": SERVER})
    creds.save()
    saved_at_request = []

    def answer(*_args):
        saved_at_request.append(list(pending(creds_path)))
        return 503, b""

    session_renewal._auth_call = answer
    session_renewal.retry_pending_logouts(creds_path)
    assert saved_at_request == [[good]]


def test_a_record_that_expires_during_the_pass_is_not_sent(creds_path):
    clock = [time.time()]
    creds = Credentials(creds_path)
    for grant in ("grant-x", "grant-y"):
        creds.add_pending_logout(session_renewal.pending_logout(SERVER, blob(OLD), grant, now=clock[0]))
    creds.save()
    requests = []

    def stalled(*_args):
        requests.append(1)
        clock[0] += WEEK + 1
        return 204, b""

    session_renewal._auth_call = stalled
    session_renewal.retry_pending_logouts(creds_path, clock=lambda: clock[0])
    assert len(requests) == 1
    assert pending(creds_path) == {}


def test_invalid_records_give_one_warning_without_their_content(creds_path, caplog):
    creds = Credentials(creds_path)
    invalid = {"server": "https://private.test", "relay": False, "authorization": "Bearer secret-1", "until": 1}
    ids = [creds.add_pending_logout({**invalid, "account": USER}), creds.add_pending_logout("secret-2")]
    creds.save()
    session_renewal._auth_call = pytest.fail
    with caplog.at_level("DEBUG", logger="silentsuite-bridge.renewal"):
        session_renewal.retry_pending_logouts(creds_path)
        session_renewal.retry_pending_logouts(creds_path)
    assert pending(creds_path) == {}
    messages = [r.getMessage() for r in caplog.records if r.name == "silentsuite-bridge.renewal"]
    assert messages == ["Dropped 2 invalid saved server sign-outs"]
    for private in ("secret", "private.test", USER, *ids):
        assert private not in caplog.text


def test_a_failed_drop_still_retries_the_valid_records(creds_path, monkeypatch):
    creds = Credentials(creds_path)
    creds.add_pending_logout(session_renewal.pending_logout(SERVER, blob(OLD), "grant-x"))
    creds.add_pending_logout({"server": SERVER})
    creds.save()

    def busy(*_args):
        raise OSError("busy")

    monkeypatch.setattr(session_renewal, "_drop_pending", busy)
    session_renewal._auth_call = server = Server(503)
    session_renewal.retry_pending_logouts(creds_path)
    assert server.calls == [("logout/", "Refresh grant-x")]


def test_a_failing_record_never_stops_the_others(creds_path, monkeypatch):
    creds = Credentials(creds_path)
    stuck = creds.add_pending_logout(session_renewal.pending_logout(SERVER, blob(OLD), "grant-a"))
    creds.add_pending_logout(session_renewal.pending_logout(SERVER, blob(OLD), "grant-b"))
    creds.save()

    def attempt(record):
        if record["authorization"] == "Refresh grant-a":
            raise RuntimeError("boom")
        return "ended"

    monkeypatch.setattr(session_renewal, "_attempt", attempt)
    session_renewal.retry_pending_logouts(creds_path)
    assert list(pending(creds_path)) == [stuck]


def test_a_retry_never_touches_a_new_sign_in_or_another_account(creds_path):
    sign_in(creds_path, OTHER_USER, blob(NEW), "grant-b")
    sign_out(creds_path, Server(503))
    sign_in(creds_path, USER, blob(NEW), "grant-2")
    before = Credentials(creds_path).content["users"]
    session_renewal._auth_call = server = Server(204)
    session_renewal.retry_pending_logouts(creds_path)
    assert server.calls == [("logout/", "Refresh grant-1")]
    assert Credentials(creds_path).content["users"] == before
    assert pending(creds_path) == {}


def test_the_record_takes_the_server_read_with_the_pair(creds_path, monkeypatch):
    other = "https://other.test"
    sign_in(creds_path, USER, blob(OLD, server=None), "grant-1")

    def replaced_meanwhile(_user):
        # Another process signs the account in again on another server between the two reads.
        creds = Credentials(creds_path)
        creds.delete(USER)
        creds.set_etebase(USER, blob(NEW, server=None), other, "grant-2")
        creds.save()
        return True

    monkeypatch.setattr(accounts, "stop_sync_thread", replaced_meanwhile)
    sign_out(creds_path, Server(503))
    assert [(r["server"], r["authorization"]) for r in pending(creds_path).values()] == [(other, "Refresh grant-2")]


def test_an_unreadable_session_still_signs_out_locally(creds_path):
    sign_in(creds_path, USER, "not-a-session", None)
    result = sign_out(creds_path, pytest.fail)
    assert result.existed and result.server_logout is None
    assert USER not in Credentials(creds_path).list_users()
    assert pending(creds_path) == {}


def test_a_stalled_attempt_returns_pending_and_a_late_answer_removes_only_its_record(creds_path, monkeypatch):
    monkeypatch.setattr(session_renewal, "LOGOUT_WAIT", 0.2)
    release = threading.Event()

    def stalled(*_args):
        release.wait(10)
        return 204, b""

    creds = Credentials(creds_path)
    other = creds.add_pending_logout(session_renewal.pending_logout(SERVER, blob(NEW), "grant-other"))
    creds.save()
    started = time.monotonic()
    assert sign_out(creds_path, stalled).server_logout == "pending"
    assert time.monotonic() - started < 5
    [worker] = [t for t in threading.enumerate() if t.name == "silentsuite-server-logout"]
    assert worker.daemon  # never holds a CLI process open
    release.set()
    worker.join(5)
    assert list(pending(creds_path)) == [other]


@pytest.mark.parametrize(("available", "cache_cleanup"), [(True, "not_found"), (False, "deferred")])
def test_remove_account_passes_the_outcome_through(creds_path, monkeypatch, available, cache_cleanup):
    @contextlib.contextmanager
    def maintenance(_user, timeout):
        yield available

    monkeypatch.setattr(accounts, "account_maintenance", maintenance)
    monkeypatch.setattr(accounts, "clear_cached_user", lambda _user: False)
    monkeypatch.setattr(accounts, "_clear_cache_cleanup_marker", lambda *_: None)
    monkeypatch.setattr(accounts, "_schedule_deferred_cache_cleanup", lambda *_a, **_k: None)
    session_renewal._auth_call = Server(503)
    result = accounts.remove_account(USER, credentials=Credentials(creds_path))
    assert (result.cache_cleanup, result.server_logout) == (cache_cleanup, "pending")
    assert result.credentials_deleted is False


def test_removing_the_cache_after_an_offline_sign_out_claims_no_credentials(creds_path, monkeypatch):
    @contextlib.contextmanager
    def maintenance(_user, timeout):
        yield True

    monkeypatch.setattr(accounts, "account_maintenance", maintenance)
    monkeypatch.setattr(accounts, "clear_cached_user", lambda _user: True)
    monkeypatch.setattr(accounts, "_clear_cache_cleanup_marker", lambda *_: None)
    sign_out(creds_path, Server(503))
    result = accounts.remove_account(USER, credentials=Credentials(creds_path))
    assert result.existed and result.cache_cleared
    # The earlier sign-out's record is not this removal's: no notice, and no credentials claim.
    assert (result.server_logout, result.credentials_deleted) == (None, False)
    assert len(pending(creds_path)) == 1


def test_a_failed_cleanup_save_reports_pending_and_the_next_pass_recovers(creds_path, monkeypatch):
    from silentsuite_bridge.radicale.creds import CredentialsConflictError

    drop = session_renewal._drop_pending
    failures = []

    def busy_once(path, keys):
        if not failures:
            failures.append(keys)
            raise CredentialsConflictError("busy")
        return drop(path, keys)

    monkeypatch.setattr(session_renewal, "_drop_pending", busy_once)
    assert sign_out(creds_path, Server(204)).server_logout == "pending"
    assert len(pending(creds_path)) == 1
    session_renewal._auth_call = Server(401)
    session_renewal.retry_pending_logouts(creds_path)
    assert pending(creds_path) == {}


def test_a_malformed_server_url_with_a_grant_still_signs_out_locally(creds_path):
    sign_in(creds_path, USER, blob(OLD, server="https://[bad"), "grant-1")
    result = sign_out(creds_path, pytest.fail)
    assert result.existed and result.server_logout is None
    assert USER not in Credentials(creds_path).list_users()
    assert pending(creds_path) == {}
    assert session_renewal.pending_logout(None, blob(OLD, server="https://[bad"), "grant-1") is None


def test_concurrent_writers_merge_saved_sign_outs_by_id(creds_path):
    first, second = Credentials(creds_path), Credentials(creds_path)
    record = session_renewal.pending_logout(SERVER, blob(OLD), "grant-1")
    a, b = first.add_pending_logout(record), second.add_pending_logout(record)
    first.save()
    second.save()
    assert set(pending(creds_path)) == {a, b}
    first, second = Credentials(creds_path), Credentials(creds_path)
    first.remove_pending_logout(a)
    second.remove_pending_logout(a)
    first.save()
    second.save()  # already removed elsewhere: no conflict
    assert set(pending(creds_path)) == {b}


def test_the_loop_runs_a_first_pass_at_once_and_stops(monkeypatch):
    passes = threading.Event()
    monkeypatch.setattr(session_renewal, "retry_pending_logouts", lambda *_a, **_k: passes.set())
    stop = session_renewal.start_logout_retries()
    try:
        assert passes.wait(5)
    finally:
        stop.set()


def test_run_server_starts_and_stops_the_retry_loop(monkeypatch):
    import silentsuite_bridge.__main__ as main
    from silentsuite_bridge import config, external_host

    stop = threading.Event()
    monkeypatch.setattr(session_renewal, "start_logout_retries", lambda *_a, **_k: stop)
    monkeypatch.setattr(main, "build_radicale_configuration", lambda: object())
    monkeypatch.setattr(main, "_start_sync_threads", lambda: None)
    monkeypatch.setattr(external_host, "start_polling", threading.Event)
    monkeypatch.setattr(config, "is_remote_bind_configured", lambda: False)
    monkeypatch.setattr(config, "SSL_ENABLED", False)
    monkeypatch.setattr(main.sys, "argv", ["silentsuite-bridge", "--no-tray"])

    def serve(_configuration):
        assert not stop.is_set()
        raise KeyboardInterrupt

    monkeypatch.setattr(main, "_serve_radicale_with_bridge_application", serve)
    main.run_server()
    assert stop.is_set()


@pytest.mark.parametrize(("action", "fields", "message"), [
    ("logout", {"server_logout": "pending"},
     "Logged out a@x.test. Local bridge cache was kept. Server sign-out will retry."),
    ("logout", {}, "Logged out a@x.test. Local bridge cache was kept."),
    ("remove", {"cache_cleanup": "deferred", "server_logout": "pending", "credentials_deleted": False},
     "Removed a@x.test. Local cache cleanup is deferred until the active sync exits. Server sign-out will retry."),
    ("remove", {"cache_cleanup": "deferred", "credentials_deleted": False},
     "Removed a@x.test. Local cache cleanup is deferred until the active sync exits."),
    ("remove", {"cache_cleared": True, "cache_cleanup": "cleared", "server_logout": "pending"},
     "Removed a@x.test. Local bridge cache for this account was deleted. Server sign-out will retry."),
])
def test_dashboard_messages_carry_the_notice_only_when_pending(action, fields, message):
    from silentsuite_bridge.web import _account_mutation_response

    reply = json.loads(_account_mutation_response(action, AccountOperationResult("a@x.test", True, **fields))[2])
    assert reply["message"] == message
    assert reply["serverLogout"] == fields.get("server_logout")
