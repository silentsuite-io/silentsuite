"""Recipient lease scheduling with synthetic owners, sharing and worker time."""

from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from threading import Barrier, Event, local
from types import SimpleNamespace
from uuid import UUID

import pytest
from django.contrib.auth import get_user_model
from django.db import DatabaseError, connection, connections, transaction
from django.db.migrations.executor import MigrationExecutor
from django.utils import timezone

from etebase_server.fastapi.test_list_limits import _add_collection
from etebase_server.outbound_caldav import grants_v2, schema
from etebase_server.outbound_caldav.models import Grant
from etebase_server.outbound_caldav.test_grants_v2 import approval, selection

from . import access, config, renewal, test_control, worker
from .management.commands import hosted_caldav_worker as supervisor
from .models import AccessLease, DeploymentGate, Job
from .test_access import auth as auth, owner as owner

pytestmark = pytest.mark.django_db(transaction=True)


@pytest.fixture
def shared(auth, settings):
    settings.ETEBASE_OUTBOUND_CALDAV_ENABLED = True
    settings.ETEBASE_OUTBOUND_CALDAV_SAFE_INGRESS = True
    settings.ETEBASE_OUTBOUND_CALDAV_ORIGIN = "https://calendar.example.test"
    settings.ETEBASE_OUTBOUND_CALDAV_GRANTS_V2_ENABLED = True
    user = auth[0]
    source = test_control.active(auth)
    native = _add_collection(user)
    body = schema.CreateV2.model_validate(selection(native, source))
    description = grants_v2.create(user.pk, body)["grant"]
    assert AccessLease.objects.get(owner=user).renew_at is None
    grant_id = UUID(description["id"])
    grants_v2.approve(user.pk, grant_id, schema.ApprovalV2.model_validate(approval(description)), reconfirm=False)
    return user, source, grant_id


def due(user, seconds=15):
    now = timezone.now()
    expiry = now + timedelta(seconds=seconds)
    AccessLease.objects.filter(owner=user).update(renew_at=now - timedelta(seconds=1), valid_until=expiry)
    return expiry


def test_upgrade_seeds_only_existing_hosted_shares(shared):
    user, _, _ = shared
    other = get_user_model().objects.create_user(username="unshared", password=None)
    AccessLease.objects.create(owner=other, generation=0, deployment="synthetic")
    try:
        MigrationExecutor(connection).migrate([("hosted_caldav", "0002_access")])
    finally:
        MigrationExecutor(connection).migrate([("hosted_caldav", "0003_renewal")])
    assert AccessLease.objects.get(owner=user).renew_at <= timezone.now()
    assert AccessLease.objects.get(owner=other).renew_at is None


def test_cold_secondary_source_and_last_revoke(shared, monkeypatch):
    user, source, grant_id = shared
    lease = AccessLease.objects.get(owner=user)
    assert lease.renew_at == lease.valid_until - timedelta(seconds=20)
    with transaction.atomic():
        source.state = "uncertain"
        source.save()
        lease.refresh_from_db()
        assert lease.renew_at is None
        source.state = "active"
        source.save()
    lease.refresh_from_db()
    assert lease.renew_at == lease.valid_until - timedelta(seconds=20)
    due(user)
    reservation = renewal._reserve(0)
    grants_v2.revoke(user.pk, grant_id, discard=True)
    monkeypatch.setattr(access, "verify", lambda _: pytest.fail("revoked"))
    access.refresh(user.pk, reservation=reservation[1])
    lease.refresh_from_db()
    assert lease.renew_at is None and not renewal.run_once(0)


