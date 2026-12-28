"""Hosted erasure through the public and machine endpoints, with synthetic accounts only."""

from datetime import timedelta
from uuid import uuid4

import nacl.signing
import pytest
from django.core.files.base import ContentFile
from django.core.management import call_command
from django.db import connection
from django.utils import timezone

from etebase_server import mfa
from etebase_server.django import models as m
from etebase_server.django.test_user_deletion import _collection_with_member
from etebase_server.django.token_auth.models import AuthToken
from etebase_server.fastapi import hosted_uploads
from etebase_server.fastapi.conftest import build_signed_response, login_challenge
from etebase_server.fastapi.routers.collection import collection_list_common
from etebase_server.fastapi.test_hosted_plan import create
from etebase_server.fastapi.test_login_email_change import MACHINE_KEY, _enable_mfa_for, make_app_client, token_for
from etebase_server.fastapi.utils import msgpack_encode

pytestmark = pytest.mark.django_db(transaction=True)
BASE = "/api/v1/billing/deletion/"
EMAIL = "internal-qa-erase@example.com"


@pytest.fixture
def client(settings, tmp_path, monkeypatch):
    monkeypatch.setenv("ETEBASE_HOSTED_PLAN_URL", "http://unused.invalid/internal/hosted-access")
    monkeypatch.setenv("ETEBASE_HOSTED_ERASURE", "1")
    return make_app_client(settings, tmp_path, monkeypatch, raise_server_exceptions=True)


@pytest.fixture
def owner(user_factory):
    user = user_factory(EMAIL, EMAIL)
    m.HostedAccount.objects.create(user=user, legacy=True)
    return user


def machine(client, action, binding, expected=200, **extra):
    response = client.post(BASE + action + "/", json={**binding, **extra}, headers={"X-Etebase-Billing-Key": MACHINE_KEY})
    assert response.status_code == expected
    return response.json() if expected == 200 else None


def begin(client, owner):
    binding = dict(id=owner.pk, billingId=str(uuid4()), epoch=1, operationId=str(uuid4()))
    reply = machine(client, "begin", binding, username=owner.username)
    assert reply == {**binding, "username": owner.username, "loginVersion": 0, "state": "pending"}
    return {**binding, "loginVersion": 0}


def authorize(client, owner, binding, key, *, token=None, action="deleteAccount", **extra):
    challenge = login_challenge(client, owner.username)[1]["challenge"]
    body = build_signed_response(
        username=owner.username, signing_key=key, challenge_bytes=challenge, action=action,
        extra={"operationId": binding["operationId"], **extra},
    )
    return client.post(BASE + "authorize/", content=msgpack_encode(body), headers={
        "Content-Type": "application/msgpack", "Authorization": "Token " + (token or token_for(owner)),
    })


def reserve(client, owner, key):
    binding = begin(client, owner)
    proof = authorize(client, owner, binding, key).json()["deletionProof"]
    assert machine(client, "reserve", binding, deletionProof=proof)["state"] == "reserved"
    return binding, proof


def test_disabled_and_cross_account(client, owner, user_factory, signing_key, monkeypatch):
    binding = begin(client, owner)
    other = user_factory("internal-qa-other@example.com", "internal-qa-other@example.com")
    assert authorize(client, owner, binding, signing_key, token=token_for(other)).status_code == 409
    assert authorize(client, owner, binding, signing_key, action="login").status_code == 401
    assert authorize(client, owner, binding, nacl.signing.SigningKey.generate()).status_code == 401
    proof = authorize(client, owner, binding, signing_key).json()["deletionProof"]
    assert authorize(client, owner, binding, signing_key).status_code == 409
    assert client.post(BASE + "reserve/", json={**binding, "deletionProof": proof}).status_code == 401
    for wrong in (dict(id=other.pk), dict(epoch=2), dict(billingId=str(uuid4())), dict(loginVersion=1)):
        machine(client, "reserve", binding, 409, deletionProof=proof, **wrong)
    machine(client, "reserve", binding, 409, deletionProof="x" * 43)
    machine(client, "accept", binding, 409)
    monkeypatch.delenv("ETEBASE_HOSTED_ERASURE")
    machine(client, "reserve", binding, 503, deletionProof=proof)
    assert not m.HeldUsername.objects.exists()


