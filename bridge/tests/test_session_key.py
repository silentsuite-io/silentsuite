"""Keychain-held storage key for saved account sessions (opt-in).

Every account, session and key is synthetic and every path lives under the
test's own temporary directory. No test uses an actual OS credential store.
"""

import base64
import json
import logging
import os

import pytest

from silentsuite_bridge import (
    accounts,
    config,
    etebase_transport,
    external_host_store,
    session_key,
    session_renewal,
)
from silentsuite_bridge.radicale.creds import Credentials, CredentialsConflictError
from tests.test_session_renewal import FakeServer, blob

ALICE = "alice@example.com"
BOB = "bob@example.com"
SERVER = "https://server.test"
SESSION = "synthetic-alice-session-blob"
DESKTOP = session_key._desktop  # conftest turns it off for every test
BOB_SESSION = "synthetic-bob-session-blob"


class MemoryKeyring:
    """Fake native backend with the keyring API used by the credential store."""

    def __init__(self):
        self.items = {}
        self.locked = False
        self.fail_set = False
        self.fail_delete = False
        self.drop_writes = False
        self.calls = []

    def get_password(self, service, user):
        self.calls.append(("get", service))
        if self.locked:
            raise RuntimeError("synthetic locked " + service)
        return self.items.get((service, user))

    def set_password(self, service, user, value):
        self.calls.append(("set", service))
        if self.locked or self.fail_set:
            raise RuntimeError("synthetic set failure " + service)
        if not self.drop_writes:
            self.items[service, user] = value

    def delete_password(self, service, user):
        self.calls.append(("delete", service))
        if self.locked or self.fail_delete:
            raise RuntimeError("synthetic delete failure " + service)
        del self.items[service, user]


class FakeAccount:
    restored = []

    @classmethod
    def restore(cls, client, session, key):
        cls.restored.append((session, key))
        return cls()


class FakeClient:
    def __init__(self, name, url):
        self.url = url


@pytest.fixture()
def data_dir(tmp_path, monkeypatch):
    directory = tmp_path / "bridge-data"
    directory.mkdir()
    monkeypatch.setattr(config, "DATA_DIR", str(directory))
    monkeypatch.setattr(config, "CREDS_FILE", str(directory / "credentials.json"))
    monkeypatch.setattr(config, "SETTINGS_FILE", str(directory / "settings.json"))
    monkeypatch.delenv(session_key.KEY_FILE_ENV, raising=False)
    session_key.reset_cache()
    yield directory
    session_key.reset_cache()


@pytest.fixture()
def keyring(monkeypatch):
    backend = MemoryKeyring()
    monkeypatch.setattr(external_host_store, "_native_backend", lambda: backend)
    return backend


@pytest.fixture()
def creds_path(data_dir):
    return data_dir / "credentials.json"


def enable(data_dir, value=True):
    (data_dir / "settings.json").write_text(json.dumps({session_key.SETTING: value}))


def write_legacy(creds_path, sessions):
    creds = Credentials(str(creds_path))
    for user, session in sessions.items():
        creds.set_etebase(user, session, SERVER)
    creds.save()
    return creds


def stored(creds_path, user=ALICE):
    return json.loads(creds_path.read_text())["users"][user]["storedSession"]


def restore_session(value):
    FakeAccount.restored = []
    etebase_transport.restore(FakeAccount, FakeClient, SERVER, value)
    return FakeAccount.restored[-1][0]


def session_keys(keyring):
    return {
        service: value
        for (service, _), value in keyring.items.items()
        if service.startswith(session_key.SERVICE_PREFIX)
    }


def assert_invariant(creds_path, keyring):
    """A sealed entry never exists without a key that can be read back."""
    for user, entry in json.loads(creds_path.read_text())["users"].items():
        value = entry["storedSession"]
        if session_key.is_sealed(value):
            session_key.reset_cache()
            assert session_key.unseal(value) in {SESSION, BOB_SESSION}


# ---------------------------------------------------------------------------
# Switch off (default): unchanged behavior
# ---------------------------------------------------------------------------


def test_off_by_default_keeps_old_format_and_never_touches_credential_store(creds_path, keyring):
    write_legacy(creds_path, {ALICE: SESSION})
    session_key.migrate(Credentials(str(creds_path)))

    assert stored(creds_path) == SESSION
    assert keyring.calls == []
    assert session_key.status() == "off"
    assert restore_session(stored(creds_path)) == SESSION


def test_malformed_settings_leave_the_switch_off(data_dir, creds_path, keyring):
    (data_dir / "settings.json").write_text("{not json")
    write_legacy(creds_path, {ALICE: SESSION})

    assert session_key.enabled() is False
    assert stored(creds_path) == SESSION
    assert keyring.calls == []


# ---------------------------------------------------------------------------
# New desktop install: the first sign-in turns it on
# ---------------------------------------------------------------------------


def saved_settings(data_dir):
    path = data_dir / "settings.json"
    return json.loads(path.read_text()) if path.exists() else None


@pytest.fixture()
def desktop(monkeypatch):
    monkeypatch.setattr(session_key, "_desktop", lambda: True)