def test_retry_before_expiry_and_recover_without_poll(shared, monkeypatch):
    user, source, _ = shared
    job = Job.objects.get(source=source)
    original = due(user)
    monkeypatch.setattr(access, "verify", lambda _: None)
    assert renewal.run_once(0)
    lease = AccessLease.objects.get(owner=user)
    assert access.allowed(user) and lease.valid_until == original
    assert timezone.now() < lease.renew_at <= timezone.now() + timedelta(seconds=6)
    assert lease.renew_at < original
    AccessLease.objects.filter(owner=user).update(renew_at=timezone.now() - timedelta(seconds=1))
    monkeypatch.setattr(access, "verify", lambda _: True)
    assert renewal.run_once(0)
    lease.refresh_from_db()
    assert access.allowed(user) and lease.valid_until > original
    assert lease.renew_at == lease.valid_until - timedelta(seconds=20)
    assert Job.objects.get(source=source).due_at == job.due_at


def test_contended_claim_uses_original_expiry(shared, monkeypatch):
    user, _, _ = shared
    original = due(user, 3)
    claim = access._claim(user.pk)
    monkeypatch.setattr(access, "verify", lambda _: pytest.fail("overlapping refresh"))
    assert renewal.run_once(0)
    lease = AccessLease.objects.get(owner=user)
    assert lease.renew_at == original == lease.valid_until
    assert access._apply(user.pk, claim, False) == "denied"
    assert not access.allowed(user)
    lease.refresh_from_db()
    assert lease.renew_at > timezone.now() + timedelta(minutes=59)


@pytest.mark.parametrize("response,delay", [(False, 3600), (None, 60)])
def test_backoff_and_ordinary_access_recovery(shared, monkeypatch, response, delay):
    user, _, _ = shared
    due(user, -1 if response is None else 15)
    monkeypatch.setattr(access, "verify", lambda _: response)
    assert renewal.run_once(0)
    lease = AccessLease.objects.get(owner=user)
    assert not access.allowed(user)
    assert delay - 3 <= (lease.renew_at - timezone.now()).total_seconds() <= delay + 1
    AccessLease.objects.filter(owner=user).update(valid_until=timezone.now() - timedelta(seconds=1))
    monkeypatch.setattr(access, "verify", lambda _: True)
    assert access.refresh(user.pk) == "allowed"
    lease.refresh_from_db()
    assert lease.renew_at == lease.valid_until - timedelta(seconds=20)


def test_skips_nonsharing_owners_and_clears_expired_source(shared, monkeypatch):
    user, source, _ = shared
    users = get_user_model().objects
    users.bulk_create([users.model(username=f"unshared-{i}") for i in range(100)])
    AccessLease.objects.bulk_create([
        AccessLease(owner_id=pk, generation=0, deployment="synthetic")
        for pk in users.filter(username__startswith="unshared-").values_list("pk", flat=True)
    ])
    due(user)
    type(source).objects.filter(pk=source.pk).update(valid_until=timezone.now() - timedelta(seconds=1))
    monkeypatch.setattr(access, "verify", lambda _: pytest.fail("expired or unshared"))
    assert renewal.run_once(0) and not renewal.run_once(0)
    assert not AccessLease.objects.exclude(renew_at=None).exists()


def test_reservation_crash_supersession_and_rollback(shared, monkeypatch):
    user, _, _ = shared
    due(user)
    old = renewal._reserve(0)
    assert old[0] == user.pk and renewal._reserve(0) is None
    # Simulate the original worker dying and its reservation expiring.
    expired = old[1] - timedelta(seconds=11)
    AccessLease.objects.filter(owner=user).update(renew_at=expired)
    current = renewal._reserve(0)
    assert current[0] == user.pk and current[1] > expired
    monkeypatch.setattr(access, "verify", lambda _: pytest.fail("superseded"))
    assert access.refresh(user.pk, reservation=expired) == "retry"
    assert AccessLease.objects.get(owner=user).renew_at == current[1]
    DeploymentGate.objects.update(enabled=False, generation=1)
    assert access.refresh(user.pk, reservation=current[1]) == "retry"
    assert not access.allowed(user)