def test_mfa_required_and_generation_bound(client, owner, signing_key, settings):
    secret = _enable_mfa_for(owner, settings)
    binding = begin(client, owner)
    assert authorize(client, owner, binding, signing_key).json()["code"] == "mfa_required"
    result = authorize(client, owner, binding, signing_key, mfaMethod="totp",
                       mfaCode=mfa.totp_at(secret, mfa.current_totp_step()))
    proof = result.json()["deletionProof"]
    m.MfaState.objects.filter(user=owner).delete()
    machine(client, "reserve", binding, 409, deletionProof=proof)


def test_password_change_expiry_and_abort(client, owner, signing_key):
    binding = begin(client, owner)
    proof = authorize(client, owner, binding, signing_key).json()["deletionProof"]
    m.UserInfo.objects.filter(owner=owner).update(encryptedContent=b"changed")
    machine(client, "reserve", binding, 409, deletionProof=proof)
    m.DeletionOperation.objects.update(created_at=timezone.now() - timedelta(hours=1))
    call_command("cleanup_billing_link_proofs")
    assert not m.DeletionOperation.objects.exists()
    former = m.HeldUsername.objects.create(user=owner, name="internal-qa-former@example.com")
    binding, proof = reserve(client, owner, signing_key)
    machine(client, "advance", binding, 409)
    machine(client, "abort", binding)
    machine(client, "abort", binding)
    machine(client, "reserve", binding, 409, deletionProof=proof)
    former.refresh_from_db()
    owner.refresh_from_db()
    assert owner.is_active and former.operation_id is None and m.HeldUsername.objects.count() == 1


def test_recover_after_commit_and_file_delete(client, owner, user_factory, signing_key, monkeypatch):
    recipient = user_factory("internal-qa-survivor@example.com", "internal-qa-survivor@example.com")
    marker = m.HostedAccount.objects.create(user=recipient, legacy=True)
    preserved = _collection_with_member(recipient, owner)
    deleted = _collection_with_member(owner, recipient)
    kind = deleted.members.get(user=owner).collectionType
    preserved.members.filter(user=recipient).update(collectionType=kind)
    cursor = m.Stoken.objects.create().uid
    former = m.HeldUsername.objects.create(user=owner, name="internal-qa-former@example.com")
    orphan = m.HeldUsername.objects.create(name="internal-qa-orphan@example.com")
    storage = hosted_uploads.storage
    path = storage.save(f"user_{owner.pk}/old/chunk", ContentFile(b"old"))
    extra = storage.save(f"user_{owner.pk}/uploads/unlinked", ContentFile(b"staged"))
    other = storage.save(f"user_{owner.pk}1/old/chunk", ContentFile(b"unrelated"))
    m.CollectionItemChunk.objects.create(collection=deleted, uid="chunk", chunkFile=path)
    binding, proof = reserve(client, owner, signing_key)
    assert not type(owner).objects.get(pk=owner.pk).is_active
    assert machine(client, "reserve", binding, deletionProof=proof)["state"] == "reserved"
    m.DeletionOperation.objects.update(created_at=timezone.now() - timedelta(days=31))
    call_command("cleanup_billing_link_proofs")
    monkeypatch.delenv("ETEBASE_HOSTED_ERASURE")
    for _ in range(2):
        assert machine(client, "accept", binding)["state"] == "accepted"
    machine(client, "abort", binding, 409)
    real_delete = storage.delete

    def crash(name):
        assert not connection.in_atomic_block
        real_delete(name)
        raise OSError()

    for _ in range(30):
        reply = machine(client, "advance", binding)
        if "retryAfter" in reply:
            break
        assert reply["state"] == "erasing"
    assert 14390 <= reply["retryAfter"] <= 14400
    assert not m.CollectionItemChunk.objects.filter(chunkFile=path).exists()
    assert storage.exists(path) and storage.exists(extra)
    operation = m.DeletionOperation.objects.get(pk=binding["operationId"])
    deadline = operation.files_after
    with monkeypatch.context() as patch:
        patch.setattr(timezone, "now", lambda: deadline - timedelta(microseconds=1))
        assert machine(client, "advance", binding)["retryAfter"] == 1
        assert storage.exists(path) and storage.exists(extra)
        operation.refresh_from_db()
        assert operation.files_after == deadline
        patch.setattr(timezone, "now", lambda: deadline)
        patch.setattr(storage, "delete", crash)
        machine(client, "advance", binding, 503)
    m.DeletionOperation.objects.filter(pk=operation.pk).update(files_after=timezone.now())
    assert m.DeletionFile.objects.filter(name=path).exists() and not storage.exists(path)
    for _ in range(30):
        if machine(client, "advance", binding)["state"] == "erased":
            break
    assert machine(client, "advance", binding)["state"] == "erased"
    assert not type(owner).objects.filter(pk=owner.pk).exists()
    assert not AuthToken.objects.filter(user_id=owner.pk).exists()
    assert not storage.exists(extra) and storage.exists(other)
    assert not storage.exists(f"user_{owner.pk}")
    marker.refresh_from_db()
    kind.refresh_from_db()
    assert marker.revision == 1 and kind.owner_id == recipient.pk
    assert preserved.members.get().user_id == recipient.pk
    for _ in range(2):
        result = collection_list_common(m.Collection.objects.none(), recipient, cursor, 1, "auto")
        assert [event.uid for event in result.removedMemberships] == [deleted.uid]
    assert set(m.HeldUsername.objects.values_list("name", flat=True)) == {former.name, orphan.name, EMAIL}
    for _ in range(2):
        assert machine(client, "ack", binding)["state"] == "acknowledged"
    assert m.HeldUsername.objects.get() == orphan and not m.DeletionOperation.objects.exists()
    assert create(client, {"Authorization": "Token " + token_for(recipient)}, deleted.uid).status_code == 201
    assert not m.DeletionRemoval.objects.exists()
    replacement = user_factory(EMAIL, EMAIL)
    machine(client, "advance", binding, 409)
    assert type(owner).objects.get(pk=replacement.pk).is_active


