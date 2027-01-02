"""The settings API: when it answers, what connecting a folder takes, and what it stores and says."""

import json
import re
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta
from pathlib import Path
from time import sleep

import nacl.signing
import pytest
from django.core.management import call_command
from django.core.management.base import CommandError
from django.db import DatabaseError, connection, connections, transaction
from django.db.migrations.executor import MigrationExecutor
from django.utils import timezone

from etebase_server.django import models
from etebase_server.fastapi import conftest, hosted, mfa_service, test_mfa_flow
from etebase_server.fastapi.conftest import AUTH_PREFIX, build_signed_response, decode_response, login_challenge
from etebase_server.fastapi.test_login_email_change import make_app_client, token_for
from etebase_server.fastapi.utils import msgpack_encode
from etebase_server.hosted_caldav.keys import read_keyring

from . import control, owner, sealing, worker
from .models import BackupConfig, BackupFile, BackupUser

pytestmark = pytest.mark.django_db(transaction=True)
user_factory = conftest.user_factory
user_salt = conftest.user_salt
signing_key = conftest.signing_key
login_pubkey = conftest.login_pubkey
encryption_pubkey = conftest.encryption_pubkey
mfa_env = test_mfa_flow.mfa_env

API = "/api/v1/cloud-backup/"
VECTORS = Path(__file__).parents[3] / "contracts/cloud-backup/target-digest-v1-vectors.json"
TARGET = {
    "kind": "webdav", "url": "https://cloud.example.org/private-folder", "username": "private-user",
    "password": "private-pässword", "nextcloud": False,
}
# In the addresses, logins, account names and file names of these tests. cloud.example.org may be shown.
PRIVATE = ("private", "alice", "/tmp/", "keyring", "silentsuite-backup-", "Basic ")


@pytest.fixture(autouse=True)
def private_logs(caplog):
    yield
    for record in caplog.get_records("call"):
        if record.name == "etebase_server.cloud_backup":
            assert re.fullmatch(r"cloud_backup=[a-z_]+", record.getMessage()) and not record.exc_info
        assert not any(word in record.getMessage() for word in PRIVATE), record.name


@pytest.fixture
def enabled(settings, tmp_path):
    """A self-hosted server that may use clouds in its own network."""
    ring = tmp_path / "keyring"
    call_command("hosted_caldav_keygen", str(ring))
    settings.ETEBASE_CLOUD_BACKUP_ENABLED = True
    settings.ETEBASE_CLOUD_BACKUP_ALLOW_PRIVATE = True
    settings.ETEBASE_CLOUD_BACKUP_KEYRING = str(ring)
    settings.ETEBASE_CLOUD_BACKUP_PUBLIC_KEY = str(sealing.public_key(read_keyring(ring)))
    return settings


@pytest.fixture
def client(settings, tmp_path, monkeypatch):
    return make_app_client(settings, tmp_path, monkeypatch)


class Account:
    def __init__(self, client, user, key):
        self.client, self.user, self.key = client, user, key
        self.headers = {
            "Authorization": f"Token {token_for(user)}",
            "Content-Type": "application/msgpack", "Accept": "application/msgpack",
        }
        self.challenge = None

    def send(self, method, path="", body=None):
        content = None if body is None else msgpack_encode(body)
        reply = self.client.request(method, API + path, content=content, headers=self.headers)
        assert reply.headers["cache-control"] == "no-store"
        assert not any(word.encode() in reply.content for word in PRIVATE)
        return reply

    def proof(self, target, /, *, action=owner.ACTION, key=None, **extra):
        # One challenge is valid for a minute, and asking for one is rate limited.
        self.challenge = self.challenge or login_challenge(self.client, self.user.username)[1]["challenge"]
        extra = {"target": owner.proof_digest(owner.WebDavTarget(**target)), **extra}
        return build_signed_response(
            username=self.user.username, challenge_bytes=self.challenge, signing_key=key or self.key, action=action,
            extra={name: value for name, value in extra.items() if value is not None},
        )

    def connect(self, _proof=None, _mfa=None, **changes):
        settings = {name: changes.pop(name) for name in ("intervalDays", "keep") if name in changes}
        target = {**TARGET, **changes}
        return self.send("PUT", body={**(_proof or self.proof(target, **(_mfa or {}))), "target": target, **settings})

    def view(self):
        reply = self.send("GET")
        assert reply.status_code == 200
        return decode_response(reply)

    @property
    def row(self):
        return BackupConfig.objects.get(pk=self.user.pk)