def test_first_sign_in_of_a_new_desktop_install_is_sealed_and_stays_on(desktop, data_dir, creds_path, keyring):
    (data_dir / "settings.json").write_text(json.dumps({"syncInterval": 900}))
    creds = write_legacy(creds_path, {ALICE: SESSION})

    assert saved_settings(data_dir) == {"syncInterval": 900, session_key.SETTING: True}
    assert restore_session(stored(creds_path)) == SESSION
    creds.set_etebase(BOB, BOB_SESSION, SERVER)
    creds.save()
    assert session_key.is_sealed(stored(creds_path, BOB))
    session_key.migrate(Credentials(str(creds_path)))
    assert_invariant(creds_path, keyring)
    assert session_key.status() == "on"


def test_an_existing_install_keeps_the_older_format_also_at_a_new_sign_in(desktop, data_dir, creds_path, keyring):
    creds_path.write_text(json.dumps({"users": {ALICE: {"storedSession": SESSION, "serverUrl": SERVER}}}))
    write_legacy(creds_path, {ALICE: "synthetic-next", BOB: BOB_SESSION})
    # Signed out of everything: the file stays, so this is no new install either.
    creds_path.write_text(json.dumps({"users": {}}))
    write_legacy(creds_path, {ALICE: SESSION})

    assert stored(creds_path) == SESSION
    assert saved_settings(data_dir) is None
    assert keyring.calls == []


def test_a_saved_choice_and_an_unreadable_one_are_kept(desktop, data_dir, creds_path, keyring):
    for settings in (json.dumps({session_key.SETTING: False}), "{not json"):
        (data_dir / "settings.json").write_text(settings)
        write_legacy(creds_path, {ALICE: SESSION})
        assert stored(creds_path) == SESSION
        assert (data_dir / "settings.json").read_text() == settings
        creds_path.unlink()
    assert keyring.calls == []


@pytest.mark.parametrize("failure", ["locked", "fail_set", "drop_writes"])
def test_a_store_that_does_not_work_leaves_a_new_install_off(desktop, failure, data_dir, creds_path, keyring):
    setattr(keyring, failure, True)
    write_legacy(creds_path, {ALICE: SESSION})

    assert stored(creds_path) == SESSION
    assert saved_settings(data_dir) is None
    assert session_key.status() == "off"


def test_a_choice_that_cannot_be_saved_leaves_no_key(desktop, data_dir, creds_path, keyring, monkeypatch):
    def refuse(_settings):
        raise OSError("synthetic")

    monkeypatch.setattr(config, "save_settings", refuse)
    write_legacy(creds_path, {ALICE: SESSION})

    assert stored(creds_path) == SESSION
    assert session_keys(keyring) == {}


