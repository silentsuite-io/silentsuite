"""Hosted worker integration with a synthetic provider and the owner API."""

from datetime import timedelta
from io import StringIO
from uuid import uuid4

import pytest
from django.core.management import call_command
from django.core.management.base import CommandError
from django.db import connection
from django.db.models.functions import Now
from django.utils import timezone

from . import config, keys, provider, test_control, worker
from .control import dispatch
from .models import DeploymentGate, Discovery, Job, Operation, Resource, Source

pytestmark = pytest.mark.django_db(transaction=True)
# The fixtures stub admission. The restart test needs the heartbeat check.
ENABLED = config.enabled


@pytest.fixture
def auth(settings, monkeypatch):
    auth = test_control.setup_owner(settings, monkeypatch)
    DeploymentGate.objects.update_or_create(pk=1, defaults={"enabled": True, "heartbeat": timezone.now()})

    def no_network(*args, **kwargs):
        pytest.fail("A worker test attempted a real exchange")

    monkeypatch.setattr(provider, "Transport", no_network)
    return auth


def step():
    Job.objects.update(due_at=timezone.now() - timedelta(seconds=1))
    ticket = worker.claim()
    assert ticket
    worker.process(ticket)


def candidate():
    return {
        "principal": "https://dav.example.org/me/", "collection": "https://dav.example.org/home/work/",
        "candidateId": str(uuid4()), "label": "Synthetic", "rights": ["read", "create", "update", "delete"],
    }


def resource():
    return {"href": "item.ics", "etag": '"1"', "ics": "synthetic", "rights": ["read", "update", "delete"]}


def fail(code, retry=None):
    def provider_error(*args, guard, **kwargs):
        guard()
        raise provider.ProviderError(code, retry)
    return provider_error


def test_discovery_and_checkpointed_publication(auth, monkeypatch):
    choice = candidate()

    def discover(credentials, *, guard):
        assert not connection.in_atomic_block and credentials == test_control.LOGIN
        guard()
        return [choice]

    monkeypatch.setattr(provider, "discover", discover)
    request = dispatch("discover", *auth, test_control.LOGIN)
    step()
    result = dispatch("discovery", *auth, request)
    assert result["state"] == "ready" and "collection" not in result["candidates"][0]
    dispatch("connect", *auth, {
        **request, "requestId": str(uuid4()), "selections": [{"candidateId": choice["candidateId"], "consent": "write"}],
    })
    item = resource()
    partial = {"done": False, "resources": [item]}

    def poll(profile, previous, stage, *, guard):
        guard()
        assert not connection.in_atomic_block and not previous
        if stage is None:
            return partial
        assert stage == partial
        return {"done": True, "resources": [item], "candidate": choice, "token": "token"}

    monkeypatch.setattr(provider, "snapshot", poll)
    step()
    assert not Resource.objects.exists()
    source = Source.objects.get()
    assert keys.unseal(source)["stage"]["data"] == partial and source.revision == 0
    step()
    source.refresh_from_db()
    assert source.state == "active" and source.revision == 1
    assert keys.unseal(source)["token"] == "token" and "stage" not in keys.unseal(source)
    assert keys.unseal(Resource.objects.get()) == item
    assert not Job.objects.get().lease_id and worker.claim() is None


def test_fences_and_incomplete_poll(auth, monkeypatch):
    source = test_control.active(auth)
    row = test_control.member(source)
    ticket = worker.claim()
    assert ticket and not worker.claim()
    Job.objects.update(lease_until=timezone.now() - timedelta(seconds=1))
    newer = worker.claim()
    assert newer.lease_id != ticket.lease_id
    with pytest.raises(worker.Fenced):
        worker.guard(ticket)
    monkeypatch.setattr(provider, "snapshot", fail("transient", 1800))
    worker.process(newer)
    assert Job.objects.get().due_at > timezone.now() + timedelta(minutes=29)
    assert Resource.objects.filter(pk=row.pk).exists()
    Source.objects.update(last_success=timezone.now() - timedelta(minutes=11))
    page = dispatch("changes", *auth, {"epoch": 1, "sinceRevision": 0}, source.pk)
    assert page["stale"] and page["upserts"][0]["rights"] == ["read"]
    # An early wakeup must respect Retry-After.
    step()
    source.refresh_from_db()
    assert source.state == "active"
    data = keys.unseal(source)
    del data["retryAfter"]
    keys.seal(source, data)
    source.save()
    monkeypatch.setattr(provider, "snapshot", fail("uncertain"))
    step()
    source.refresh_from_db()
    assert source.state == "uncertain" and Resource.objects.count() == 1
    assert dispatch("changes", *auth, {"epoch": 1, "sinceRevision": 0}, source.pk)["stale"]


