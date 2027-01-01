"""Access admission without a billing endpoint or provider traffic."""

from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from threading import Event

import pytest
from django.contrib.auth import get_user_model
from django.db import connection, connections, transaction
from django.utils import timezone

from etebase_server.django.token_auth.models import AuthToken

from . import access, config, keys, provider, test_control, test_worker, worker
from .control import dispatch
from .models import AccessLease, DeploymentGate, Discovery, Job, Operation, Resource, Source

pytestmark = pytest.mark.django_db(transaction=True)


@pytest.fixture
def owner(settings, monkeypatch):
    settings.ETEBASE_SIGNUP_MODE = "hosted-pass"
    settings.ETEBASE_HOSTED_CALDAV_DEPLOYMENT = "synthetic"
    DeploymentGate.objects.update_or_create(pk=1, defaults={"enabled": True, "heartbeat": timezone.now()})
    monkeypatch.setattr(config, "enabled", lambda: True)
    monkeypatch.setattr(access, "verify", lambda _: pytest.fail("unexpected eligibility request"))
    return get_user_model().objects.create_user(username="synthetic", password=None)


@pytest.mark.parametrize("principal", [None, 0, -1, True, 1.0, "1", 2**53, 2**63])
def test_invalid_identity(owner, principal):
    assert access.refresh(principal) == "denied"
    assert not AccessLease.objects.exists()


def test_self_host_never_calls_verifier(owner, settings):
    settings.ETEBASE_SIGNUP_MODE = "open"
    assert access.allowed(owner) and access.refresh(owner.pk) == "allowed"
    owner.is_active = False
    owner.save(update_fields=["is_active"])
    assert not access.allowed(owner) and access.refresh(owner.pk) == "denied"
    assert not AccessLease.objects.exists()


def test_no_lookup_inside_outer_transaction_or_disabled_gate(owner):
    with transaction.atomic():
        assert access.refresh(owner.pk) == "retry"
    DeploymentGate.objects.update(enabled=False)
    assert access.refresh(owner.pk) == "retry"
    assert not access.allowed(owner) and not AccessLease.objects.exists()


@pytest.mark.parametrize("result,decision,seconds", [(True, "allowed", 60), (False, "denied", 15)])
def test_lease_deadline_starts_before_call(owner, monkeypatch, result, decision, seconds):
    calls = []

    def verify(principal):
        assert not connection.in_atomic_block and connection.get_autocommit()
        assert principal == owner.pk
        calls.append(AccessLease.objects.get().claim_until - access._CLAIM)
        return result

    monkeypatch.setattr(access, "verify", verify)
    assert access.refresh(owner.pk) == decision
    assert AccessLease.objects.get().valid_until == calls[0] + timedelta(seconds=seconds)
    assert access.refresh(owner.pk) == decision and len(calls) == 1
    assert access.allowed(owner) is result
    AccessLease.objects.update(valid_until=timezone.now() - timedelta(seconds=1))
    assert not access.allowed(owner)
    assert access.refresh(owner.pk) == decision and len(calls) == 2


def test_transport_errors_and_saturation_do_not_cache_denial(owner, monkeypatch):
    with access._PERMITS, access._PERMITS:
        assert access.refresh(owner.pk) == "retry"
    for result in (None, 1, "true"):
        monkeypatch.setattr(access, "verify", lambda _, value=result: value)
        assert access.refresh(owner.pk) == "retry"
        assert not access.allowed(owner)
    monkeypatch.setattr(access, "verify", lambda _: True)
    assert access.refresh(owner.pk) == "allowed"


def test_replay_expiry_and_gate_change(owner):
    first = access._claim(owner.pk)
    assert access._apply(owner.pk, first, False) == "denied"
    assert access._apply(owner.pk, first, True) == "retry"
    AccessLease.objects.update(valid_until=None)
    second = access._claim(owner.pk)
    scope, fence, started = second
    late_start = started - access._CLAIM
    AccessLease.objects.update(claim_until=started)
    assert access._apply(owner.pk, (scope, fence, late_start), True) == "retry"
    third = access._claim(owner.pk)
    DeploymentGate.objects.update(generation=2)
    assert access._apply(owner.pk, third, True) == "retry"
    assert not access.allowed(owner)