@pytest.mark.postgres_only
def test_competing_renewers_and_inflight_revoke(shared, monkeypatch):
    user, _, grant_id = shared
    due(user)
    started, finish = Event(), Event()

    def verify(_):
        started.set()
        assert finish.wait(timeout=10)
        return True

    def run():
        try:
            return renewal.run_once(0)
        finally:
            connections.close_all()

    monkeypatch.setattr(access, "verify", verify)
    with ThreadPoolExecutor(max_workers=1) as pool:
        first = pool.submit(run)
        try:
            assert started.wait(timeout=10)
            assert not renewal.run_once(0)
            grants_v2.revoke(user.pk, grant_id, discard=True)
        finally:
            finish.set()
        assert first.result(timeout=10)
    assert AccessLease.objects.get(owner=user).renew_at is None and not Grant.objects.exists()


@pytest.mark.postgres_only
def test_deactivation_clears_pending_renewal(shared):
    user, _, _ = shared
    due(user)
    get_user_model().objects.filter(pk=user.pk).update(is_active=False)
    assert not AccessLease.objects.exists() and not Grant.objects.exists()
    assert not renewal.run_once(0)


def run_child(monkeypatch, *, maintenance=False, renew=False):
    waits = []
    iterations = iter([True, True, False])
    monkeypatch.setattr("django.setup", lambda: None)
    monkeypatch.setattr(config, "configured", lambda: True)
    monkeypatch.setattr(supervisor, "time", SimpleNamespace(monotonic=lambda: 0, sleep=waits.append))
    monkeypatch.setattr(supervisor, "multiprocessing", SimpleNamespace(
        parent_process=lambda: SimpleNamespace(is_alive=lambda: next(iterations)),
    ))
    deadline = SimpleNamespace(value=0)
    supervisor._run(deadline, maintenance, renew, 0)
    assert deadline.value == 50
    return waits


def test_stale_heartbeat_idles_without_stopping_supervisor(shared, monkeypatch, settings):
    user, _, _ = shared
    due(user)
    gate = DeploymentGate.objects.get()
    monkeypatch.setattr(config, "enabled", lambda: False)
    monkeypatch.setattr(access, "verify", lambda _: pytest.fail("disabled deployment"))
    assert run_child(monkeypatch, renew=True) == [1, 1]
    assert DeploymentGate.objects.get().heartbeat == gate.heartbeat
    monkeypatch.setattr(config, "enabled", lambda: True)
    settings.ETEBASE_OUTBOUND_CALDAV_GRANTS_V2_ENABLED = False
    assert not renewal.configured() and not renewal.run_once(0)
    settings.ETEBASE_OUTBOUND_CALDAV_GRANTS_V2_ENABLED = True
    settings.ETEBASE_SIGNUP_MODE = "open"
    assert not renewal.configured() and not renewal.run_once(0)


@pytest.mark.postgres_only
def test_fifth_child_runs_while_four_provider_steps_are_blocked(shared, monkeypatch):
    user, _, _ = shared
    due(user)
    children = []
    clock = [0]
    waits = []

    def start(target, args):
        children.append((target, args))
        return SimpleNamespace(start=lambda: None, is_alive=lambda: False, join=lambda: None)

    def stop_after_startup(delay):
        raise RuntimeError("startup complete")

    context = SimpleNamespace(Value=lambda _, value, **kw: SimpleNamespace(value=value), Process=start)
    monkeypatch.setattr(config, "configured", lambda: True)
    monkeypatch.setattr(supervisor, "time", SimpleNamespace(monotonic=lambda: clock[0], sleep=stop_after_startup))
    monkeypatch.setattr(supervisor, "multiprocessing", SimpleNamespace(get_context=lambda _: context))
    with pytest.raises(RuntimeError, match="startup complete"):
        supervisor.Command().handle(rollback=False, status=False, enable_generation=None)
    assert [args[2] for _, args in children] == [False] * 4 + [True]
    assert [args[3] for _, args in children] == [0] * 5

    blocked = Barrier(5)
    release = Event()
    calls = []

    def step(_):
        blocked.wait(timeout=10)
        assert release.wait(timeout=10)

    def run(child):
        target, args = child
        try:
            target(*args)
        finally:
            connections.close_all()

    # Each child executes a single iteration. Simulate 21 seconds occupied
    # without sleeping or connecting to a provider.
    state = local()

    def alive():
        previous = getattr(state, "ran", False)
        state.ran = True
        return not previous

    monkeypatch.setattr("django.setup", lambda: None)
    supervisor.multiprocessing.parent_process = lambda: SimpleNamespace(is_alive=alive)
    supervisor.time.sleep = waits.append
    monkeypatch.setattr(worker, "cleanup", lambda _: None)
    monkeypatch.setattr(worker, "claim", lambda _, *, start_before: object())
    monkeypatch.setattr(worker, "process", step)
    monkeypatch.setattr(access, "verify", lambda pk: calls.append(pk) or True)
    with ThreadPoolExecutor(max_workers=5) as pool:
        ordinary = [pool.submit(run, child) for child in children[:4]]
        try:
            blocked.wait(timeout=10)
            clock[0] = 21
            pool.submit(run, children[4]).result(timeout=10)
            assert calls == [user.pk] and waits == [pytest.approx(0.1)]
            assert all(not task.done() for task in ordinary)
        finally:
            release.set()
        for task in ordinary:
            task.result(timeout=10)