@pytest.mark.postgres_only
def test_abort_serializes_with_reservation(client, owner, signing_key, monkeypatch):
    from etebase_server.fastapi.routers import deletion
    from etebase_server.fastapi.test_login_email_change_postgres import Pause, fresh, overlap

    binding = begin(client, owner)
    proof = authorize(client, owner, binding, signing_key).json()["deletionProof"]
    first, second = overlap(
        monkeypatch, Pause(deletion, "fresh"),
        lambda: machine(fresh(client), "reserve", binding, deletionProof=proof),
        lambda: machine(fresh(client), "abort", binding),
    )
    assert first["state"] == "reserved" and second["state"] == "aborted"
    machine(client, "reserve", binding, 409, deletionProof=proof)
    assert not m.HeldUsername.objects.exists()
    owner.refresh_from_db()
    assert owner.is_active


@pytest.mark.postgres_only
def test_upload_drain_and_bounded_history(client, owner, signing_key, user_factory):
    from etebase_server.fastapi.erasure import BATCH
    from etebase_server.hosted_caldav import models as cal

    source = cal.Source.objects.create(
        owner=owner, request_id=uuid4(), selection_digest="s", key_version=1, nonce=b"n" * 24, ciphertext=b"sealed",
    )
    job = cal.Job.objects.create(source=source, lease_id=uuid4(), lease_until=timezone.now() + timedelta(minutes=5))
    collection = _collection_with_member(owner)
    survivor = user_factory("internal-qa-unrelated@example.com", "internal-qa-unrelated@example.com")
    with m.stoken_write_transaction():
        tokens = m.Stoken.objects.bulk_create([m.Stoken() for _ in range(BATCH + 1)])
        m.CollectionItemRevision.objects.bulk_create([
            m.CollectionItemRevision(uid=token.uid, stoken=token, item=collection.main_item, current=None, meta=b"old")
            for token in tokens
        ])
    with hosted_uploads.prepare(owner.pk, {"one": b"upload"}) as names:
        binding, _ = reserve(client, owner, signing_key)
        machine(client, "accept", binding)
        machine(client, "advance", binding, 503)
        assert hosted_uploads.storage.exists(names["one"])
    # Once the upload releases its lock, an active calendar job still blocks removal.
    assert machine(client, "advance", binding)["state"] == "erasing"
    assert collection.members.filter(user=owner).exists()
    cal.Job.objects.filter(pk=job.pk).update(lease_until=timezone.now())
    history = m.CollectionItemRevision.objects.filter(item=collection.main_item)
    for _ in range(25):
        machine(client, "advance", binding)
        if history.count() < BATCH:
            break
    assert history.count() == 2
    with m.stoken_write_transaction():
        unrelated = _collection_with_member(survivor)
    assert machine(client, "advance", binding)["state"] == "erasing"
    assert not history.exists() and unrelated.members.filter(user=survivor).exists()