def test_revocation_during_exchange_and_session_logout(auth):
    dispatch("discover", *auth, test_control.LOGIN)
    ticket = worker.claim()
    auth[1].delete()
    with pytest.raises(worker.Fenced):
        worker.guard(ticket)
    assert not Discovery.objects.exists()


@pytest.mark.parametrize("reason", ["revoked", "unauthorized"])
def test_provider_access_loss(auth, monkeypatch, reason):
    source = test_control.active(auth)
    test_control.member(source)
    monkeypatch.setattr(provider, "snapshot", fail(reason))
    step()
    assert not Job.objects.exists()
    if reason == "revoked":
        assert not Source.objects.exists() and not Resource.objects.exists()
    else:
        source.refresh_from_db()
        assert source.state == "unauthorized" and source.epoch == 2 and "input" not in keys.unseal(source)
        test_control.denied(403, "changes", *auth, {"epoch": 2, "sinceRevision": 0}, source.pk)


def queue(auth, monkeypatch):
    source = test_control.active(auth)
    row = test_control.member(source)
    body = test_control.edit(row)
    dispatch("operations", *auth, body, source.pk)

    def prepare(profile, proposal, base, *, guard):
        guard()
        assert not connection.in_atomic_block and proposal == body
        return {"action": "update", "href": base["href"], "base": base, "ics": "updated", "etag": base["etag"]}

    monkeypatch.setattr(provider, "prepare", prepare)
    return source, row, body


def test_crash_after_dispatch_only_reconciles(auth, monkeypatch):
    source, row, body = queue(auth, monkeypatch)
    attempts = []

    def interrupted(profile, intent, *, guard):
        guard()
        assert not connection.in_atomic_block
        op = Operation.objects.get()
        assert op.phase == "dispatched" and keys.unseal(op)["intent"] == intent
        attempts.append(intent["href"])
        raise RuntimeError

    def reconcile(profile, intent, *, guard, expired):
        guard()
        return {**intent["base"], "ics": intent["ics"], "etag": '"2"'}

    monkeypatch.setattr(provider, "dispatch", interrupted)
    monkeypatch.setattr(provider, "reconcile", reconcile)
    with pytest.raises(RuntimeError):
        step()
    Job.objects.update(lease_until=timezone.now() - timedelta(seconds=1))
    step()
    receipt = dispatch("operations", *auth, body, source.pk)
    row.refresh_from_db()
    assert receipt["phase"] == "applied" and receipt["result"]["version"] == str(row.version)
    assert keys.unseal(row)["ics"] == "updated" and attempts == [keys.unseal(row)["href"]]
    Operation.objects.update(settled_at=timezone.now() - timedelta(days=3))
    worker.cleanup()
    assert set(keys.unseal(Operation.objects.get())) == {"digest", "result"}
    assert dispatch("operations", *auth, body, source.pk) == receipt