def test_moved_schedule_is_not_overwritten_by_late_result(shared, monkeypatch):
    user, _, _ = shared
    due(user)
    moved = timezone.now() + timedelta(seconds=30)

    def verify(_):
        AccessLease.objects.filter(owner=user).update(renew_at=moved)
        return True

    monkeypatch.setattr(access, "verify", verify)
    assert renewal.run_once(0)
    assert AccessLease.objects.get(owner=user).renew_at == moved


def test_v2_disabled_between_reservation_and_refresh(shared, monkeypatch, settings):
    user, _, _ = shared
    due(user)
    _, reservation = renewal._reserve(0)
    settings.ETEBASE_OUTBOUND_CALDAV_GRANTS_V2_ENABLED = False
    monkeypatch.setattr(access, "verify", lambda _: pytest.fail("disabled share"))
    assert access.refresh(user.pk, reservation=reservation) == "retry"


@pytest.mark.postgres_only
def test_locked_lease_is_skipped(shared):
    user, _, _ = shared
    due(user)

    def claim():
        try:
            return renewal._reserve(0)
        finally:
            connections.close_all()

    with ThreadPoolExecutor(max_workers=1) as pool:
        with transaction.atomic():
            AccessLease.objects.select_for_update().get(owner=user)
            assert pool.submit(claim).result(timeout=10) is None
        assert pool.submit(claim).result(timeout=10)[0] == user.pk


@pytest.mark.parametrize("maintenance,renew", [(True, False), (False, False), (False, True)])
def test_child_boots_without_heartbeat(owner, monkeypatch, maintenance, renew):
    DeploymentGate.objects.update(heartbeat=None)
    monkeypatch.setattr(renewal, "configured", lambda: True)
    monkeypatch.setattr(config, "enabled", lambda: DeploymentGate.objects.filter(heartbeat__isnull=False).exists())
    assert run_child(monkeypatch, maintenance=maintenance, renew=renew) == [1, 1]
    assert (DeploymentGate.objects.get().heartbeat is None) is renew


@pytest.mark.parametrize("enabled,generation", [(False, 0), (True, 2)])
def test_stale_children_exit_before_any_work(shared, monkeypatch, enabled, generation):
    user, source, _ = shared
    due(user)
    lease = AccessLease.objects.get(owner=user)
    DeploymentGate.objects.update(enabled=enabled, generation=generation)
    gate = DeploymentGate.objects.get()
    monkeypatch.setattr(access, "verify", lambda _: pytest.fail("stale worker lookup"))
    assert not run_child(monkeypatch, renew=True)
    assert not run_child(monkeypatch, maintenance=True)
    assert not renewal.run_once(0)
    assert AccessLease.objects.get(owner=user).renew_at == lease.renew_at
    assert DeploymentGate.objects.get().heartbeat == gate.heartbeat
    Job.objects.filter(source=source).update(due_at=timezone.now() - timedelta(seconds=1))
    assert worker.claim(0) is None
    assert Job.objects.get(source=source).lease_id is None
    type(source).objects.filter(pk=source.pk).update(valid_until=timezone.now() - timedelta(seconds=1))
    worker.cleanup(0)
    assert type(source).objects.filter(pk=source.pk).exists()