def test_removals_paginate_and_end_with_recipient(owner):
    from etebase_server.fastapi.test_list_limits import _add_collection

    start = m.Stoken.objects.create()
    _add_collection(owner)
    event = m.DeletionRemoval.objects.create(user=owner, uid="lost", stoken=m.Stoken.objects.create())
    _add_collection(owner)
    queryset = m.Collection.objects.filter(members__user=owner)
    first = collection_list_common(queryset, owner, start.uid, 1, "medium")
    assert not first.done and not first.removedMemberships
    second = collection_list_common(queryset, owner, first.stoken, 1, "medium")
    assert second.done and [row.uid for row in second.removedMemberships] == [event.uid]
    owner.delete()
    assert not m.DeletionRemoval.objects.exists()


def test_quiet_recipient_receives_every_removal_across_pages(owner):
    cursor = m.Stoken.objects.create().uid
    for uid in ("first", "second", "third"):
        m.DeletionRemoval.objects.create(user=owner, uid=uid, stoken=m.Stoken.objects.create())
    for uid in ("first", "second", "third"):
        page = collection_list_common(m.Collection.objects.none(), owner, cursor, 1, "medium")
        assert [row.uid for row in page.removedMemberships] == [uid]
        assert page.done == (uid == "third")
        cursor = page.stoken


def _grant(user, source, **fields):
    from etebase_server.outbound_caldav.models import Grant

    return Grant.objects.create(
        owner=user, source=source, username=uuid4().hex, salt=b"s" * 32, verifier=b"v" * 32,
        label="Synthetic", zone="Europe/Berlin", **fields,
    )


def test_reservation_preserves_calendar_and_grant_until_accept(client, owner, signing_key):
    from django.db import IntegrityError, transaction

    from etebase_server.hosted_caldav import models as cal
    from etebase_server.outbound_caldav import models as dav

    collection = _collection_with_member(owner)
    grant = _grant(owner, collection, mode="full", contract_version=2, expected_count=1, active=True)
    dav.GrantSource.objects.create(grant=grant, ordinal=0, native_source=collection)
    source = cal.Source.objects.create(
        owner=owner, request_id=uuid4(), selection_digest="s", key_version=1, nonce=b"n" * 24, ciphertext=b"sealed",
    )
    job = cal.Job.objects.create(source=source, lease_id=uuid4(), lease_until=timezone.now() + timedelta(minutes=5))
    lease = cal.AccessLease.objects.create(owner=owner, generation=1, deployment="test")
    binding, _ = reserve(client, owner, signing_key)
    for changes in (dict(is_active=True), dict(username="internal-qa-changed@example.com")):
        with pytest.raises(IntegrityError), transaction.atomic():
            type(owner).objects.filter(pk=owner.pk).update(**changes)
    for obj in (grant, source, job, lease):
        obj.refresh_from_db()
    machine(client, "abort", binding)
    owner.refresh_from_db()
    assert owner.is_active and source.ciphertext == b"sealed"
    binding, _ = reserve(client, owner, signing_key)
    machine(client, "accept", binding)
    assert machine(client, "advance", binding)["state"] == "erasing"
    assert cal.Source.objects.filter(pk=source.pk).exists() and dav.Grant.objects.filter(pk=grant.pk).exists()
    cal.Job.objects.filter(pk=job.pk).update(lease_until=timezone.now())
    for _ in range(24):
        if machine(client, "advance", binding).get("retryAfter"):
            break
    assert not cal.Source.objects.exists() and not dav.Grant.objects.exists() and not cal.Job.objects.exists()