def test_same_generation_restart_reads_back_and_queued_work_waits(auth, monkeypatch):
    # Same-database maintenance removes the worker without a rollback, then starts one on the API's image.
    source, row, _ = queue(auth, monkeypatch)
    waiting = test_control.member(source)
    dispatch("operations", *auth, test_control.edit(waiting), source.pk)
    generation = DeploymentGate.objects.get().generation
    sent = []

    def prepare(profile, proposal, base, *, guard):
        guard()
        return {"action": "update", "href": base["href"], "base": base, "ics": "updated", "etag": base["etag"]}

    def removed(profile, intent, *, guard):
        guard()
        sent.append(intent["href"])
        raise RuntimeError

    def reconcile(profile, intent, *, guard, expired):
        guard()
        return {**intent["base"], "ics": intent["ics"], "etag": '"2"'}

    monkeypatch.setattr(provider, "prepare", prepare)
    monkeypatch.setattr(provider, "dispatch", removed)
    monkeypatch.setattr(provider, "reconcile", reconcile)
    with pytest.raises(RuntimeError):
        step()

    # No worker: the heartbeat expires, admission closes and nothing is fenced.
    monkeypatch.setattr(config, "configured", lambda: True)
    monkeypatch.setattr(config, "enabled", ENABLED)
    DeploymentGate.objects.update(heartbeat=timezone.now() - timedelta(minutes=3))
    Job.objects.update(due_at=timezone.now() - timedelta(seconds=1), lease_until=timezone.now() - timedelta(seconds=1))
    assert worker.claim(generation) is None
    test_control.denied(503, "operations", *auth, test_control.edit(test_control.member(source)), source.pk)
    status = StringIO()
    call_command("hosted_caldav_worker", "--status", stdout=status)
    assert status.getvalue() == f'{{"enabled":true,"heartbeat_fresh":false,"generation":{generation}}}\n'
    phases = dict(Operation.objects.values_list("resource_id", "phase"))
    assert phases == {row.pk: "dispatched", waiting.pk: "queued"}

    # A new supervisor reads the unchanged generation, and its child heartbeats before claiming.
    assert DeploymentGate.objects.filter(enabled=True).values_list("generation", flat=True).get() == generation
    DeploymentGate.objects.update(heartbeat=Now())

    def send(profile, intent, *, guard):
        guard()
        sent.append(intent["href"])

    monkeypatch.setattr(provider, "dispatch", send)
    for _ in range(2):
        Job.objects.update(due_at=timezone.now() - timedelta(seconds=1))
        ticket = worker.claim(generation)
        assert ticket
        worker.process(ticket)
    assert set(Operation.objects.values_list("phase", flat=True)) == {"applied"}
    row.refresh_from_db()
    waiting.refresh_from_db()
    # The interrupted write was read back, never resent. The queued write was sent once.
    assert sent == [keys.unseal(row)["href"], keys.unseal(waiting)["href"]]
    assert keys.unseal(row)["ics"] == keys.unseal(waiting)["ics"] == "updated"


def test_unknown_never_resends_and_disconnect_is_bounded(auth, monkeypatch):
    source, row, _ = queue(auth, monkeypatch)
    monkeypatch.setattr(provider, "dispatch", fail("unknown"))
    step()
    assert Operation.objects.get().phase == "unknown"
    test_control.denied(409, "operations", *auth, test_control.edit(row), source.pk)
    monkeypatch.setattr(provider, "dispatch", lambda *args, **kwargs: pytest.fail("resent"))
    monkeypatch.setattr(provider, "reconcile", fail("transient"))
    step()
    assert dispatch("disconnect", *auth, {"epoch": 1}, source.pk) == {"state": "disconnecting", "unknown": True}
    step()
    assert Source.objects.exists()
    Source.objects.update(state_changed_at=timezone.now() - timedelta(seconds=61))
    worker.cleanup()
    assert not any(model.objects.exists() for model in (Source, Operation, Resource, Job))


def test_disabled_and_rollback_fences(auth, monkeypatch):
    source, _, _ = queue(auth, monkeypatch)
    ticket = worker.claim()
    monkeypatch.setattr(config, "entitled", lambda owner: False)
    with pytest.raises(worker.Fenced):
        worker.guard(ticket)
    monkeypatch.setattr(config, "entitled", lambda owner: True)
    call_command("hosted_caldav_worker", "--rollback")
    source.refresh_from_db()
    assert source.epoch == 2 and source.state == "initializing" and source.last_success is None
    assert Operation.objects.get().phase == "denied"
    assert not DeploymentGate.objects.get().enabled and not worker.claim()
    with pytest.raises(worker.Fenced):
        worker.guard(ticket)
    with pytest.raises(CommandError):
        call_command("hosted_caldav_worker")


def test_pause_between_provider_response_and_publish(auth, monkeypatch):
    source = test_control.active(auth)
    row = test_control.member(source)

    def poll(profile, previous, stage, *, guard):
        guard()
        dispatch("pause", *auth, {"epoch": 1}, source.pk)
        return {"done": True, "candidate": profile["candidate"], "resources": [], "token": "late"}

    monkeypatch.setattr(provider, "snapshot", poll)
    step()
    source.refresh_from_db()
    assert source.state == "paused" and "token" not in keys.unseal(source)
    assert Resource.objects.get(pk=row.pk).removed_at is None