@pytest.fixture
def account(client, enabled, user_factory, signing_key):
    return Account(client, user_factory("alice-login", "alice@example.com"), signing_key)


def refused(reply, status, code):
    assert (reply.status_code, decode_response(reply)["code"]) == (status, code)


def test_the_signed_digest_matches_the_shared_vectors():
    vectors = [v for v in json.loads(VECTORS.read_text())["vectors"] if v["target"]["kind"] == "webdav"]
    assert len(vectors) >= 10
    for vector in vectors:
        assert owner.proof_digest(owner.WebDavTarget(**vector["target"])).hex() == vector["sha256"], vector["name"]


# When it is available


def everything_unavailable(account):
    replies = [
        account.send("GET"), account.connect(), account.send("PATCH", body={"keep": 3}),
        account.send("POST", "run/"), account.send("DELETE"),
    ]
    for reply in replies:
        refused(reply, 404, "unavailable")
    assert not BackupConfig.objects.exists() and not BackupUser.objects.exists()


def test_off_by_default(client, user_factory, signing_key, settings):
    assert not settings.ETEBASE_CLOUD_BACKUP_ENABLED
    assert not settings.ETEBASE_CLOUD_BACKUP_PUBLIC_KEY and not settings.ETEBASE_CLOUD_BACKUP_KEYRING
    everything_unavailable(Account(client, user_factory("alice-login"), signing_key))
    for options in ({}, {"once": True}):
        with pytest.raises(CommandError):
            call_command("cloud_backup_worker", **options)


@pytest.mark.parametrize("reason,stops_worker", [
    ("flag", True), ("public key", False), ("broken public key", False), ("read hook", True), ("write hook", True),
    ("private addresses with hosted plans", True), ("private addresses with hosted signup", True),
])
def test_unavailable(account, enabled, monkeypatch, reason, stops_worker):
    assert account.view()["config"] is None
    if reason == "flag":
        enabled.ETEBASE_CLOUD_BACKUP_ENABLED = False
    elif reason == "public key":
        enabled.ETEBASE_CLOUD_BACKUP_PUBLIC_KEY = ""
    elif reason == "broken public key":
        enabled.ETEBASE_CLOUD_BACKUP_PUBLIC_KEY = "1:private"
    elif reason == "read hook":
        monkeypatch.setattr(control, "PERMISSIONS_READ", [object()])
    elif reason == "write hook":
        monkeypatch.setattr(control, "PERMISSIONS_READWRITE", [object()])
    elif reason == "private addresses with hosted plans":
        monkeypatch.setattr(hosted, "enabled", lambda: True)
    else:
        enabled.ETEBASE_SIGNUP_MODE = "hosted-pass"
    everything_unavailable(account)
    if stops_worker:
        with pytest.raises(CommandError):
            call_command("cloud_backup_worker", once=True)


def test_worker_needs_its_keyring(account, enabled):
    enabled.ETEBASE_CLOUD_BACKUP_KEYRING += "-missing"
    for options in ({}, {"once": True}, {"public_key": True}):
        with pytest.raises(CommandError) as caught:
            call_command("cloud_backup_worker", **options)
        assert str(caught.value) == "Cannot load the backup keyring."


def test_limited_to_named_accounts(account, enabled, user_factory, signing_key):
    enabled.ETEBASE_CLOUD_BACKUP_ONLY = "Somebody, ALICE-login "
    assert account.connect().status_code == 204
    assert worker.claim()
    BackupConfig.objects.update(lease_until=None)
    refused(Account(account.client, user_factory("bob-login"), signing_key).send("GET"), 404, "unavailable")
    for names in ("somebody", " , "):
        enabled.ETEBASE_CLOUD_BACKUP_ONLY = names
        refused(account.send("GET"), 404, "unavailable")
        assert worker.claim() is None