def test_secondary_grants_and_surviving_booking(client, owner, signing_key, user_factory):
    from etebase_server.fastapi.erasure import BATCH
    from etebase_server.outbound_caldav import models as dav, service

    user = user_factory("internal-qa-admin@example.com", "internal-qa-admin@example.com")
    m.HostedAccount.objects.create(user=user, legacy=True)
    lost = _collection_with_member(owner, user)
    kept = _collection_with_member(user)
    scheduler = _grant(user, kept, mode="scheduler", busy_source_uids=[lost.uid], busy=[[1, 2]], published_token="old")
    full = _grant(user, kept, mode="full", extra_sources=[{"uid": lost.uid, "kind": "events"}],
                  calendar_names=["a", "b"], calendar_colors=["#123456", None])
    rich = _grant(user, kept, mode="full", contract_version=2, expected_count=2, active=True)
    for index, source in enumerate((kept, lost)):
        dav.GrantSource.objects.create(grant=rich, ordinal=index, native_source=source)
    now = timezone.now()
    pairing = dav.Pairing.objects.create(
        grant=full, state="ready", code_index=b"c", poll_index=b"p", salt=b"s", code_verifier=b"c",
        poll_verifier=b"p", label="Synthetic", access_level="read_write", kinds=["events"], created_at=now,
        expires_at=now + timedelta(minutes=5), next_poll_at=now,
    )
    hold = dav.Reservation.objects.create(
        grant=rich, owner=user, scope=[], start=now, end=now + timedelta(days=1), uncertain=True,
    )
    dav.Resource.objects.bulk_create([
        dav.Resource(grant=full, href=str(i), uid=str(i), ics="synthetic", size=9, etag="test")
        for i in range(BATCH + 1)
    ])
    booking = dav.Resource.objects.create(grant=scheduler, href="keep", uid="keep", ics="keep", size=4, etag="test")
    binding, _ = reserve(client, owner, signing_key)
    for grant in (scheduler, full):
        with pytest.raises(service.ShareError):
            service.read_source_and_grant(grant.pk)
    machine(client, "accept", binding)
    previous = BATCH + 1
    for _ in range(30):
        result = machine(client, "advance", binding)
        count = dav.Resource.objects.filter(grant=full).count()
        assert previous - count <= BATCH
        previous = count
        if result.get("retryAfter"):
            break
    assert list(dav.Grant.objects.values_list("pk", flat=True)) == [scheduler.pk]
    assert not dav.Pairing.objects.filter(pk=pairing.pk).exists()
    scheduler.refresh_from_db()
    booking.refresh_from_db()
    hold.refresh_from_db()
    assert not scheduler.busy and not scheduler.published_token and booking.ics == "keep"
    assert hold.uncertain and hold.grant_id is None and hold.owner_id == user.pk


def test_backup_lease_and_recreation(client, owner, signing_key, user_factory):
    from django.apps import apps

    if not apps.is_installed("etebase_server.cloud_backup") or not apps.get_app_config("cloud_backup").models:
        pytest.skip("Backup persistence not installed")
    from django.db import transaction
    from etebase_server.cloud_backup import control, worker
    from etebase_server.cloud_backup.models import BackupConfig, BackupFile, BackupUser
    from etebase_server.fastapi.exceptions import HttpError

    BackupUser.objects.create(user=owner)
    config = BackupConfig.objects.create(
        user=owner, generation=uuid4(), kind="webdav", host="example.invalid", target_digest="test",
        key_version=1, sealed=b"sealed", interval_days=1, keep=7, next_run_at=timezone.now(),
    )
    BackupFile.objects.create(config=config, name="test", size=5, sha256="test", damaged=0)
    ticket = worker.claim()
    assert ticket and worker.held(ticket)
    binding, _ = reserve(client, owner, signing_key)
    assert not worker.held(ticket)
    assert worker._mine(ticket).update(lease_until=timezone.now() + worker.LEASE) == 0
    with pytest.raises(HttpError):
        control.request_run(owner)
    with pytest.raises(HttpError), transaction.atomic():
        control.connect(owner, {}, None, 1, 7)
    with pytest.raises(HttpError):
        control.disconnect(owner)
    machine(client, "abort", binding)
    assert worker.held(ticket)
    config.refresh_from_db()
    assert config.sealed == b"sealed" and config.files.count() == 1
    binding, _ = reserve(client, owner, signing_key)
    machine(client, "accept", binding)
    machine(client, "advance", binding)
    assert BackupFile.objects.filter(config=config).exists()
    BackupConfig.objects.filter(pk=config.pk).update(lease_until=timezone.now())
    assert worker.claim() is None
    for _ in range(24):
        if machine(client, "advance", binding).get("retryAfter"):
            break
    assert not BackupConfig.objects.exists() and not BackupFile.objects.exists() and not BackupUser.objects.exists()
    m.DeletionOperation.objects.filter(pk=binding["operationId"]).update(files_after=timezone.now())
    assert machine(client, "advance", binding)["state"] == "erased"
    machine(client, "ack", binding)
    replacement = user_factory(EMAIL, EMAIL)
    assert replacement.pk != owner.pk and not worker.held(ticket)