def test_confirmed_removal_advances_reset_floor(auth, monkeypatch):
    source = test_control.active(auth)
    row = test_control.member(source)

    def empty(profile, previous, stage, *, guard):
        guard()
        return {"done": True, "candidate": profile["candidate"], "resources": [], "token": "empty"}

    monkeypatch.setattr(provider, "snapshot", empty)
    step()
    body = {"epoch": 1, "sinceRevision": 2}
    assert dispatch("changes", *auth, body, source.pk)["removals"] == [str(row.pk)]
    Resource.objects.update(removed_at=timezone.now() - timedelta(days=3))
    worker.cleanup()
    assert not Resource.objects.exists()
    assert dispatch("changes", *auth, body, source.pk)["reset"]


@pytest.mark.postgres_only
def test_parallel_claims_do_not_share_a_lease(auth):
    from .test_races import race

    test_control.active(auth)
    results = race(worker.claim, worker.claim)
    assert results.count(None) == 1
    worker.guard(next(ticket for ticket in results if ticket))


@pytest.mark.parametrize("reason", ["denied", "unsupported", "conflict"])
def test_failed_preflight_cannot_dispatch(auth, monkeypatch, reason):
    queue(auth, monkeypatch)
    monkeypatch.setattr(provider, "prepare", fail(reason))
    monkeypatch.setattr(provider, "dispatch", lambda *args, **kwargs: pytest.fail("unexpected mutation"))
    step()
    op = Operation.objects.get()
    assert op.phase == reason and op.dispatch_at is None


@pytest.mark.parametrize("case", ["complete", "partial", "full"])
def test_unknown_create_read_back_after_poll(auth, monkeypatch, case):
    partial = case != "complete"
    source = test_control.active(auth)
    body = {
        "opId": str(uuid4()), "epoch": 1, "action": "create",
        "fields": {
            "SUMMARY": "Lunch", "DTSTART": {"form": "utc", "value": "20261215T120000Z"},
            "DTEND": {"form": "utc", "value": "20261215T130000Z"},
        },
    }
    dispatch("operations", *auth, body, source.pk)
    item = resource()

    def prepare(profile, proposal, base, *, guard):
        guard()
        return {"action": "create", "base": None, "href": item["href"], "ics": item["ics"], "etag": None}

    def snapshot(profile, previous, stage, *, guard):
        guard()
        result = {"done": True, "resources": [item], "candidate": profile["candidate"], "token": "new"}
        if case == "full" and not previous:
            result["resources"] = [dict(item, href="other.ics")]
            result["overflow"] = {"listed": 2, "oversized": 0, "excess": 1, "fileLabel": None, "blocked": False}
        elif partial and not previous:
            result["overflow"] = {"listed": 2, "oversized": 1, "excess": 0, "fileLabel": None, "blocked": False}
        return result

    monkeypatch.setattr(provider, "prepare", prepare)
    monkeypatch.setattr(provider, "dispatch", fail("unknown"))
    monkeypatch.setattr(provider, "reconcile", fail("unknown"))
    monkeypatch.setattr(provider, "snapshot", snapshot)
    step()
    monkeypatch.setattr(provider, "dispatch", lambda *args, **kwargs: pytest.fail("resent"))
    step()
    step()
    row = Resource.objects.get()
    op = Operation.objects.get()
    assert op.phase == "unknown"
    if case == "full":
        # Model a full calendar with one slot so the pending file did not fit.
        monkeypatch.setattr(provider, "_MAX_MEMBERS", 1)
        assert op.resource_id is None
    else:
        assert op.resource_id == row.pk
    if partial:
        source.refresh_from_db()
        assert source.state == "uncertain"
        ready = test_control.ready(auth)
        query = {"epoch": 1, "discoveryId": ready["discoveryId"], **ready["selections"][0]}
        assert dispatch("reauthorize", *auth, query, source.pk)["epoch"] == 2
    monkeypatch.setattr(provider, "reconcile", lambda *args, **kwargs: item)
    step()
    assert Resource.objects.count() == 1
    if case == "full":
        op.refresh_from_db()
        source.refresh_from_db()
        assert op.phase == "unknown" and source.state == "uncertain"
        step()  # A complete listing now replaces the other file.
        step()  # Confirm the write against its newly bound row.
        op.refresh_from_db()
        source.refresh_from_db()
        assert source.state == "active" and op.phase == "applied"
        assert Resource.objects.get(removed_at=None).pk == op.resource_id
        return
    if partial:
        op.refresh_from_db()
        assert op.phase == "applied" and op.resource_id == row.pk
        step()
        source.refresh_from_db()
        assert source.state == "active" and Resource.objects.get().pk == row.pk
        return
    assert dispatch("operations", *auth, body, source.pk)["result"] == {
        "resourceId": str(row.pk), "version": str(row.version),
    }