def test_needs_a_session(client, enabled):
    for method, path in (("GET", ""), ("PUT", ""), ("PATCH", ""), ("POST", "run/"), ("DELETE", "")):
        reply = client.request(method, API + path)
        assert reply.status_code in (401, 403)
        assert reply.headers["cache-control"] == "no-store"
        reply = client.request(method, API + path, headers={"Authorization": "Token " + "x" * 40})
        assert reply.status_code == 401


# Connecting


def test_connect_stores_a_login_that_only_the_worker_can_open(account, enabled):
    before = timezone.now()
    assert account.connect().status_code == 204
    row = account.row
    ring = read_keyring(enabled.ETEBASE_CLOUD_BACKUP_KEYRING)
    assert sealing.open_sealed(ring, row.key_version, account.user.pk, row.generation, row.sealed) == TARGET
    stored = BackupConfig.objects.values().get()
    proof = owner.proof_digest(owner.WebDavTarget(**TARGET))
    assert row.target_digest != proof.hex()
    assert all(value != proof for value in stored.values())
    assert not any(word.encode() in bytes(row.sealed) for word in PRIVATE)
    assert not any(word in str(value) for name, value in stored.items() if name != "sealed" for word in PRIVATE)
    assert before <= row.next_run_at <= timezone.now()
    answer = account.view()
    assert datetime.fromisoformat(answer["config"].pop("nextRunAt")) == row.next_run_at
    assert answer == {
        "allowed": True, "allowPrivate": True, "kinds": ["webdav"], "google": None,
        "config": {
            "kind": "webdav", "host": "cloud.example.org", "intervalDays": 1, "keep": 7, "state": "checking",
            "error": "", "damaged": 0, "canDelete": True, "lastSuccessAt": None, "lastAttemptAt": None,
            "lastSize": None, "fileCount": 0,
        },
    }


def test_connect_with_own_schedule(account):
    assert account.connect(intervalDays=30, keep=60).status_code == 204
    assert (account.row.interval_days, account.row.keep) == (30, 60)
    for bad in ({"intervalDays": 2}, {"keep": 0}, {"keep": 61}, {"keep": "many"}):
        refused(account.connect(**bad), 422, "invalid_request")


@pytest.mark.parametrize("proof,status,code", [
    ({"key": nacl.signing.SigningKey(b"k" * 32)}, 401, "login_bad_signature"),
    ({"key": nacl.signing.SigningKey(b"k" * 32), "target": b"short"}, 401, "login_bad_signature"),
    ({"action": "changePassword"}, 400, "wrong_action"),
    ({"action": "login"}, 400, "wrong_action"),
    ({"action": "unknown"}, 400, "invalid_response"),
    ({"target": None}, 400, "invalid_response"),
    ({"target": b"short"}, 400, "wrong_target"),
])
def test_a_proof_that_does_not_fit_is_refused(account, proof, status, code):
    refused(account.connect(_proof=account.proof(TARGET, **proof)), status, code)
    assert not BackupConfig.objects.exists() and not BackupUser.objects.exists()


@pytest.mark.parametrize("change", [
    {"url": "https://attacker.example.org/private-folder"}, {"url": TARGET["url"] + "/"}, {"username": "private"},
    {"password": "private-pässword"}, {"nextcloud": True},
])
def test_a_proof_for_another_target_is_refused(account, change):
    refused(account.connect(_proof=account.proof(TARGET), **change), 400, "wrong_target")
    assert not BackupConfig.objects.exists()


def test_targets_that_are_refused(account):
    proof = account.proof(TARGET)
    for target, code in [
        ({name: value for name, value in TARGET.items() if name != "username"}, "invalid_request"),
        ({name: value for name, value in TARGET.items() if name != "nextcloud"}, "invalid_request"),
        ({**TARGET, "nextcloud": 1}, "invalid_request"), ({**TARGET, "username": b"private"}, "invalid_request"),
        ({**TARGET, "extra": "private"}, "invalid_request"),
        ({**TARGET, "kind": "gdrive"}, "unsupported_kind"), ({}, "unsupported_kind"),
    ]:
        refused(account.send("PUT", body={**proof, "target": target}), 400, code)
    refused(account.send("PUT", body={**proof, "target": "private"}), 422, "invalid_request")
    refused(account.send("PUT", body={"target": TARGET}), 422, "invalid_request")
    for change in ({"url": "ftp://private.example.org/"}, {"username": ""}, {"username": "private:user"},
                   {"password": ""}, {"url": "https://cloud.example.org/a/b/private", "nextcloud": True}):
        refused(account.connect(**change), 400, "invalid")
    assert not BackupConfig.objects.exists() and not BackupUser.objects.exists()