def test_a_server_without_a_display_is_no_desktop(monkeypatch):
    for name in ("DISPLAY", "WAYLAND_DISPLAY"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setattr(session_key.sys, "platform", "linux")
    assert DESKTOP() is False
    monkeypatch.setenv("WAYLAND_DISPLAY", "wayland-0")
    assert DESKTOP() is True


# ---------------------------------------------------------------------------
# Switch on
# ---------------------------------------------------------------------------


def test_sign_in_stores_sealed_session_that_restores_to_the_same_session(data_dir, creds_path, keyring):
    enable(data_dir)
    write_legacy(creds_path, {ALICE: SESSION})

    value = stored(creds_path)
    assert session_key.is_sealed(value)
    assert SESSION not in creds_path.read_text()
    assert len(session_keys(keyring)) == 1
    assert session_key.status() == "on"
    assert restore_session(value) == SESSION


def test_each_write_uses_a_fresh_nonce_and_reuses_the_account_key(data_dir, creds_path, keyring):
    enable(data_dir)
    first = session_key.seal(SESSION, str(creds_path), ALICE)
    second = session_key.seal(SESSION, str(creds_path), ALICE)

    assert first != second
    assert first.split(".")[1] == second.split(".")[1]
    assert len(session_keys(keyring)) == 1


def test_profiles_and_accounts_get_distinct_keys(data_dir, creds_path, keyring):
    enable(data_dir)
    session_key.seal(SESSION, str(creds_path), ALICE)
    session_key.seal(BOB_SESSION, str(creds_path), BOB)
    session_key.seal(SESSION, str(data_dir / "other" / "credentials.json"), ALICE)

    assert len(session_keys(keyring)) == 3


def test_sealed_session_is_bound_to_its_key_id(data_dir, creds_path, keyring):
    enable(data_dir)
    alice = session_key.seal(SESSION, str(creds_path), ALICE)
    bob = session_key.seal(BOB_SESSION, str(creds_path), BOB)
    forged = ".".join([alice.split(".")[0], bob.split(".")[1], alice.split(".")[2]])

    with pytest.raises(session_key.SessionKeyMissing):
        session_key.unseal(forged)


def test_mtls_session_wrapper_is_sealed_whole(data_dir, creds_path, keyring, monkeypatch):
    enable(data_dir)
    wrapped = etebase_transport._SESSION_PREFIX + json.dumps([SERVER, SESSION], separators=(",", ":"))
    value = session_key.seal(wrapped, str(creds_path), ALICE)
    monkeypatch.setattr(etebase_transport, "_relay", lambda _url: None)

    assert session_key.unseal(value) == wrapped
    with pytest.raises(ValueError, match="no longer enrolled"):
        etebase_transport.restore(FakeAccount, FakeClient, SERVER, value)


def test_copied_data_folder_without_the_key_does_not_open(data_dir, creds_path, keyring):
    enable(data_dir)
    write_legacy(creds_path, {ALICE: SESSION})
    value = stored(creds_path)

    keyring.items.clear()
    session_key.reset_cache()

    with pytest.raises(session_key.SessionKeyMissing, match="Sign in again"):
        restore_session(value)


def test_locked_credential_store_fails_closed_without_rewriting(data_dir, creds_path, keyring):
    enable(data_dir)
    write_legacy(creds_path, {ALICE: SESSION})
    before = creds_path.read_bytes()
    session_key.reset_cache()
    keyring.locked = True

    with pytest.raises(session_key.SessionKeyLocked, match="Unlock the operating system credential store"):
        restore_session(stored(creds_path))
    session_key.migrate(Credentials(str(creds_path)))
    assert creds_path.read_bytes() == before

    keyring.locked = False
    assert restore_session(stored(creds_path)) == SESSION


def test_errors_never_carry_backend_details(data_dir, creds_path, keyring):
    enable(data_dir)
    keyring.locked = True
    with pytest.raises(session_key.SessionKeyError) as raised:
        session_key.seal(SESSION, str(creds_path), ALICE)

    assert "synthetic" not in str(raised.value)
    assert raised.value.__cause__ is None


def test_unavailable_store_keeps_old_format_and_says_so(data_dir, creds_path, keyring, caplog):
    enable(data_dir)
    keyring.locked = True

    with caplog.at_level(logging.WARNING):
        write_legacy(creds_path, {ALICE: SESSION})
        session_key.migrate(Credentials(str(creds_path)))

    assert stored(creds_path) == SESSION
    assert session_key.status() == "unavailable"
    assert "sessions stay in the older format" in caplog.text
    assert SESSION not in caplog.text


# ---------------------------------------------------------------------------
# Headless key file
# ---------------------------------------------------------------------------


def write_key_file(path):
    path.write_text(base64.b64encode(b"k" * 32).decode())
    return path


def test_key_file_is_an_explicit_opt_in_and_skips_the_credential_store(
    tmp_path, data_dir, creds_path, keyring, monkeypatch,
):
    key_file = write_key_file(tmp_path / "secret-key")
    monkeypatch.setenv(session_key.KEY_FILE_ENV, str(key_file))

    write_legacy(creds_path, {ALICE: SESSION})

    assert session_key.enabled() is True
    assert session_key.is_sealed(stored(creds_path))
    assert keyring.calls == []
    session_key.reset_cache()
    assert restore_session(stored(creds_path)) == SESSION


def test_key_file_inside_the_data_folder_is_refused(data_dir, creds_path, keyring, monkeypatch):
    key_file = write_key_file(data_dir / "secret-key")
    monkeypatch.setenv(session_key.KEY_FILE_ENV, str(key_file))

    write_legacy(creds_path, {ALICE: SESSION})

    assert stored(creds_path) == SESSION
    assert session_key.status() == "unavailable"


@pytest.mark.parametrize("content", [b"", b"not base64!", base64.b64encode(b"short")])
def test_malformed_key_file_is_unavailable(tmp_path, data_dir, creds_path, keyring, monkeypatch, content):
    key_file = tmp_path / "secret-key"
    key_file.write_bytes(content)
    monkeypatch.setenv(session_key.KEY_FILE_ENV, str(key_file))

    with pytest.raises(session_key.SessionKeyLocked):
        session_key.seal(SESSION, str(creds_path), ALICE)


def test_missing_key_file_fails_closed_for_sealed_sessions(tmp_path, data_dir, creds_path, keyring, monkeypatch):
    key_file = write_key_file(tmp_path / "secret-key")
    monkeypatch.setenv(session_key.KEY_FILE_ENV, str(key_file))
    write_legacy(creds_path, {ALICE: SESSION})
    key_file.unlink()
    session_key.reset_cache()

    with pytest.raises(session_key.SessionKeyLocked):
        restore_session(stored(creds_path))


# ---------------------------------------------------------------------------
# Migration of an existing credentials.json
# ---------------------------------------------------------------------------


def test_migration_seals_every_account_and_keeps_other_fields(data_dir, creds_path, keyring):
    creds = write_legacy(creds_path, {ALICE: SESSION, BOB: BOB_SESSION})
    creds.set_dav_password(ALICE, "00" * 16, "synthetic-hash")
    creds.mark_cache_cleanup("carol@example.com")
    creds.save()
    before = json.loads(creds_path.read_text())
    bindings = {user: creds.session_binding(user) for user in (ALICE, BOB)}
    enable(data_dir)

    session_key.migrate(Credentials(str(creds_path)))

    after = json.loads(creds_path.read_text())
    for user in (ALICE, BOB):
        assert session_key.is_sealed(after["users"][user]["storedSession"])
        # The same sign-in: calendars connected before the migration stay connected.
        assert after["users"][user].pop("sessionBinding") == bindings[user]
        before["users"][user].pop("storedSession")
        after["users"][user].pop("storedSession")
    assert after == before
    assert restore_session(stored(creds_path, BOB)) == BOB_SESSION


def test_migration_is_idempotent(data_dir, creds_path, keyring):
    write_legacy(creds_path, {ALICE: SESSION})
    enable(data_dir)
    session_key.migrate(Credentials(str(creds_path)))
    once = creds_path.read_bytes()

    session_key.migrate(Credentials(str(creds_path)))

    assert creds_path.read_bytes() == once


class InjectedCrash(BaseException):
    """Stands in for a process kill: not an Exception, so no handler swallows it."""


def _inject(step, monkeypatch, keyring, creds_path):
    if step == "key_write":
        monkeypatch.setattr(keyring, "set_password", _raise_crash)
    elif step == "key_readback":
        original = keyring.get_password
        state = {"sets": 0}
        real_set = keyring.set_password

        def counting_set(service, user, value):
            real_set(service, user, value)
            state["sets"] += 1

        def crash_after_set(service, user):
            if state["sets"]:
                raise InjectedCrash()
            return original(service, user)

        monkeypatch.setattr(keyring, "set_password", counting_set)
        monkeypatch.setattr(keyring, "get_password", crash_after_set)
    elif step == "seal_verify":
        monkeypatch.setattr(session_key, "_open", _raise_crash)
    elif step == "temp_write":
        real_dump = json.dump

        def crash_dump(content, stream, *args, **kwargs):
            real_dump(content, stream, *args, **kwargs)
            raise InjectedCrash()

        monkeypatch.setattr(json, "dump", crash_dump)
    elif step == "replace":
        real_replace = os.replace

        def crash_replace(src, dst):
            if str(dst) == str(creds_path):
                raise InjectedCrash()
            return real_replace(src, dst)

        monkeypatch.setattr(os, "replace", crash_replace)
    elif step == "directory_sync":
        monkeypatch.setattr(config, "_fsync_directory", _raise_crash)
    else:
        raise AssertionError(step)


def _raise_crash(*_args, **_kwargs):
    raise InjectedCrash()


@pytest.mark.parametrize(
    "step", ["key_write", "key_readback", "seal_verify", "temp_write", "replace", "directory_sync"]
)
def test_interrupted_migration_recovers_at_every_step(data_dir, creds_path, keyring, monkeypatch, step):
    write_legacy(creds_path, {ALICE: SESSION, BOB: BOB_SESSION})
    enable(data_dir)

    with monkeypatch.context() as crash:
        _inject(step, crash, keyring, creds_path)
        with pytest.raises(InjectedCrash):
            session_key.migrate(Credentials(str(creds_path)))

    # Restart: whatever reached disk restores the same accounts.
    session_key.reset_cache()
    assert_invariant(creds_path, keyring)
    for user, session in ((ALICE, SESSION), (BOB, BOB_SESSION)):
        assert restore_session(stored(creds_path, user)) == session
    keys_after_crash = session_keys(keyring)

    session_key.migrate(Credentials(str(creds_path)))

    session_key.reset_cache()
    assert all(session_key.is_sealed(stored(creds_path, user)) for user in (ALICE, BOB))
    assert restore_session(stored(creds_path)) == SESSION
    assert len(session_keys(keyring)) == 2
    for service, value in keys_after_crash.items():
        # A key written before the crash is adopted, never replaced.
        assert session_keys(keyring)[service] == value
    assert [p.name for p in data_dir.iterdir() if p.name.endswith(".tmp")] == []


def test_key_that_does_not_read_back_stops_migration(data_dir, creds_path, keyring):
    write_legacy(creds_path, {ALICE: SESSION})
    enable(data_dir)
    before = creds_path.read_bytes()
    keyring.drop_writes = True

    session_key.migrate(Credentials(str(creds_path)))

    assert creds_path.read_bytes() == before
    assert session_key.status() == "unavailable"


def test_conflicting_writer_skips_migration_until_next_start(data_dir, creds_path, keyring, monkeypatch):
    write_legacy(creds_path, {ALICE: SESSION})
    enable(data_dir)
    real_seal = session_key.seal

    def seal_while_another_process_writes(*args):
        other = Credentials(str(creds_path))
        other.content["users"][ALICE]["serverUrl"] = "https://other.test"
        other.save()
        return real_seal(*args)

    with monkeypatch.context() as patch:
        patch.setattr(session_key, "seal", seal_while_another_process_writes)
        with pytest.raises(CredentialsConflictError):
            session_key.migrate(Credentials(str(creds_path)))

    assert stored(creds_path) == SESSION
    session_key.migrate(Credentials(str(creds_path)))
    assert session_key.is_sealed(stored(creds_path))


# ---------------------------------------------------------------------------
# Turning the switch off (downgrade path)
# ---------------------------------------------------------------------------


def test_switch_off_rewrites_old_format_then_deletes_the_key(data_dir, creds_path, keyring):
    enable(data_dir)
    write_legacy(creds_path, {ALICE: SESSION})
    enable(data_dir, False)

    session_key.migrate(Credentials(str(creds_path)))

    assert stored(creds_path) == SESSION
    assert session_keys(keyring) == {}


def test_unreadable_settings_never_undo_the_protection(data_dir, creds_path, keyring, renewable, caplog):
    enable(data_dir)
    session_key.migrate(Credentials(str(creds_path)))
    before, keys = creds_path.read_bytes(), session_keys(keyring)
    (data_dir / "settings.json").write_text('{"sessionKeyProtection": true,}')
    session_key.reset_cache()

    with caplog.at_level(logging.WARNING):
        session_key.migrate(Credentials(str(creds_path)))

    assert creds_path.read_bytes() == before
    assert session_keys(keyring) == keys
    assert "settings file cannot be read" in caplog.text

    # Signing in again to the same account keeps it sealed too.
    write_legacy(creds_path, {ALICE: SESSION})
    assert session_key.is_sealed(stored(creds_path))
    assert restore_session(stored(creds_path)) == SESSION


def test_malformed_key_in_the_store_reports_unavailable(data_dir, creds_path, keyring):
    enable(data_dir)
    service = session_key.SERVICE_PREFIX + session_key.key_id(str(creds_path), ALICE)
    keyring.items[service, "bridge"] = "not a key"

    write_legacy(creds_path, {ALICE: SESSION})

    assert stored(creds_path) == SESSION
    assert session_key.status() == "unavailable"


def test_switch_off_interrupted_after_save_leaves_only_a_harmless_key(data_dir, creds_path, keyring):
    enable(data_dir)
    write_legacy(creds_path, {ALICE: SESSION})
    enable(data_dir, False)
    keyring.fail_delete = True

    session_key.migrate(Credentials(str(creds_path)))

    assert stored(creds_path) == SESSION
    assert len(session_keys(keyring)) == 1
    assert restore_session(stored(creds_path)) == SESSION


def switch_off_without_folder_sync(data_dir, creds_path, monkeypatch):
    """Turn the switch off while the folder sync fails; returns the sealed file from before."""
    enable(data_dir)
    write_legacy(creds_path, {ALICE: SESSION})
    sealed_file = creds_path.read_bytes()
    enable(data_dir, False)
    session_key.reset_cache()

    def refuse(_directory):
        raise OSError("synthetic sync failure")

    with monkeypatch.context() as patch:
        patch.setattr(config, "_fsync_directory", refuse)
        session_key.migrate(Credentials(str(creds_path)))
    session_key.reset_cache()
    return sealed_file


def test_switch_off_keeps_the_key_when_the_folder_sync_fails(data_dir, creds_path, keyring, monkeypatch, caplog):
    with caplog.at_level(logging.WARNING):
        sealed_file = switch_off_without_folder_sync(data_dir, creds_path, monkeypatch)

    assert stored(creds_path) == SESSION
    (key,) = session_keys(keyring).values()
    assert "The session key is kept" in caplog.text
    for private in (key, SESSION, ALICE, str(data_dir), session_key.key_id(str(creds_path), ALICE)):
        assert private not in caplog.text

    # A power loss brings back the sealed file: it still opens, and the next start finishes the change.
    creds_path.write_bytes(sealed_file)
    assert restore_session(stored(creds_path)) == SESSION
    session_key.migrate(Credentials(str(creds_path)))

    assert stored(creds_path) == SESSION
    assert session_keys(keyring) == {}


def test_key_kept_after_a_failed_sync_is_reused_and_then_deleted(data_dir, creds_path, keyring, monkeypatch):
    switch_off_without_folder_sync(data_dir, creds_path, monkeypatch)
    kept = session_keys(keyring)
    assert len(kept) == 1
    keyring.calls.clear()
    session_key.migrate(Credentials(str(creds_path)))  # The next start, still off.
    assert keyring.calls == []

    enable(data_dir)
    session_key.migrate(Credentials(str(creds_path)))
    assert session_key.is_sealed(stored(creds_path))
    assert session_keys(keyring) == kept

    enable(data_dir, False)
    session_key.migrate(Credentials(str(creds_path)))
    assert stored(creds_path) == SESSION
    assert session_keys(keyring) == {}


def test_switch_off_deletes_the_key_where_folders_cannot_be_synced(data_dir, creds_path, keyring, monkeypatch):
    """Windows has no folder sync; that is not a failed one."""
    enable(data_dir)
    write_legacy(creds_path, {ALICE: SESSION})
    enable(data_dir, False)
    monkeypatch.setattr(config, "_fsync_directory", lambda _directory: False)

    session_key.migrate(Credentials(str(creds_path)))

    assert stored(creds_path) == SESSION
    assert session_keys(keyring) == {}


def test_switch_off_with_locked_store_keeps_sealed_session(data_dir, creds_path, keyring):
    enable(data_dir)
    write_legacy(creds_path, {ALICE: SESSION})
    enable(data_dir, False)
    session_key.reset_cache()
    keyring.locked = True
    before = creds_path.read_bytes()

    session_key.migrate(Credentials(str(creds_path)))

    assert creds_path.read_bytes() == before


# ---------------------------------------------------------------------------
# Refresh grant and session renewal
# ---------------------------------------------------------------------------

TOKEN, NEXT_TOKEN = "A" * 40, "B" * 40


@pytest.fixture()
def renewable(creds_path):
    """Save a session with a refresh grant, in whatever form the switch asks for."""
    creds = Credentials(str(creds_path))
    creds.set_etebase(ALICE, blob(TOKEN), SERVER, "grant-1")
    creds.save()
    return creds


def entry(creds_path):
    return json.loads(creds_path.read_text())["users"][ALICE]


def renew(creds_path, monkeypatch, **server):
    server = FakeServer(**server)
    monkeypatch.setattr(session_renewal, "_auth_call", server)
    monkeypatch.setattr(session_renewal, "_origin_route", lambda url, _relayed: (url, None))
    return session_renewal.renew(ALICE, SERVER, TOKEN, creds_path=str(creds_path)), server


def test_migration_seals_the_grant_and_switching_off_restores_it(data_dir, creds_path, keyring, renewable):
    binding = renewable.session_binding(ALICE)
    enable(data_dir)

    session_key.migrate(Credentials(str(creds_path)))

    assert "grant-1" not in creds_path.read_text()
    assert session_key.unseal(entry(creds_path)["refreshToken"], session_key.GRANT) == "grant-1"
    assert Credentials(str(creds_path)).session_binding(ALICE) == binding

    enable(data_dir, False)
    session_key.migrate(Credentials(str(creds_path)))

    assert entry(creds_path)["storedSession"] == renewable.get_etebase(ALICE)
    assert entry(creds_path)["refreshToken"] == "grant-1"
    assert Credentials(str(creds_path)).session_binding(ALICE) == binding
    assert session_keys(keyring) == {}


def test_sign_in_seals_the_grant(data_dir, creds_path, keyring):
    enable(data_dir)
    creds = Credentials(str(creds_path))
    creds.set_etebase(ALICE, blob(TOKEN), SERVER, "grant-1")
    creds.save()

    assert "grant-1" not in creds_path.read_text()
    assert session_key.unseal(entry(creds_path)["refreshToken"], session_key.GRANT) == "grant-1"


def test_a_session_does_not_open_as_a_grant(data_dir, creds_path, keyring):
    enable(data_dir)
    sealed = session_key.seal(SESSION, str(creds_path), ALICE)

    with pytest.raises(session_key.SessionKeyMissing):
        session_key.unseal(sealed, session_key.GRANT)


def test_renewal_opens_the_grant_and_stores_the_new_pair_sealed(data_dir, creds_path, keyring, renewable, monkeypatch):
    enable(data_dir)
    session_key.migrate(Credentials(str(creds_path)))
    binding = Credentials(str(creds_path)).session_binding(ALICE)

    renewed, server = renew(creds_path, monkeypatch)

    assert server.calls == [("refresh_session/", "Refresh grant-1")]
    # The value the caller caches is the one on disk, so the next lookup reuses it.
    assert renewed == entry(creds_path)["storedSession"]
    assert session_key.is_sealed(renewed)
    assert session_renewal.session_token(renewed) == NEXT_TOKEN
    assert "grant-2" not in creds_path.read_text()
    assert session_key.unseal(entry(creds_path)["refreshToken"], session_key.GRANT) == "grant-2"
    assert Credentials(str(creds_path)).session_binding(ALICE) == binding


@pytest.mark.parametrize("change", ["store locks", "switch turned off"])
def test_renewal_of_a_sealed_session_never_writes_the_old_format(
    data_dir, creds_path, keyring, renewable, monkeypatch, change,
):
    enable(data_dir)
    session_key.migrate(Credentials(str(creds_path)))
    if change == "store locks":
        keyring.locked = True
    else:
        enable(data_dir, False)

    renewed, _ = renew(creds_path, monkeypatch)

    assert session_key.is_sealed(renewed)
    assert session_key.is_sealed(entry(creds_path)["refreshToken"])


def test_renewal_before_the_restart_keeps_the_old_format(data_dir, creds_path, keyring, renewable, monkeypatch):
    enable(data_dir)

    renewed, _ = renew(creds_path, monkeypatch)

    assert session_renewal.session_token(renewed) == NEXT_TOKEN
    assert entry(creds_path)["refreshToken"] == "grant-2"
    assert keyring.calls == []


def test_refused_grant_is_cleared_and_the_session_stays_sealed(data_dir, creds_path, keyring, renewable, monkeypatch):
    enable(data_dir)
    session_key.migrate(Credentials(str(creds_path)))
    sealed = entry(creds_path)["storedSession"]

    renewed, _ = renew(creds_path, monkeypatch, refresh=(401, {}))

    assert renewed is None
    assert "refreshToken" not in entry(creds_path)
    assert entry(creds_path)["storedSession"] == sealed


def test_migration_waits_for_a_renewal_in_progress(data_dir, creds_path, keyring, renewable, monkeypatch):
    enable(data_dir)
    monkeypatch.setattr(session_renewal, "_LOCK_WAIT", 0)

    with session_renewal.renewal_lock(str(creds_path)), pytest.raises(OSError, match="renewal is busy"):
        session_key.migrate(Credentials(str(creds_path)))

    assert entry(creds_path)["refreshToken"] == "grant-1"
    assert session_keys(keyring) == {}


def test_key_replaced_by_another_process_is_read_again(data_dir, creds_path, keyring):
    """Another process signs out and in: this one still remembers the deleted key."""
    enable(data_dir)
    write_legacy(creds_path, {ALICE: SESSION})
    remembered = dict(session_key._keys)
    session_key.forget(str(creds_path), ALICE, stored(creds_path))
    write_legacy(creds_path, {ALICE: SESSION})
    session_key._keys.update(remembered)

    assert session_key.unseal(stored(creds_path)) == SESSION


def test_sign_in_never_uses_a_key_that_only_this_process_remembers(data_dir, creds_path, keyring):
    enable(data_dir)
    write_legacy(creds_path, {ALICE: SESSION})
    keyring.items.clear()

    write_legacy(creds_path, {ALICE: SESSION})

    assert_invariant(creds_path, keyring)


# ---------------------------------------------------------------------------
# Sign-out and remove account
# ---------------------------------------------------------------------------


@pytest.fixture()
def isolated_accounts(monkeypatch):
    monkeypatch.setattr(accounts, "_account_epochs", {})
    monkeypatch.setattr(accounts, "_pending_cache_cleanups", set())
    monkeypatch.setattr(accounts, "stop_sync_thread", lambda _user: True)
    monkeypatch.setattr(accounts, "forget_etesync_user", lambda _user: None)
    monkeypatch.setattr(accounts, "_external_calendar_idle", lambda _server, _user: True)


def test_sign_out_deletes_the_entry_first_and_the_key_second(
    data_dir, creds_path, keyring, isolated_accounts, monkeypatch,
):
    enable(data_dir)
    write_legacy(creds_path, {ALICE: SESSION, BOB: BOB_SESSION})
    entry_present_at_delete = []
    real_delete = keyring.delete_password

    def observed_delete(service, user):
        entry_present_at_delete.append(ALICE in json.loads(creds_path.read_text())["users"])
        real_delete(service, user)

    monkeypatch.setattr(keyring, "delete_password", observed_delete)

    accounts.logout_account(ALICE)

    assert entry_present_at_delete == [False]
    assert ALICE not in json.loads(creds_path.read_text())["users"]
    assert len(session_keys(keyring)) == 1
    session_key.reset_cache()
    assert restore_session(stored(creds_path, BOB)) == BOB_SESSION


def test_sign_out_succeeds_when_the_key_cannot_be_deleted(data_dir, creds_path, keyring, isolated_accounts, caplog):
    enable(data_dir)
    write_legacy(creds_path, {ALICE: SESSION})
    keyring.fail_delete = True

    with caplog.at_level(logging.WARNING):
        result = accounts.logout_account(ALICE)

    assert result.existed is True
    assert ALICE not in json.loads(creds_path.read_text())["users"]
    assert "Could not delete the session key" in caplog.text
    assert "while session key protection is on" in caplog.text


def test_sign_out_ends_the_sealed_session_on_the_server(
    data_dir, creds_path, keyring, isolated_accounts, renewable, monkeypatch,
):
    enable(data_dir)
    session_key.migrate(Credentials(str(creds_path)))
    server = FakeServer()
    monkeypatch.setattr(session_renewal, "_auth_call", server)
    monkeypatch.setattr(session_renewal, "_origin_route", lambda url, _relayed: (url, None))

    accounts.logout_account(ALICE)

    assert server.calls == [("logout/", "Refresh grant-1")]
    assert session_keys(keyring) == {}


def test_sign_out_of_old_format_session_with_switch_off_never_touches_the_store(creds_path, keyring, isolated_accounts):
    write_legacy(creds_path, {ALICE: SESSION})

    accounts.logout_account(ALICE)

    assert keyring.calls == []


@pytest.mark.parametrize("protection_on", [False, True])
def test_sign_out_with_a_key_kept_after_a_failed_sync(
    data_dir, creds_path, keyring, isolated_accounts, monkeypatch, protection_on,
):
    switch_off_without_folder_sync(data_dir, creds_path, monkeypatch)
    kept = session_keys(keyring)
    assert len(kept) == 1
    enable(data_dir, protection_on)

    assert accounts.logout_account(ALICE).existed is True

    assert ALICE not in json.loads(creds_path.read_text())["users"]
    assert session_keys(keyring) == ({} if protection_on else kept)

    # Signing in again works either way, and a sign-out with the setting on leaves no key.
    enable(data_dir)
    write_legacy(creds_path, {ALICE: SESSION})
    session_key.reset_cache()
    assert restore_session(stored(creds_path)) == SESSION
    accounts.logout_account(ALICE)
    assert session_keys(keyring) == {}


def test_sign_in_again_after_sign_out_works(data_dir, creds_path, keyring, isolated_accounts):
    enable(data_dir)
    write_legacy(creds_path, {ALICE: SESSION})
    accounts.logout_account(ALICE)

    write_legacy(creds_path, {ALICE: SESSION})

    session_key.reset_cache()
    assert restore_session(stored(creds_path)) == SESSION
    assert len(session_keys(keyring)) == 1


def test_server_start_migrates_after_cleanup_and_before_credential_checks(data_dir, monkeypatch):
    from silentsuite_bridge import __main__ as bridge_main

    calls = []
    monkeypatch.setattr(accounts, "resume_pending_cache_cleanups", lambda: calls.append("resume"))
    monkeypatch.setattr(session_key, "migrate", lambda _creds: calls.append("migrate"))
    monkeypatch.setattr(bridge_main, "check_credentials", lambda open_browser=True: calls.append("check") or False)

    assert bridge_main._prepare_server_start(open_browser=False) is False
    assert calls == ["resume", "migrate", "check"]


def test_server_start_defers_migration_on_conflict(data_dir, monkeypatch, caplog):
    from silentsuite_bridge import __main__ as bridge_main

    def conflict(_creds):
        raise CredentialsConflictError("synthetic conflict")

    monkeypatch.setattr(session_key, "migrate", conflict)

    with caplog.at_level(logging.WARNING):
        bridge_main._migrate_session_storage()

    assert "Session storage migration deferred (CredentialsConflictError)" in caplog.text


# ---------------------------------------------------------------------------
# Dashboard: Experimental setting
# ---------------------------------------------------------------------------


def test_dashboard_setting_defaults_off_and_saves(data_dir, monkeypatch):
    from silentsuite_bridge.web import Web, _dashboard_csrf_token
    from tests.test_web_dashboard import _get_environ, _post_environ

    settings_file = data_dir / "settings.json"
    original = {"network": {"listenPort": 45123}}
    settings_file.write_text(json.dumps(original), encoding="utf-8")
    web = Web.__new__(Web)
    route = "/.web/api/settings"

    def post(body, csrf=None):
        return web.post(_post_environ(body=json.dumps(body).encode(), csrf_token=csrf), "", route, None)

    status, _, response = web.get(_get_environ(), "", route, None)
    assert status == 200
    assert json.loads(response)[session_key.SETTING] is False
    assert json.loads(response)["sessionKeyStatus"] == "off"
    assert post({session_key.SETTING: True})[0] == 403
    assert post({session_key.SETTING: "true"}, _dashboard_csrf_token)[0] == 400
    assert json.loads(settings_file.read_text(encoding="utf-8")) == original

    for wanted in (True, False):
        status, _, response = post({session_key.SETTING: wanted}, _dashboard_csrf_token)
        assert status == 200 and json.loads(response)[session_key.SETTING] is wanted
        assert json.loads(settings_file.read_text(encoding="utf-8")) == {**original, session_key.SETTING: wanted}
        assert session_key.enabled() is wanted


@pytest.mark.parametrize("enabled", [False, True])
def test_dashboard_card_renders_the_saved_setting(data_dir, keyring, enabled):
    from silentsuite_bridge.web import _render_dashboard

    if enabled:
        enable(data_dir)
    html = _render_dashboard()

    checked = " checked" if enabled else ""
    assert (
        f'<input type="checkbox" id="sessionKeyProtection" onchange="updateSessionKeyProtection(this)"{checked}>'
        " Keep the sign-in key in this computer's credential store</label>"
    ) in html
    assert ">Sign-in key</h4>" in html
    assert 'id="sessionKeyStatus"' not in html
    assert "{{SESSION_KEY" not in html


def test_dashboard_says_when_the_credential_store_is_unavailable(data_dir, creds_path, keyring):
    from silentsuite_bridge.web import _render_dashboard

    enable(data_dir)
    keyring.locked = True
    with pytest.raises(session_key.SessionKeyLocked):
        session_key.seal(SESSION, str(creds_path), ALICE)

    html = _render_dashboard()

    assert "Unlock the credential store or check the key file, then restart the Bridge." in html


def test_dashboard_setting_is_fixed_while_a_key_file_is_set(tmp_path, data_dir, monkeypatch):
    from silentsuite_bridge.web import _render_dashboard

    monkeypatch.setenv(session_key.KEY_FILE_ENV, str(write_key_file(tmp_path / "secret-key")))

    assert 'onchange="updateSessionKeyProtection(this)" checked disabled>' in _render_dashboard()


def test_dashboard_toggle_reports_and_reverts_a_failed_save(data_dir):
    import subprocess

    from silentsuite_bridge.web import _render_dashboard
    from tests.test_web_dashboard import NODE, _extract_js_function

    if NODE is None:
        pytest.skip("node is required to execute dashboard JavaScript")
    html = _render_dashboard()
    names = ("handleJsonResponse", "updateSessionKeyProtection")
    functions = "\n".join(_extract_js_function(html, name) for name in names)
    harness = r"""
const assert = require('node:assert/strict');
const elements = {
    sessionKeyProtection: {checked: true, disabled: false},
    sessionKeySaveStatus: {textContent: '', style: {}},
};
global.document = {getElementById: (id) => elements[id]};
global.window = {SILENTSUITE_DASHBOARD_CSRF: 'csrf-test'};
const reply = (ok, body) => ({ok, status: ok ? 200 : 500, json: async () => body});
(async () => {
    const box = elements.sessionKeyProtection;
    global.fetch = async (url, options) => {
        assert.equal(url, '/.web/api/settings');
        assert.deepEqual(JSON.parse(options.body), {sessionKeyProtection: true});
        return reply(true, {ok: true, sessionKeyProtection: true});
    };
    await updateSessionKeyProtection(box);
    assert.equal(box.checked, true);
    assert.equal(box.disabled, false);
    assert.equal(elements.sessionKeySaveStatus.textContent, 'Saved');

    box.checked = false;
    global.fetch = async () => reply(false, {error: 'Could not save the sign-in key setting'});
    await updateSessionKeyProtection(box);
    assert.equal(box.checked, true);
    assert.equal(box.disabled, false);
    assert.equal(elements.sessionKeySaveStatus.textContent, 'Not saved: Could not save the sign-in key setting');
})().catch((error) => { console.error(error); process.exit(1); });
"""
    result = subprocess.run([NODE, "-e", functions + harness], capture_output=True, text=True, timeout=30)
    assert result.returncode == 0, result.stderr
