"""Synthetic local host-store acceptance. No test uses an actual OS credential store."""

import base64
import multiprocessing
import os
import shutil
import sqlite3
import sys
from contextlib import closing
from dataclasses import replace
from uuid import uuid4

import pytest

from silentsuite_bridge import external_host_store as storage
from silentsuite_bridge.external_host_store import HostScope, HostStore, StoreBusy, StoreError, StoreUnavailable

PASSWORD = "synthetic-store-app-password"
HREF = "/synthetic-store-resource.ics"
BODY = b"BEGIN:VCALENDAR\r\nSUMMARY:Synthetic store canary\r\nEND:VCALENDAR"
NAMESPACE = "synthetic-store-mapping"
SCOPE = HostScope("https://store.invalid", "synthetic-store-account", "aBcd_1", "c0ffee00-cafe-4000-8000-0123456789ab")


class MemoryKeyring:
    def __init__(self):
        self.items = {}
        self.locked = False
        self.fail_delete = False

    def get_password(self, service, user):
        if self.locked:
            raise RuntimeError(PASSWORD)
        return self.items.get((service, user))

    def set_password(self, service, user, value):
        assert not self.locked
        self.items[service, user] = value

    def delete_password(self, service, user):
        if self.fail_delete:
            raise RuntimeError(PASSWORD)
        del self.items[service, user]


@pytest.fixture
def keyring(monkeypatch):
    backend = MemoryKeyring()
    monkeypatch.setattr(storage, "_native_backend", lambda: backend)
    return backend


def assert_files_sealed(root, keyring):
    needles = [s.encode() for s in (PASSWORD, HREF, NAMESPACE, SCOPE.account, SCOPE.server)] + [BODY]
    for (service, _), value in keyring.items.items():
        if service.endswith(".key"):
            needles.extend([value.encode(), base64.b64decode(value)])
    files = [p for p in root.rglob("*") if p.is_file()]
    assert files
    for p in files:
        # Windows can refuse a read on the locked byte beyond EOF in an empty lock file.
        contents = p.read_bytes() if p.stat().st_size else b""
        artifact = str(p.relative_to(root)).encode() + contents
        assert all(needle not in artifact for needle in needles)


def test_scoped_reboot_disconnect_and_reconnect(tmp_path, keyring):
    store = HostStore(tmp_path)
    assert store.scopes(SCOPE.server, SCOPE.account) == ()
    with store.create(SCOPE, PASSWORD) as journal:
        journal.put(NAMESPACE, HREF, BODY)
        journal.put("sync", "cursor", b"page 1")
    store = HostStore(tmp_path)
    assert store.scopes(SCOPE.server, SCOPE.account) == (SCOPE,)
    assert store.scopes(SCOPE.server, "another-account") == ()
    for wrong in (replace(SCOPE, server="https://other.invalid"), replace(SCOPE, replica_uid="Abcd_1")):
        with pytest.raises(StoreUnavailable), store.open(wrong):
            pytest.fail("A foreign scope opened")
    with store.open(SCOPE) as journal:
        assert journal.password() == PASSWORD
        assert journal.enumerate(NAMESPACE) == ((HREF, BODY),)
        assert journal.get("other", HREF) is None
        journal.disconnect()
        with pytest.raises(StoreUnavailable):
            journal.password()
    assert PASSWORD not in keyring.items.values()
    with store.open(SCOPE) as journal:
        assert journal.get(NAMESPACE, HREF) == BODY
    with pytest.raises(StoreError), store.create(SCOPE, PASSWORD):
        pytest.fail("A disconnected generation was reused")
    fresh = replace(SCOPE, connection_id=str(uuid4()))
    with store.create(fresh, PASSWORD) as journal:
        assert journal.get(NAMESPACE, HREF) is None
    assert_files_sealed(tmp_path, keyring)


def test_copy_of_data_directory_cannot_resume_same_writer(tmp_path, keyring):
    home = tmp_path / "host"
    store = HostStore(home)
    with store.create(SCOPE, PASSWORD) as journal:
        journal.put(NAMESPACE, HREF, BODY)
    copied = tmp_path / "restored-elsewhere"
    shutil.copytree(home, copied)
    with store.open(SCOPE) as original:
        with pytest.raises(StoreUnavailable), HostStore(copied).open(SCOPE):
            pytest.fail("A cloned journal resumed the same host under a different lock")
        assert original.password() == PASSWORD