def test_private_addresses_need_the_operator(account, enabled):
    enabled.ETEBASE_CLOUD_BACKUP_ALLOW_PRIVATE = False
    assert not account.view()["allowPrivate"]
    for url in ("http://cloud.example.org/", "https://127.0.0.1/", "https://cloud.example.org:8443/"):
        refused(account.connect(url=url), 400, "invalid")
    assert account.connect().status_code == 204


def test_folder_link_needs_no_user_name(account):
    link = "https://cloud.example.org/s/AbCdEf123456789"
    assert account.connect(url=link, username="", nextcloud=True).status_code == 204
    digest = account.row.target_digest
    assert account.connect(url=link, username="private", nextcloud=True).status_code == 204
    assert account.row.target_digest == digest


def test_second_factor(account, mfa_env):
    secret = test_mfa_flow._enable_mfa(account.user)
    missing = account.connect()
    refused(missing, 401, "mfa_required")
    assert decode_response(missing)["methods"] == ["totp"]
    wrong = {"mfaMethod": "totp", "mfaCode": test_mfa_flow._wrong_code(secret)}
    refused(account.connect(_mfa=wrong), 401, "mfa_invalid_code")
    assert models.MfaRateLimitEvent.objects.filter(scope="mfa_cloud_backup").exists()
    assert not BackupConfig.objects.exists()
    right = {"mfaMethod": "totp", "mfaCode": test_mfa_flow._current_code(secret)}
    # What cannot work is refused before the code is used up.
    refused(account.connect(_mfa=right, password=""), 400, "invalid")
    assert account.connect(_mfa=right).status_code == 204
    refused(account.connect(_mfa=right), 401, "mfa_invalid_code")


def test_second_factor_enabled_during_the_request(account, mfa_env, monkeypatch):
    is_enabled = mfa_service.is_mfa_enabled

    def enabled_right_after(user):
        answer = is_enabled(user)
        if not answer:
            test_mfa_flow._enable_mfa(user)
        return answer

    monkeypatch.setattr(mfa_service, "is_mfa_enabled", enabled_right_after)
    refused(account.connect(), 401, "mfa_required")
    assert not BackupConfig.objects.exists() and not BackupUser.objects.exists()


@pytest.mark.postgres_only
def test_password_changed_during_the_request(account):
    account.proof(TARGET)
    with ThreadPoolExecutor(1) as pool:
        with transaction.atomic():
            info = models.UserInfo.objects.select_for_update().get(owner=account.user)
            pending = pool.submit(account.connect)
            for _ in range(100):
                with connection.cursor() as cursor:
                    cursor.execute("SELECT count(*) FROM pg_locks WHERE NOT granted")
                    if cursor.fetchone()[0]:
                        break
                sleep(0.1)
            else:
                pytest.fail("The request did not wait for the password change")
            info.loginPubkey = bytes(nacl.signing.SigningKey.generate().verify_key)
            info.save()
        refused(pending.result(timeout=20), 401, "login_bad_signature")
        pool.submit(connections.close_all).result()
    assert not BackupConfig.objects.exists()


def test_who_may_connect_on_the_hosted_service(account, enabled, monkeypatch):
    enabled.ETEBASE_CLOUD_BACKUP_ALLOW_PRIVATE = False
    plans = {account.user.pk: "free"}
    marker = models.HostedAccount.objects.create(user=account.user, legacy=False)
    monkeypatch.setattr(hosted, "enabled", lambda: True)
    monkeypatch.setattr(hosted, "_lookup", plans.__getitem__)
    assert account.view() == {
        "allowed": False, "allowPrivate": False, "kinds": ["webdav"], "google": None, "config": None,
    }
    refused(account.connect(), 403, "plan")
    assert not BackupConfig.objects.exists()
    plans[account.user.pk] = "premium"
    assert account.view()["allowed"] and account.connect().status_code == 204
    # Back on the free plan, the connection can still be seen and removed.
    plans[account.user.pk] = "free"
    assert account.view()["config"] and account.send("DELETE").status_code == 204
    marker.legacy = True
    marker.save()
    assert not account.view()["allowed"]
    refused(account.connect(), 403, "plan")

    def no_answer(_):
        raise hosted.unavailable()

    marker.legacy = False
    marker.save()
    monkeypatch.setattr(hosted, "_lookup", no_answer)
    refused(account.connect(), 503, "hosted_unavailable")