def test_generation_changes_before_heartbeat(owner, monkeypatch):
    def cleanup(generation):
        assert generation == 0
        DeploymentGate.objects.update(generation=2, heartbeat=None)

    monkeypatch.setattr(worker, "cleanup", cleanup)
    assert not run_child(monkeypatch, maintenance=True)
    assert DeploymentGate.objects.get().heartbeat is None


@pytest.mark.parametrize("renew", [False, True])
def test_generation_changes_before_access_claim(shared, monkeypatch, renew):
    user, source, _ = shared
    due(user)
    original = access.refresh
    calls = []

    def refresh(owner_id, **kwargs):
        calls.append(owner_id)
        DeploymentGate.objects.update(generation=2)
        return original(owner_id, **kwargs)

    monkeypatch.setattr(access, "verify", lambda _: pytest.fail("lookup in a new generation"))
    monkeypatch.setattr(access, "refresh", refresh)
    if renew:
        assert renewal.run_once(0)
    else:
        Job.objects.filter(source=source).update(due_at=timezone.now() - timedelta(seconds=1))
        ticket = worker.claim(0)
        worker.process(ticket)
        assert Job.objects.get(source=source).lease_id == ticket.lease_id
    assert calls == [user.pk]
    assert AccessLease.objects.get(owner=user).generation == 0


def test_supervisor_does_not_spawn_across_generations(owner, monkeypatch):
    DeploymentGate.objects.update(generation=7, heartbeat=None)
    children = []

    def spawn(target, args):
        children.append(args)
        return SimpleNamespace(
            start=lambda: DeploymentGate.objects.update(generation=9), is_alive=lambda: False, join=lambda: None,
        )

    context = SimpleNamespace(Value=lambda _, value, **kw: SimpleNamespace(value=value), Process=spawn)
    monkeypatch.setattr(supervisor, "multiprocessing", SimpleNamespace(get_context=lambda _: context))
    monkeypatch.setattr(supervisor, "time", SimpleNamespace(monotonic=lambda: 0, sleep=lambda _: pytest.fail("stale")))
    monkeypatch.setattr(config, "configured", lambda: True)
    supervisor.Command().handle()
    assert [args[3] for args in children] == [7]


@pytest.mark.postgres_only
@pytest.mark.parametrize("action", [worker.claim, worker.cleanup, renewal._reserve])
def test_rollback_cannot_cross_worker_transaction(shared, action):
    user, source, _ = shared
    due(user)
    Job.objects.filter(source=source).update(due_at=timezone.now() - timedelta(seconds=1))

    def try_rollback_lock():
        try:
            with transaction.atomic():
                DeploymentGate.objects.select_for_update(nowait=True).get(pk=1)
        except DatabaseError as error:
            cause = error.__cause__
            return getattr(cause, "sqlstate", None) or getattr(cause, "pgcode", None)
        finally:
            connections.close_all()

    with ThreadPoolExecutor(max_workers=1) as pool:
        with transaction.atomic():
            action(0)
            assert pool.submit(try_rollback_lock).result(timeout=10) == "55P03"
        assert pool.submit(try_rollback_lock).result(timeout=10) is None


def test_renewal_child_retries_after_database_error(owner, monkeypatch):
    attempts = []

    def step(generation):
        attempts.append(generation)
        if len(attempts) == 1:
            raise DatabaseError()
        return False

    monkeypatch.setattr(renewal, "run_once", step)
    assert run_child(monkeypatch, renew=True) == [2, 1]
    assert attempts == [0, 0]