def test_wal_and_sqlite_backup_only_contain_sealed_rows(tmp_path, keyring):
    store = HostStore(tmp_path)
    with store.create(SCOPE, PASSWORD) as journal:
        journal.put(NAMESPACE, HREF, BODY)
    db = next(tmp_path.rglob("*.db"))
    with closing(sqlite3.connect(db)) as observer:
        assert observer.execute("PRAGMA journal_mode=WAL").fetchone() == ("wal",)
        with store.open(SCOPE) as journal:
            journal.put(NAMESPACE, HREF + "2", BODY)
            journal.delete(NAMESPACE, HREF)
            assert journal.enumerate(NAMESPACE) == ((HREF + "2", BODY),)
            # Closing the writer can checkpoint and unlink the WAL. Keep its actual frames for inspection.
            wal = db.with_name(db.name + "-wal")
            assert wal.stat().st_size > 32  # SQLite WAL header, followed by at least one frame.
            shutil.copyfile(wal, tmp_path / "synthetic.wal")
        with closing(sqlite3.connect(tmp_path / "synthetic.backup")) as backup:
            observer.backup(backup)
    assert_files_sealed(tmp_path, keyring)


def test_account_setup_lock_scopes_duplicate_admission(tmp_path):
    store = HostStore(tmp_path)
    with store.account_lock(SCOPE.server, SCOPE.account):
        with pytest.raises(StoreBusy), HostStore(tmp_path).account_lock(SCOPE.server, SCOPE.account):
            pytest.fail("A second setup entered the same account")
        with store.account_lock(SCOPE.server, "synthetic-other"):
            pass


def test_locked_keyring_and_lost_key_fail_closed(tmp_path, keyring):
    store = HostStore(tmp_path)
    with store.create(SCOPE, PASSWORD) as journal:
        journal.put(NAMESPACE, HREF, BODY)
    keyring.locked = True
    with pytest.raises(StoreUnavailable) as failure, store.open(SCOPE):
        pytest.fail("A cycle started while locked")
    assert PASSWORD not in str(failure.value)
    keyring.locked = False
    saved_keys = dict(keyring.items)
    keyring.items.clear()
    with pytest.raises(StoreUnavailable), store.open(SCOPE):
        pytest.fail("A missing key created a new journal")
    with pytest.raises(StoreError), store.create(SCOPE, PASSWORD):
        pytest.fail("Setup overwrote a sealed journal")
    keyring.items.update(saved_keys)
    with store.open(SCOPE) as journal:
        assert journal.get(NAMESPACE, HREF) == BODY
        keyring.locked = True
        with pytest.raises(StoreUnavailable):
            journal.password()


def test_missing_journal_with_surviving_credentials_never_reinitialized(tmp_path, keyring):
    store = HostStore(tmp_path)
    with store.create(SCOPE, PASSWORD) as journal:
        journal.put(NAMESPACE, HREF, BODY)
    db = next(tmp_path.rglob("*.db"))
    db.rename(db.with_suffix(".backup"))
    with pytest.raises(StoreUnavailable), store.open(SCOPE):
        pytest.fail("A missing journal opened")
    with pytest.raises(StoreError), store.create(SCOPE, PASSWORD):
        pytest.fail("Setup replaced a lost journal")
    assert not db.exists()
    assert_files_sealed(tmp_path, keyring)


def test_authentication_binds_row_and_identity(tmp_path, keyring):
    store = HostStore(tmp_path)
    with store.create(SCOPE, PASSWORD) as journal:
        journal.put(NAMESPACE, HREF, BODY)
        journal.put(NAMESPACE, HREF + "2", b"second body")
    db = next(tmp_path.rglob("*.db"))
    with closing(sqlite3.connect(db)) as conn, conn:
        # Keep valid ciphertext but attach it to another row.
        first, second = conn.execute("SELECT id, payload FROM records LIMIT 2")
        conn.execute("UPDATE records SET payload=? WHERE id=?", (first[1], second[0]))
    before = db.read_bytes()
    with pytest.raises(StoreUnavailable, match="authentication"), store.open(SCOPE):
        pytest.fail("A moved authenticated record was accepted")
    assert db.read_bytes() == before
    assert_files_sealed(tmp_path, keyring)