def test_unknown_after_epoch_change_only_checks_the_provider(auth, monkeypatch):
    source, _, _ = queue(auth, monkeypatch)
    monkeypatch.setattr(provider, "dispatch", fail("unknown"))
    step()
    Operation.objects.update(dispatch_at=timezone.now() - timedelta(minutes=3))
    Source.objects.filter(pk=source.pk).update(epoch=2)

    def verify(profile, intent, *, guard, expired):
        guard()
        assert expired
        raise provider.ProviderError("conflict")

    monkeypatch.setattr(provider, "reconcile", verify)
    monkeypatch.setattr(provider, "dispatch", lambda *a, **kw: pytest.fail("unexpected resend"))
    step()
    assert Operation.objects.get().phase == "conflict"


def test_batch_preserves_last_good_checkpoint_on_retry(auth, monkeypatch):
    source = test_control.active(auth)
    calls = []

    def advance(profile, previous, stage, *, guard):
        guard()
        calls.append(stage)
        if not stage:
            return {"done": False, "pending": ["last", "first"], "resources": []}
        if stage["pending"].pop() == "first":
            return stage
        raise provider.ProviderError("transient", 90)

    monkeypatch.setattr(provider, "snapshot", advance)
    step()
    source.refresh_from_db()
    assert len(calls) == 3
    assert keys.unseal(source)["stage"]["data"]["pending"] == ["last"]
    assert source.next_poll > timezone.now() + timedelta(seconds=80)


def test_only_the_selected_calendar_syncs_and_disconnect_stops_requests(auth, monkeypatch):
    home = "https://dav.example.org/home/"
    team, personal = home + "team/", home + "personal/"
    choices = [
        dict(candidate(), collection=team, label="Team"),
        dict(candidate(), collection=personal, label="Personal"),
    ]

    def event(summary):
        return {"href": "shared.ics", "etag": f'"{summary}"', "ics": f"synthetic {summary}",
                "rights": ["read", "update", "delete"]}

    remote = {team: [event("team-1")], personal: [event("personal-1")]}
    requests = []

    def discover(credentials, *, guard):
        guard()
        requests.append("discover")
        return choices

    def poll(profile, previous, stage, *, guard):
        guard()
        collection = profile["candidate"]["collection"]
        requests.append(collection)
        return {"done": True, "resources": remote[collection], "candidate": profile["candidate"], "token": "t"}

    def unexpected(*args, **kwargs):
        pytest.fail("unexpected provider exchange")

    monkeypatch.setattr(provider, "discover", discover)
    monkeypatch.setattr(provider, "snapshot", poll)
    for name in ("prepare", "dispatch", "reconcile"):
        monkeypatch.setattr(provider, name, unexpected)

    request = dispatch("discover", *auth, test_control.LOGIN)
    step()
    found = dispatch("discovery", *auth, request)["candidates"]
    assert sorted(choice["label"] for choice in found) == ["Personal", "Team"]
    selected = next(choice["candidateId"] for choice in found if choice["label"] == "Team")
    [source_id] = dispatch("connect", *auth, {
        **request, "requestId": str(uuid4()), "selections": [{"candidateId": selected, "consent": "read"}],
    })["sourceIds"]
    assert Source.objects.count() == 1 and Job.objects.filter(source__isnull=False).count() == 1
    step()

    def visible():
        page = dispatch("changes", *auth, {"epoch": 1, "sinceRevision": 0}, source_id)
        return sorted(row["ics"] for row in page["upserts"])

    assert visible() == ["synthetic team-1"]

    # Both remote calendars change before the next refresh.
    remote[team] = [event("team-2"), dict(event("team-3"), href="added.ics")]
    remote[personal] = [event("personal-2"), dict(event("personal-3"), href="added.ics")]
    step()
    assert visible() == ["synthetic team-2", "synthetic team-3"]
    assert requests == ["discover", team, team]
    assert all("personal" not in keys.unseal(row)["ics"] for row in Resource.objects.all())

    # The next refresh is already claimed when the owner disconnects.
    Job.objects.update(due_at=timezone.now() - timedelta(seconds=1))
    ticket = worker.claim()
    assert ticket and str(ticket.source_id) == str(source_id)
    assert dispatch("disconnect", *auth, {"epoch": 1}, source_id) == {"state": "disconnected", "unknown": False}
    worker.process(ticket)
    Job.objects.update(due_at=timezone.now() - timedelta(seconds=1))
    assert worker.claim() is None
    worker.cleanup()
    assert requests == ["discover", team, team]
    assert not any(model.objects.exists() for model in (Source, Resource, Job, Operation))