def test_live_lease_bound_to_deployment_and_owner(owner, settings, monkeypatch):
    monkeypatch.setattr(access, "verify", lambda _: True)
    assert access.refresh(owner.pk) == "allowed"
    settings.ETEBASE_HOSTED_CALDAV_DEPLOYMENT = "other"
    assert not access.allowed(owner)
    assert access.refresh(owner.pk) == "allowed"
    DeploymentGate.objects.update(generation=5)
    assert not access.allowed(owner)
    assert access.refresh(owner.pk) == "allowed"
    owner.delete()
    assert not AccessLease.objects.exists()


@pytest.mark.parametrize("change", ["delete", "deactivate", "rollback", "deployment"])
def test_response_loses_authority_during_lookup(owner, settings, monkeypatch, change):
    principal = owner.pk

    def verify(_):
        if change == "delete":
            owner.delete()
        elif change == "deactivate":
            get_user_model().objects.filter(pk=principal).update(is_active=False)
        elif change == "rollback":
            DeploymentGate.objects.update(enabled=False, generation=2)
        else:
            settings.ETEBASE_HOSTED_CALDAV_DEPLOYMENT = "other"
        return True

    monkeypatch.setattr(access, "verify", verify)
    assert access.refresh(principal) == "retry"
    assert not AccessLease.objects.filter(granted=True).exists()


@pytest.mark.postgres_only
def test_deactivation_cannot_revive_cached_grant(owner, monkeypatch):
    monkeypatch.setattr(access, "verify", lambda _: True)
    assert access.refresh(owner.pk) == "allowed"
    users = get_user_model().objects.filter(pk=owner.pk)
    users.update(is_active=False)
    users.update(is_active=True)
    assert not AccessLease.objects.exists() and not access.allowed(owner)


@pytest.mark.postgres_only
@pytest.mark.parametrize("early", [True, False])
def test_api_worker_contention_and_supersession(owner, monkeypatch, early):
    started, resume = Event(), Event()
    calls = []

    def verify(principal):
        assert not connection.in_atomic_block
        calls.append(principal)
        if len(calls) == 1:
            started.set()
            assert resume.wait(timeout=10)
            return True
        return False

    def refresh():
        try:
            return access.refresh(owner.pk)
        finally:
            connections.close_all()

    if early:
        monkeypatch.setattr(access, "verify", lambda _: True)
        assert access.refresh(owner.pk) == "allowed"
        AccessLease.objects.update(valid_until=timezone.now() + timedelta(seconds=15))
    monkeypatch.setattr(access, "verify", verify)
    with ThreadPoolExecutor(max_workers=1) as pool:
        old = pool.submit(refresh)
        try:
            assert started.wait(timeout=10)
            # A second caller can read or claim immediately during network I/O.
            with transaction.atomic():
                get_user_model().objects.select_for_update(nowait=True).get(pk=owner.pk)
                AccessLease.objects.select_for_update(nowait=True).get(owner=owner)
            assert access.refresh(owner.pk) == ("allowed" if early else "retry")
            assert access.allowed(owner) is early
            assert calls == [owner.pk]
            AccessLease.objects.update(claim_until=timezone.now() - timedelta(seconds=1))
            assert access.refresh(owner.pk) == "denied"
        finally:
            resume.set()
        assert old.result(timeout=10) == "retry"
    assert calls == [owner.pk, owner.pk]
    assert not access.allowed(owner) and access.refresh(owner.pk) == "denied"