# Changing and removing the connection


def add_file(account, name="silentsuite-backup-20261225T093000Z-k3f9qz.ssbackup", state="verified"):
    return account.row.files.create(name=name, size=5, sha256="0" * 64, damaged=0, state=state)


def test_reconnect_keeps_the_list_of_files_for_the_same_folder_only(account):
    account.connect()
    add_file(account)
    now = timezone.now()
    BackupConfig.objects.update(
        state="error", error="unauthorized", checked=True, next_run_at=None, can_delete=False, attempts=3,
        last_success_at=now, last_size=5,
    )
    first = account.row
    assert account.connect(password="new private password").status_code == 204
    row = account.row
    assert row.generation != first.generation and bytes(row.sealed) != bytes(first.sealed)
    assert (row.state, row.error, row.checked, row.can_delete, row.attempts) == ("checking", "", False, True, 0)
    assert (row.last_success_at, row.last_size, row.files.count()) == (now, 5, 1)
    assert row.next_run_at
    BackupFile.objects.all().delete()
    for change in ({"username": "another private user"}, {"url": "https://cloud.example.org/private-other"}):
        account.connect()
        add_file(account)
        BackupConfig.objects.update(last_success_at=now, last_size=5)
        assert account.connect(**change).status_code == 204
        assert (account.row.last_success_at, account.row.last_size) == (None, None)
        assert not BackupFile.objects.exists()


def test_connect_limit_outlives_the_connection(account):
    for _ in range(control.CONNECTS):
        assert account.connect().status_code == 204
        assert account.send("DELETE").status_code == 204
        assert not BackupConfig.objects.exists()
    reply = account.connect()
    refused(reply, 429, "rate_limited")
    assert 86000 < int(reply.headers["retry-after"]) <= 86400
    assert not BackupConfig.objects.exists()
    BackupUser.objects.update(connect_window_start=timezone.now() - timedelta(hours=24))
    assert account.connect().status_code == 204
    assert BackupUser.objects.get().connect_count == 1


def test_run_limit_outlives_the_connection(account):
    refused(account.send("POST", "run/"), 404, "not_connected")
    account.connect()
    BackupConfig.objects.update(state="error", error="full", next_run_at=None, attempts=4, can_delete=False)
    assert account.send("POST", "run/").status_code == 204
    assert account.row.next_run_at <= timezone.now() and account.row.attempts == 0
    assert account.row.can_delete  # Worth another try when the user acts.
    account.send("DELETE")
    account.connect()
    reply = account.send("POST", "run/")
    refused(reply, 429, "rate_limited")
    assert 590 <= int(reply.headers["retry-after"]) <= 600
    BackupUser.objects.update(run_requested_at=timezone.now() - timedelta(minutes=10))
    assert account.send("POST", "run/").status_code == 204


def test_change_the_schedule(account):
    refused(account.send("PATCH", body={"keep": 3}), 404, "not_connected")
    account.connect(intervalDays=30)
    generation = account.row.generation
    later = timezone.now() + timedelta(days=20)
    BackupConfig.objects.update(next_run_at=later)
    assert account.send("PATCH", body={"keep": 3}).status_code == 204
    assert (account.row.keep, account.row.interval_days, account.row.next_run_at) == (3, 30, later)
    assert account.send("PATCH", body={"intervalDays": 1}).status_code == 204
    assert (account.row.keep, account.row.interval_days) == (3, 1)
    assert account.row.next_run_at <= timezone.now() + timedelta(days=1)
    assert account.row.generation == generation
    for bad in ({"keep": 0}, {"intervalDays": 3}, {"host": "private"}):
        refused(account.send("PATCH", body=bad), 422, "invalid_request")
    # A connection that waits for the user keeps waiting.
    BackupConfig.objects.update(next_run_at=None)
    assert account.send("PATCH", body={"intervalDays": 7}).status_code == 204
    assert account.row.next_run_at is None