def test_transaction_and_disconnect_fence(tmp_path, keyring):
    store = HostStore(tmp_path)
    with store.create(SCOPE, PASSWORD) as journal:
        journal.put("cursor", "confirmed", b"first")
    with store.open(SCOPE) as journal:
        with pytest.raises(ValueError), journal.transaction():
            journal.put(NAMESPACE, HREF, BODY)
            with journal.transaction():
                journal.delete("cursor", "confirmed")
            raise ValueError
        assert journal.get("cursor", "confirmed") == b"first"
        assert not journal.enumerate(NAMESPACE)
        keyring.fail_delete = True
        with pytest.raises(StoreUnavailable):
            journal.disconnect()
        with pytest.raises(StoreUnavailable):
            journal.password()
    assert PASSWORD in keyring.items.values()
    with pytest.raises(StoreUnavailable), store.open(SCOPE):
        pytest.fail("Disconnect cleanup was skipped")
    keyring.fail_delete = False
    with store.open(SCOPE) as journal:
        assert journal.get("cursor", "confirmed") == b"first"
        with pytest.raises(StoreUnavailable):
            journal.password()
    assert PASSWORD not in keyring.items.values()


def test_setup_rollback_and_caller_errors_remain_distinguishable(tmp_path, keyring):
    store = HostStore(tmp_path)
    with pytest.raises(OSError, match="caller"), store.create(SCOPE, PASSWORD) as journal:
        journal.put(NAMESPACE, HREF, BODY)
        raise OSError("caller")
    assert PASSWORD not in keyring.items.values()
    with store.open(SCOPE) as journal:
        assert not journal.enumerate(NAMESPACE)
        with pytest.raises(StoreUnavailable):
            journal.password()


def _crash_in_batch(root, items, ready, proceed):
    backend = MemoryKeyring()
    backend.items = items
    storage._native_backend = lambda: backend
    with HostStore(root).open(SCOPE) as journal, journal.transaction():
        journal.put(NAMESPACE, HREF, BODY * 8000)
        journal.put("cursor", "confirmed", b"uncommitted")
        ready.set()
        if proceed.wait(20):
            os._exit(37)


def test_process_death_releases_lock_and_rolls_back_whole_batch(tmp_path, keyring):
    store = HostStore(tmp_path)
    with store.create(SCOPE, PASSWORD) as journal:
        journal.put("cursor", "confirmed", b"first")
    ctx = multiprocessing.get_context("spawn")
    ready, proceed = ctx.Event(), ctx.Event()
    child = ctx.Process(target=_crash_in_batch, args=(tmp_path, keyring.items, ready, proceed))
    child.start()
    try:
        assert ready.wait(20)
        with pytest.raises(StoreBusy), store.open(SCOPE):
            pytest.fail("A second writer started")
        assert list(tmp_path.rglob("*-journal"))
        assert_files_sealed(tmp_path, keyring)
        proceed.set()
        child.join(20)
        assert child.exitcode == 37
        assert_files_sealed(tmp_path, keyring)
    finally:
        if child.is_alive():
            child.terminate()
            child.join(10)
    with store.open(SCOPE) as journal:
        assert journal.get("cursor", "confirmed") == b"first"
        assert journal.get(NAMESPACE, HREF) is None
        assert journal.password() == PASSWORD


def test_native_selection_ignores_keyring_plugins(monkeypatch):
    monkeypatch.setenv("PYTHON_KEYRING_BACKEND", "untrusted.backend")
    backend = storage._native_backend()
    actual = type(backend).__mro__
    expected = {
        "linux": "keyring.backends.SecretService",
        "darwin": "keyring.backends.macOS",
        "win32": "keyring.backends.Windows",
    }[sys.platform]
    assert any(cls.__module__ == expected for cls in actual)


@pytest.mark.skipif(sys.platform != "linux", reason="Linux Secret Service headless behavior")
def test_headless_missing_service_and_locked_collection(tmp_path, monkeypatch):
    import secretstorage

    monkeypatch.setenv("DBUS_SESSION_BUS_ADDRESS", "unix:path=" + str(tmp_path / "absent.sock"))
    with pytest.raises(StoreUnavailable), HostStore(tmp_path).create(SCOPE, PASSWORD):
        pytest.fail("Missing Secret Service permitted setup")
    assert not list(tmp_path.rglob("*.db"))

    class Locked:
        def is_locked(self):
            return True

    class Bus:
        closed = False

        def close(self):
            self.closed = True

    bus = Bus()
    monkeypatch.setattr(secretstorage, "dbus_init", lambda: bus)
    monkeypatch.setattr(secretstorage, "Collection", lambda bus: Locked())
    with pytest.raises(StoreUnavailable, match="Unlock"):
        storage._native_backend().get_preferred_collection()
    assert bus.closed