@pytest.fixture
def auth(owner, monkeypatch):
    monkeypatch.setattr(keys, "load_keyring", lambda: keys.Keyring(1, {1: bytes(32)}))
    monkeypatch.setattr(access, "verify", lambda _: True)
    monkeypatch.setattr(provider, "Transport", lambda *args, **kwargs: pytest.fail("unexpected provider exchange"))
    return owner, AuthToken.objects.create(user=owner)


def expire():
    AccessLease.objects.update(valid_until=timezone.now() - timedelta(seconds=1))


@pytest.mark.parametrize("decision", [None, False])
def test_idle_refresh_outage_and_explicit_disconnect(auth, monkeypatch, decision):
    source = test_control.active(auth)
    row = test_control.member(source)
    expire()
    monkeypatch.setattr(access, "verify", lambda _: decision)
    status = dispatch("sources", *auth, {})
    assert not status["enabled"]
    assert status.get("premiumRequired", False) is (decision is False)
    assert status["sources"][0]["label"] == ("Work" if decision is False else None)
    assert status["sources"][0]["capabilities"] == []
    assert status["sources"][0]["rights"] == []
    test_control.denied(503, "changes", *auth, {"epoch": 1, "sinceRevision": 0}, source.pk)
    assert Resource.objects.get().pk == row.pk
    expire()
    monkeypatch.setattr(access, "verify", lambda _: True)
    assert dispatch("sources", *auth, {})["sources"][0]["label"]
    assert dispatch("changes", *auth, {"epoch": 1, "sinceRevision": 0}, source.pk)["upserts"]
    expire()
    monkeypatch.setattr(access, "verify", lambda _: pytest.fail("disconnect should work offline"))
    assert dispatch("disconnect", *auth, {"epoch": 1}, source.pk)["state"] == "disconnected"
    assert not Source.objects.exists() and not Job.objects.exists()


def test_drain_survives_lost_access_and_heartbeat_until_deadline(auth, monkeypatch):
    source, _, _ = test_worker.queue(auth, monkeypatch)
    Operation.objects.update(phase="dispatched")
    expire()
    monkeypatch.setattr(access, "verify", lambda _: None)
    assert dispatch("disconnect", *auth, {"epoch": 1}, source.pk)["state"] == "disconnecting"
    assert dispatch("sources", *auth, {})["sources"][0]["state"] == "disconnecting"
    monkeypatch.setattr(config, "enabled", lambda: False)
    assert dispatch("sources", *auth, {})["sources"][0]["state"] == "disconnecting"
    assert Operation.objects.get().phase == "dispatched"
    Source.objects.update(state_changed_at=timezone.now() - timedelta(seconds=61))
    assert dispatch("sources", *auth, {})["sources"] == []


@pytest.mark.parametrize("reason,delay", [("denied", 3600), ("error", 60), ("contention", 60)])
def test_blocked_job_yields_to_other_owner(auth, monkeypatch, reason, delay):
    blocked, _, _ = test_worker.queue(auth, monkeypatch)
    other = test_control.session("other")
    dispatch("discover", *other, test_control.LOGIN)
    expire()
    Job.objects.filter(source=blocked).update(due_at=timezone.now() - timedelta(minutes=5))

    def verify(principal):
        assert not connection.in_atomic_block
        if principal == other[0].pk:
            return True
        assert reason != "contention"
        return False if reason == "denied" else None

    def discover(credentials, *, guard):
        guard()
        return [test_worker.candidate()]

    monkeypatch.setattr(access, "verify", verify)
    monkeypatch.setattr(provider, "discover", discover)
    monkeypatch.setattr(provider, "prepare", lambda *args, **kwargs: pytest.fail("blocked provider traffic"))
    if reason == "contention":
        access._claim(auth[0].pk)
    for _ in range(2 if reason == "error" else 1):
        Job.objects.filter(source=blocked).update(due_at=timezone.now() - timedelta(minutes=5))
        ticket = worker.claim()
        assert ticket.source_id == blocked.pk
        worker.process(ticket)
        parked = Job.objects.get(source=blocked)
        assert parked.lease_id is None and parked.lease_until is None
        assert delay - 5 <= (parked.due_at - timezone.now()).total_seconds() <= delay + 1
        assert Operation.objects.get().phase == "queued"
    ticket = worker.claim()
    assert ticket.owner_id == other[0].pk
    worker.process(ticket)
    assert Discovery.objects.get().state == "ready" and worker.claim() is None