@pytest.mark.parametrize("error,reason", [
    ("unauthorized", "login"), ("not_found", "address"),
    ("unsupported", "unsupported"), ("transient", "unavailable"), ("private provider message", "unavailable"),
])
def test_failed_discovery_returns_only_a_safe_reason(auth, monkeypatch, error, reason):
    monkeypatch.setattr(provider, "discover", fail(error))
    request = dispatch("discover", *auth, test_control.LOGIN)
    step()
    assert dispatch("discovery", *auth, request) == {"state": "failed", "candidates": [], "reason": reason}
    assert keys.unseal(Discovery.objects.get()) == {"candidates": [], "reason": reason}


def test_private_address_discovery_discloses_no_dns_results(auth, monkeypatch):
    def private(*args, guard):
        guard()
        raise worker.NonPublicAddress("unsupported")

    monkeypatch.setattr(provider, "discover", private)
    request = dispatch("discover", *auth, test_control.LOGIN)
    step()
    assert dispatch("discovery", *auth, request) == {"state": "failed", "candidates": [], "reason": "private"}


def test_initial_failure_clears_after_progress(auth, monkeypatch):
    dispatch("connect", *auth, test_control.ready(auth))
    monkeypatch.setattr(provider, "snapshot", fail("unsupported"))
    step()
    assert dispatch("sources", *auth, {})["sources"][0]["syncIssue"] == "unsupported"
    monkeypatch.setattr(provider, "snapshot", lambda *args, **kwargs: {"done": False, "resources": []})
    step()
    assert "syncIssue" not in dispatch("sources", *auth, {})["sources"][0]


def test_partial_first_copy_is_owner_only_until_complete(auth, monkeypatch):
    dispatch("connect", *auth, test_control.ready(auth))
    issue = {"listed": 2, "oversized": 1, "excess": 0, "fileLabel": "big.ics", "blocked": False}
    item = resource()
    calls = []

    def poll(profile, previous, stage, *, guard):
        guard()
        if previous:
            assert previous == [item] and "token" not in profile
            return {"done": True, "candidate": profile["candidate"], "resources": previous, "token": "complete"}
        if not stage:
            return {"done": False, "overflow": issue, "pending": ["item.ics"]}
        return {"done": True, "candidate": profile["candidate"], "resources": [item],
                "token": None, "overflow": issue, "removed": []}

    monkeypatch.setattr(provider, "snapshot", poll)
    monkeypatch.setattr(worker.dav_v2_store, "reconcile_source", lambda *_: calls.append("reconcile"))
    monkeypatch.setattr(worker.dav_v2, "refresh_source", lambda *a, **kw: calls.append("refresh"))
    step()
    source = Source.objects.get()
    assert source.state == "uncertain" and "partialStage" in keys.unseal(source)
    status = dispatch("sources", *auth, {})["sources"][0]
    assert status["state"] == "initializing" and not status["rights"] and status["overflow"] == issue
    step()
    status = dispatch("sources", *auth, {})["sources"][0]
    assert status["state"] == "uncertain" and status["stale"] and status["lastSuccess"] is None
    assert status["rights"] == ["read"] and status["overflow"] == issue and not calls
    page = dispatch("changes", *auth, {"epoch": 1, "sinceRevision": 0}, source.pk)
    assert page["stale"] and page["upserts"][0]["rights"] == ["read"]
    row = Resource.objects.get()
    test_control.denied(403, "operations", *auth, test_control.edit(row), source.pk)
    step()
    source.refresh_from_db()
    assert source.state == "active" and source.last_success and keys.unseal(source)["token"] == "complete"
    assert "overflow" not in dispatch("sources", *auth, {})["sources"][0]
    assert calls == ["reconcile", "refresh"] and Resource.objects.get().pk == row.pk