@pytest.mark.parametrize("waiting", [False, True])
def test_password_change_makes_a_new_backup(account, waiting):
    account.connect()
    BackupConfig.objects.update(next_run_at=None if waiting else timezone.now() + timedelta(days=5))
    new = {"loginPubkey": bytes(nacl.signing.SigningKey.generate().verify_key), "encryptedContent": b"new"}
    body = account.proof(TARGET, action="changePassword", target=None, **new)
    reply = account.client.post(AUTH_PREFIX + "/change_password/", content=msgpack_encode(body), headers=account.headers)
    assert reply.status_code == 204
    if waiting:
        assert account.row.next_run_at is None
    else:
        assert account.row.next_run_at <= timezone.now()


def test_errors_hold_no_details(account, monkeypatch, caplog):
    for error in (DatabaseError, RuntimeError):
        def broken(user):
            raise error("Failing row contains (private-user, private-pässword)")
        monkeypatch.setattr(control, "view", broken)
        caplog.clear()
        refused(account.send("GET"), 503, "temporarily_unavailable")
        assert "cloud_backup=api_error" in caplog.text and "Failing" not in caplog.text


# Tables


def test_deleting_the_user_deletes_everything(account):
    account.connect()
    add_file(account)
    account.user.delete()
    for model in (BackupConfig, BackupFile, BackupUser):
        assert not model.objects.exists()


@pytest.mark.parametrize("offered", [True, False])
def test_billing_ends_the_backups_of_an_account_it_deletes(account, user_factory, settings, monkeypatch, offered):
    monkeypatch.setenv("ETEBASE_BILLING_LINK_PROOF_MACHINE_KEY", "machine-key")
    other = Account(account.client, user_factory("bob-login"), account.key)
    for one in (account, other):
        assert one.connect().status_code == 204
        add_file(one)
    settings.ETEBASE_CLOUD_BACKUP_ENABLED = offered

    def end(body, key="machine-key"):
        headers = {"X-Etebase-Billing-Key": key} if key else {}
        return account.client.post("/api/v1/billing/backup/end/", json=body, headers=headers).status_code

    mine = {"id": account.user.pk}
    assert [end(mine, None), end(mine, "wrong"), end({}), end({"id": str(account.user.pk)})] == [401, 401, 422, 422]
    assert BackupConfig.objects.count() == 2
    assert end(mine) == end(mine) == 200  # Billing may ask again.
    assert BackupConfig.objects.get().pk == BackupFile.objects.get().config_id == other.user.pk
    assert type(account.user).objects.filter(pk=account.user.pk).exists()


def test_migration_matches_the_models():
    call_command("makemigrations", "cloud_backup", check=True, dry_run=True, verbosity=1)


def test_upgrade_and_an_older_image_afterwards(account, user_factory, settings):
    tables = {model._meta.db_table for model in (BackupConfig, BackupFile, BackupUser)}
    before = [("cloud_backup", None)]
    executor = MigrationExecutor(connection)
    latest = executor.loader.graph.leaf_nodes()
    old = executor.loader.project_state([node for node in latest if node[0] != "cloud_backup"]).apps
    try:
        executor.migrate(before)
        assert not tables & set(connection.introspection.table_names())
    finally:
        MigrationExecutor(connection).migrate(latest)
    assert tables <= set(connection.introspection.table_names())

    assert account.connect().status_code == 204
    add_file(account)
    other = Account(account.client, user_factory("bob-login"), account.key)
    assert other.connect().status_code == 204
    add_file(other)
    # The older image does not know these tables, and must still be able to delete.
    old.get_model(settings.AUTH_USER_MODEL).objects.get(pk=account.user.pk).delete()
    assert BackupConfig.objects.count() == BackupFile.objects.count() == 2
    ticket = worker.claim()
    assert ticket.user_id == other.user.pk and worker.claim() is None
    worker.sweep()
    assert BackupConfig.objects.get().pk == BackupUser.objects.get().pk == other.user.pk
    assert BackupFile.objects.get().config_id == other.user.pk