def test_expiry_after_dispatch_only_permits_reconciliation(auth, monkeypatch):
    source, _, _ = test_worker.queue(auth, monkeypatch)
    sent = []

    def send(profile, intent, *, guard):
        guard()
        sent.append(intent["href"])
        expire()

    def reconcile(profile, intent, *, guard, expired):
        assert expired is False
        guard()
        return {**intent["base"], "ics": intent["ics"], "etag": '"2"'}

    monkeypatch.setattr(provider, "dispatch", send)
    monkeypatch.setattr(provider, "reconcile", reconcile)
    test_worker.step()
    assert Operation.objects.get().phase == "dispatched"
    job = Job.objects.get(source=source)
    assert job.lease_id is None and job.due_at > timezone.now() + timedelta(seconds=55)
    test_worker.step()
    assert Operation.objects.get().phase == "applied" and len(sent) == 1


def test_expired_before_publication_drops_result(auth, monkeypatch):
    source = test_control.active(auth)
    original = test_control.member(source)

    def poll(profile, previous, stage, *, guard):
        guard()
        expire()
        return {"done": True, "candidate": profile["candidate"], "resources": [], "token": "late"}

    monkeypatch.setattr(provider, "snapshot", poll)
    test_worker.step()
    assert Source.objects.get().revision == source.revision
    assert Resource.objects.get(pk=original.pk).removed_at is None
    assert Job.objects.get().lease_id is None


def test_replaced_claim_cannot_park_new_worker(auth, monkeypatch):
    test_control.active(auth)
    expire()
    old = worker.claim()
    newer = []

    def replace(_):
        Job.objects.update(lease_until=timezone.now() - timedelta(seconds=1))
        newer.append(worker.claim())
        return False

    monkeypatch.setattr(access, "verify", replace)
    worker.process(old)
    assert Job.objects.get().lease_id == newer[0].lease_id


@pytest.mark.postgres_only
def test_live_api_refresh_does_not_block_worker_or_second_request(auth, monkeypatch):
    source = test_control.active(auth)
    expire()
    started, resume = Event(), Event()
    calls = []

    def verify(principal):
        calls.append(principal)
        assert not connection.in_atomic_block
        started.set()
        assert resume.wait(timeout=10)
        return True

    def listing():
        try:
            return dispatch("sources", *auth, {})
        finally:
            connections.close_all()

    monkeypatch.setattr(access, "verify", verify)
    with ThreadPoolExecutor(max_workers=1) as pool:
        first = pool.submit(listing)
        try:
            assert started.wait(timeout=10)
            # A second listing while the expired lease is being renewed has no entitlement yet.
            pending = dispatch("sources", *auth, {})
            assert not pending["enabled"] and "premiumRequired" not in pending
            assert pending["sources"][0]["label"] is None
            assert pending["sources"][0]["rights"] == []
            assert pending["sources"][0]["capabilities"] == []
            test_control.denied(503, "changes", *auth, {"epoch": 1, "sinceRevision": 0}, source.pk)
            ticket = worker.claim()
            worker.process(ticket)
            parked = Job.objects.get(source=source)
            assert parked.lease_id is None and parked.due_at > timezone.now() + timedelta(seconds=55)
        finally:
            resume.set()
        assert first.result(timeout=10)["enabled"]
    assert dispatch("sources", *auth, {})["enabled"]
    assert calls == [auth[0].pk]
    assert dispatch("changes", *auth, {"epoch": 1, "sinceRevision": 0}, source.pk)["reset"]