def test_existing_overflow_preserves_queued_edit_and_snapshot(auth, monkeypatch):
    source, row, body = queue(auth, monkeypatch)
    before = keys.unseal(Operation.objects.get())

    def too_large(*args, **kwargs):
        raise provider.EventTooLarge()

    monkeypatch.setattr(provider, "prepare", too_large)
    step()
    source.refresh_from_db()
    assert source.state == "uncertain" and source.revision == 2 and source.last_success
    assert dispatch("sources", *auth, {})["sources"][0]["overflow"]["blocked"]
    assert Resource.objects.get().version == row.version
    assert Operation.objects.get().phase == "queued" and keys.unseal(Operation.objects.get()) == before
    assert before["proposal"] == body

    def recovered(profile, previous, stage, *, guard):
        return {"done": True, "candidate": profile["candidate"], "resources": previous, "token": "new"}

    monkeypatch.setattr(provider, "snapshot", recovered)
    step()
    source.refresh_from_db()
    assert source.state == "active" and "overflow" not in keys.unseal(source)
    assert Resource.objects.get().version == row.version
    assert Operation.objects.get().phase == "queued" and keys.unseal(Operation.objects.get()) == before


def test_partial_checkpoint_cannot_drop_a_known_row(auth, monkeypatch):
    source = test_control.active(auth)
    row = test_control.member(source)
    issue = {"listed": 1, "oversized": 1, "excess": 0, "fileLabel": None, "blocked": False}

    def incomplete(profile, previous, stage, *, guard):
        return {"done": True, "candidate": profile["candidate"], "resources": [],
                "overflow": issue, "removed": [], "token": None}

    monkeypatch.setattr(provider, "snapshot", incomplete)
    step()
    source.refresh_from_db()
    assert source.state == "uncertain" and source.revision == 2
    assert Resource.objects.get(removed_at=None).version == row.version


def test_unknown_write_blocks_alias_after_row_disappears(auth, monkeypatch):
    source, row, _ = queue(auth, monkeypatch)
    target = "item%40day.ics"
    worker._save(row, dict(keys.unseal(row), href=target))
    monkeypatch.setattr(provider, "dispatch", fail("unknown"))
    step()
    monkeypatch.setattr(provider, "dispatch", lambda *args, **kwargs: pytest.fail("resent"))
    monkeypatch.setattr(provider, "reconcile", fail("unknown"))
    step()
    row.removed_at = timezone.now()
    row.save()

    def poll(profile, previous, stage, *, guard):
        guard()
        assert previous == [] and profile["intentHrefs"] == [target]
        return {"done": True, "resources": [dict(resource(), href="item@day.ics")],
                "candidate": profile["candidate"], "token": "new"}

    monkeypatch.setattr(provider, "snapshot", poll)
    step()
    source.refresh_from_db()
    assert source.state == "uncertain" and source.revision == 2
    assert "token" not in keys.unseal(source) and "intentHrefs" not in keys.unseal(source)
    assert Operation.objects.get().phase == "unknown"
    assert Resource.objects.get().removed_at is not None


def test_slow_provider_stops_before_supervisor_and_reschedules(auth, monkeypatch):
    test_control.active(auth)
    ticket = worker.claim()

    def slow(*args, guard, **kwargs):
        monkeypatch.setattr(worker.time, "monotonic", lambda: ticket.start_before + 1)
        guard()
        pytest.fail("Started another exchange after the job budget")

    monkeypatch.setattr(provider, "snapshot", slow)
    worker.process(ticket)
    job = Job.objects.get(pk=ticket.job_id)
    assert job.lease_id is None and job.due_at > timezone.now() + timedelta(seconds=20)