# --- Saved client certificate password ---------------------------------------

from silentsuite_bridge import config as _config  # noqa: E402

_SERVER = ("dav.example.test", 8443, "/sync")
_BUNDLE = "a" * 64
_CLIENT_PASSWORD = "synthetic-client-password"


@pytest.fixture
def mtls_data(tmp_path, monkeypatch):
    monkeypatch.setattr(_config, "DATA_DIR", str(tmp_path / "data"))
    return tmp_path / "data"


def test_client_password_round_trip_binding_and_forget(keyring, mtls_data):
    assert storage.read_client_certificate_password(_SERVER, _BUNDLE) is None
    storage.save_client_certificate_password(_SERVER, _BUNDLE, _CLIENT_PASSWORD)
    (name, user), = keyring.items
    assert name.startswith("io.silentsuite.bridge.mtls.v1.") and user == "bridge"
    assert str(mtls_data) not in name
    assert storage.read_client_certificate_password(_SERVER, _BUNDLE) == _CLIENT_PASSWORD
    for server, bundle in ((("dav.example.test", 443, "/sync"), _BUNDLE), (_SERVER, "b" * 64)):
        assert storage.read_client_certificate_password(server, bundle) is None
    storage.save_client_certificate_password(_SERVER, "b" * 64, "replacement")
    assert len(keyring.items) == 1
    assert storage.read_client_certificate_password(_SERVER, _BUNDLE) is None
    assert storage.read_client_certificate_password(_SERVER, "b" * 64) == "replacement"
    storage.forget_client_certificate_password()
    assert keyring.items == {}
    storage.forget_client_certificate_password()


def test_client_password_entry_is_per_data_directory(keyring, tmp_path, monkeypatch):
    for name in ("one", "two"):
        monkeypatch.setattr(_config, "DATA_DIR", str(tmp_path / name))
        storage.save_client_certificate_password(_SERVER, _BUNDLE, name)
    assert len(keyring.items) == 2
    monkeypatch.setattr(_config, "DATA_DIR", str(tmp_path / "one"))
    storage.forget_client_certificate_password()
    monkeypatch.setattr(_config, "DATA_DIR", str(tmp_path / "two"))
    assert storage.read_client_certificate_password(_SERVER, _BUNDLE) == "two"


def test_locked_removal_is_marked_and_retried_before_reuse(keyring, mtls_data):
    storage.save_client_certificate_password(_SERVER, _BUNDLE, _CLIENT_PASSWORD)
    marker = mtls_data / ".mtls-removal-pending"
    keyring.fail_delete = True
    with pytest.raises(StoreUnavailable, match="pending"):
        storage.forget_client_certificate_password()
    assert marker.exists() and marker.read_bytes() == b""
    # Still pending: the saved password is not used and not replaced.
    with pytest.raises(StoreUnavailable):
        storage.read_client_certificate_password(_SERVER, _BUNDLE)
    with pytest.raises(StoreUnavailable):
        storage.save_client_certificate_password(_SERVER, _BUNDLE, "replacement")
    assert keyring.items
    keyring.fail_delete = False
    assert storage.read_client_certificate_password(_SERVER, _BUNDLE) is None
    assert keyring.items == {} and not marker.exists()


def test_unavailable_store_is_reported_without_secrets(mtls_data, monkeypatch):
    def unavailable():
        raise RuntimeError(_CLIENT_PASSWORD)

    monkeypatch.setattr(storage, "_native_backend", unavailable)
    with pytest.raises(StoreUnavailable) as exc:
        storage.save_client_certificate_password(_SERVER, _BUNDLE, _CLIENT_PASSWORD)
    assert _CLIENT_PASSWORD not in str(exc.value)
    assert (mtls_data / ".mtls-removal-pending").exists()


@pytest.mark.parametrize("server, bundle, kept", [
    (_SERVER, _BUNDLE, True),
    (("other.example.test", 8443, "/sync"), _BUNDLE, False),
    (_SERVER, "b" * 64, False),
    (None, None, False),  # settings.json now enrolls a PEM pair
])
def test_reconcile_deletes_a_password_the_enrollment_no_longer_matches(keyring, mtls_data, server, bundle, kept):
    storage.save_client_certificate_password(_SERVER, _BUNDLE, _CLIENT_PASSWORD)
    storage.reconcile_client_certificate_password(server, bundle)
    assert bool(keyring.items) is kept
