"""Synthetic sharing boundaries for the hosted worker."""

from datetime import datetime, timedelta
from uuid import uuid4

import pytest
from django.db import connection
from django.utils import timezone

from etebase_server.outbound_caldav import dav_v2, dav_v2_store

from . import keys, provider, test_control, test_worker, worker
from .models import Job, Operation, Resource, Source

pytestmark = pytest.mark.django_db(transaction=True)


@pytest.fixture
def auth(settings, monkeypatch):
    owner = test_control.setup_owner(settings, monkeypatch)
    worker.DeploymentGate.objects.update_or_create(pk=1, defaults={"enabled": True, "heartbeat": timezone.now()})
    monkeypatch.setattr(provider, "Transport", lambda *args, **kwargs: pytest.fail("unexpected exchange"))
    return owner


def test_poll_uses_first_page_for_reservation_fence(auth, monkeypatch):
    source = test_control.active(auth)
    observed = []

    def snapshot(profile, previous, stage, *, guard):
        assert not connection.in_atomic_block
        guard()
        if stage is None:
            return {"done": False, "pending": []}
        return {"done": True, "resources": [], "candidate": profile["candidate"], "token": "new"}

    def reconcile(current, started_at):
        assert connection.in_atomic_block
        assert Source.objects.get(pk=current.pk).revision == current.revision
        observed.append(("reconcile", current.revision, started_at))

    def refresh(current, now, *, complete_poll):
        assert complete_poll is True
        assert connection.in_atomic_block
        observed.append(("refresh", current.revision, now))

    monkeypatch.setattr(provider, "snapshot", snapshot)
    monkeypatch.setattr(dav_v2_store, "reconcile_source", reconcile)
    monkeypatch.setattr(dav_v2, "refresh_source", refresh)
    test_worker.step()
    assert observed == []
    started = datetime.fromisoformat(keys.unseal(Source.objects.get())["stage"]["startedAt"])
    test_worker.step()
    source.refresh_from_db()
    assert observed == [("reconcile", 3, started), ("refresh", 3, source.last_success)]


def test_read_back_and_dav_settlement_are_atomic(auth, monkeypatch):
    source, row, _ = test_worker.queue(auth, monkeypatch)
    sent = []
    observed = []

    def send(profile, intent, *, guard):
        guard()
        sent.append(intent["href"])

    def read(profile, intent, *, guard, expired):
        guard()
        return {**intent["base"], "ics": intent["ics"], "etag": '"2"'}

    def settle(op):
        assert connection.in_atomic_block
        assert op.phase == "applied" and op.source.revision == 3
        assert Source.objects.get().revision == 3
        assert str(Resource.objects.get().version) == keys.unseal(op)["result"]["version"]
        observed.append("settle")

    def refresh(current, now):
        assert connection.in_atomic_block
        observed.append("refresh")
        if len(observed) == 2:
            raise RuntimeError("interrupted")

    monkeypatch.setattr(provider, "dispatch", send)
    monkeypatch.setattr(provider, "reconcile", read)
    monkeypatch.setattr(dav_v2_store, "settle", settle)
    monkeypatch.setattr(dav_v2, "refresh_source", refresh)
    with pytest.raises(RuntimeError, match="interrupted"):
        test_worker.step()
    assert Source.objects.get().revision == source.revision
    assert Resource.objects.get().version == row.version
    assert Operation.objects.get().phase == "dispatched"
    Job.objects.update(lease_until=timezone.now() - timedelta(seconds=1))
    test_worker.step()
    assert observed == ["settle", "refresh"] * 2
    assert len(sent) == 1 and Operation.objects.get().phase == "applied"


@pytest.mark.parametrize("reason,phase", [
    ("unknown", "unknown"), ("conflict", "conflict"), ("unauthorized", "unknown"), ("rollback", "denied"),
])
def test_failure_settles_receipt_in_transaction(auth, monkeypatch, reason, phase):
    test_worker.queue(auth, monkeypatch)
    observed = []

    def settle(op):
        assert connection.in_atomic_block
        assert Operation.objects.get().phase == op.phase
        observed.append(op.phase)

    monkeypatch.setattr(dav_v2_store, "settle", settle)
    if reason == "rollback":
        worker.rollback()
    else:
        monkeypatch.setattr(provider, "dispatch", test_worker.fail(reason))
        test_worker.step()
    assert observed == [phase]


def test_removed_grant_never_uses_owner_authority(auth, monkeypatch):
    test_worker.queue(auth, monkeypatch)
    op = Operation.objects.get()
    keys.seal(op, {**keys.unseal(op), "davGrant": str(uuid4())})
    op.save()
    monkeypatch.setattr(provider, "prepare", lambda *args, **kwargs: pytest.fail("revoked"))
    test_worker.step()
    op.refresh_from_db()
    assert op.phase == "denied" and op.dispatch_at is None


def test_dav_guard_rechecks_after_tls(auth, monkeypatch):
    test_worker.queue(auth, monkeypatch)
    op = Operation.objects.get()
    keys.seal(op, {**keys.unseal(op), "davGrant": str(uuid4())})
    op.save()
    revoked = False

    def authorize(source, operation, data):
        assert connection.in_atomic_block
        if revoked:
            raise provider.ProviderError("denied")

    def dispatch(profile, intent, *, guard):
        nonlocal revoked
        guard()
        revoked = True
        guard()
        pytest.fail("dispatched after revoke")

    monkeypatch.setattr(worker, "_authorize", authorize)
    monkeypatch.setattr(provider, "dispatch", dispatch)
    test_worker.step()
    op.refresh_from_db()
    assert op.phase == "denied" and op.dispatch_at is not None


def test_rollback_fences_work_even_if_receipt_key_is_unavailable(auth, monkeypatch):
    test_worker.queue(auth, monkeypatch)

    def unavailable(op):
        raise worker.service.ShareError(503, "unavailable")

    monkeypatch.setattr(dav_v2_store, "settle", unavailable)
    worker.rollback()
    assert Operation.objects.get().phase == "denied"
    assert not worker.DeploymentGate.objects.get().enabled