@pytest.mark.postgres_only
def test_refresh_waiting_for_reserve_rechecks_identity(client, owner, signing_key, monkeypatch):
    from etebase_server.fastapi.routers import deletion
    from etebase_server.fastapi.test_login_email_change_postgres import Pause, fresh, overlap
    from etebase_server.fastapi.test_session_auth import _refresh

    secret = "s" * 43
    token = AuthToken.objects.create(user=owner, refresh_digest=m.sha256_hex(secret))
    binding = begin(client, owner)
    proof = authorize(client, owner, binding, signing_key).json()["deletionProof"]
    reserved, refresh = overlap(
        monkeypatch, Pause(deletion, "fresh"),
        lambda: machine(fresh(client), "reserve", binding, deletionProof=proof),
        lambda: _refresh(fresh(client), secret),
    )
    assert reserved["state"] == "reserved" and refresh.status_code == 401
    token.refresh_from_db()
    assert token.generation == 0
    machine(client, "abort", binding)
    assert _refresh(client, secret).status_code == 200


def test_crash_before_commit_retries_same_binding(client, owner, signing_key, monkeypatch):
    collection = _collection_with_member(owner)
    binding, _ = reserve(client, owner, signing_key)
    machine(client, "accept", binding)
    for _ in range(24):
        reply = machine(client, "advance", binding)
        if "retryAfter" in reply:
            break
    assert not m.Collection.objects.filter(pk=collection.pk).exists()
    m.DeletionOperation.objects.filter(pk=binding["operationId"]).update(files_after=timezone.now())
    save = m.DeletionOperation.save

    def interrupt(row, *args, **kwargs):
        save(row, *args, **kwargs)
        if row.state == "erased":
            raise OSError()

    with monkeypatch.context() as patch:
        patch.setattr(m.DeletionOperation, "save", interrupt)
        machine(client, "advance", binding, 503)
    assert type(owner).objects.filter(pk=owner.pk, is_active=False).exists()
    assert machine(client, "status", binding)["state"] == "erasing"
    machine(client, "ack", binding, 409)
    assert machine(client, "advance", binding)["state"] == "erased"
    assert machine(client, "status", binding)["state"] == "erased"
    assert machine(client, "ack", binding)["state"] == "acknowledged"


@pytest.mark.parametrize("later_writes", [1, 2])
def test_removal_committed_before_collection_read_is_not_skipped(owner, monkeypatch, later_writes):
    from etebase_server.fastapi.routers import collection
    from etebase_server.fastapi.test_list_limits import _add_collection

    start = m.Stoken.objects.create()
    original = collection.filter_by_stoken_and_limit

    def interleave(*args, **kwargs):
        m.DeletionRemoval.objects.create(user=owner, uid="departed", stoken=m.Stoken.objects.create())
        for _ in range(later_writes):
            _add_collection(owner)
        return original(*args, **kwargs)

    monkeypatch.setattr(collection, "filter_by_stoken_and_limit", interleave)
    result = collection_list_common(m.Collection.objects.filter(members__user=owner), owner, start.uid, 1, "medium")
    assert [row.uid for row in result.removedMemberships] == ["departed"]
    assert result.done == (later_writes == 1)


def test_abort_republishes_hidden_share_after_recipient_listing(client, owner, signing_key, user_factory, monkeypatch):
    from etebase_server.fastapi import hosted
    from etebase_server.fastapi.test_list_limits import _add_collection, _add_member

    recipient = user_factory("internal-qa-receiver@example.com", "internal-qa-receiver@example.com")
    m.HostedAccount.objects.create(user=recipient, legacy=True)
    monkeypatch.setattr(hosted, "plan", lambda pk: "premium")
    shared = _add_collection(owner)
    _add_member(shared, recipient, m.AccessLevels.READ_ONLY)
    binding, _ = reserve(client, owner, signing_key)
    personal = _add_collection(recipient)

    def listing(cursor):
        visible = hosted.accessible(m.Collection.objects.filter(members__user=recipient), recipient.pk)
        return collection_list_common(visible, recipient, cursor, 10, "medium")

    during = listing(None)
    assert [entry.item.uid for entry in during.data] == [personal.uid]
    machine(client, "abort", binding)
    restored = listing(during.stoken)
    assert [entry.item.uid for entry in restored.data] == [shared.uid]
    assert not restored.removedMemberships
