import base64
from datetime import timedelta
from uuid import uuid4

import pytest
from django.contrib.auth import get_user_model
from django.utils import timezone
from fastapi import HTTPException
from fastapi.responses import JSONResponse

from etebase_server.django.token_auth.models import AuthToken

from . import config, control, keys
from .control import dispatch
from .models import Discovery, Job, Operation, Resource, Source

pytestmark = pytest.mark.django_db

LOGIN = {
    "endpoint": "https://dav.example.org/home/",
    "username": "synthetic",
    "appPassword": "synthetic-app-password",
    "consent": True,
}


def session(name):
    owner = get_user_model().objects.create_user(username=name, password=None)
    return owner, AuthToken.objects.create(user=owner)


def setup_owner(settings, monkeypatch):
    settings.ETEBASE_HOSTED_CALDAV_DEPLOYMENT = "synthetic"
    monkeypatch.setattr(config, "enabled", lambda: True)
    monkeypatch.setattr(config, "entitled", lambda owner: True)
    monkeypatch.setattr(keys, "load_keyring", lambda: keys.Keyring(1, {1: bytes(32)}))
    return session("owner")


@pytest.fixture
def auth(settings, monkeypatch):
    return setup_owner(settings, monkeypatch)


def denied(code, *args):
    with pytest.raises(HTTPException) as error:
        dispatch(*args)
    assert error.value.status_code == code


def ready(auth, paths=("work",), consent="write"):
    result = dispatch("discover", *auth, LOGIN)
    row = Discovery.objects.get(pk=result["discoveryId"])
    data = keys.unseal(row)
    assert data == {"input": LOGIN, "candidates": []}
    selections = []
    for path in paths:
        candidate_id = str(uuid4())
        data["candidates"].append({
            "candidateId": candidate_id,
            "principal": "https://dav.example.org/me/",
            "collection": f"https://dav.example.org/home/{path}/",
            "label": "Work",
            "rights": list(control.RIGHTS),
        })
        selections.append({"candidateId": candidate_id, "consent": consent})
    row.state = "ready"
    keys.seal(row, data)
    row.save()
    return {**result, "requestId": str(uuid4()), "selections": selections}


def active(auth, consent="write"):
    source_id = dispatch("connect", *auth, ready(auth, consent=consent))["sourceIds"][0]
    source = Source.objects.get(pk=source_id)
    source.state = "active"
    source.last_success = timezone.now()
    source.revision = 2
    source.save()
    return source


def member(source, revision=1, ics="synthetic"):
    row = Resource(source=source, revision=revision)
    keys.seal(row, {"href": f"{row.pk}.ics", "etag": '"1"', "ics": ics, "rights": ["read", "update", "delete"]})
    row.save()
    return row


def edit(row):
    return {
        "opId": str(uuid4()),
        "epoch": 1,
        "action": "update",
        "resourceId": str(row.pk),
        "baseVersion": str(row.version),
        "componentKey": {"uid": "event", "recurrenceId": None},
        "changes": [{"field": "SUMMARY", "before": None, "after": "Dinner"}],
    }


def test_session_and_owner_boundaries(auth):
    owner, token = auth
    other = session("other")
    body = ready(auth)
    query = {"discoveryId": body["discoveryId"]}
    denied(404, "discovery", owner, AuthToken.objects.create(user=owner), query)
    denied(404, "connect", *other, body)
    choice = dispatch("discovery", *auth, query)["candidates"][0]
    assert set(choice) == {"candidateId", "label", "rights"}
    token.delete()
    assert not Discovery.objects.exists() and not Job.objects.exists()


def test_expiry_and_consent(auth):
    for changes in ({"consent": 1}, {"consent": False}, {"endpoint": "http://dav.example.org"}, {"other": 1}):
        denied(400, "discover", *auth, {**LOGIN, **changes})
    body = ready(auth)
    Discovery.objects.update(expires_at=timezone.now())
    denied(404, "connect", *auth, body)
    assert not Discovery.objects.exists() and not Job.objects.exists()
    assert not Source.objects.exists()


def test_atomic_connect_and_replay(auth):
    denied(409, "connect", *auth, ready(auth, ("same", "same")))
    assert not Source.objects.exists()
    body = ready(auth, ("one", "two"))
    ids = dispatch("connect", *auth, body)["sourceIds"]
    assert len(set(ids)) == 2 and Job.objects.filter(source__isnull=False).count() == 2
    assert not Discovery.objects.filter(pk=body["discoveryId"]).exists()
    assert dispatch("connect", *auth, body)["sourceIds"] == ids
    denied(409, "connect", *auth, {**body, "selections": body["selections"][::-1]})
    denied(409, "connect", *auth, ready(auth, ("two",)))
    dispatch("disconnect", *auth, {"epoch": 1}, ids[0])
    denied(409, "connect", *auth, body)


def test_changes_reset_stale_and_expiry(auth):
    source = active(auth)
    row = member(source)
    gone = Resource(source=source, revision=2, removed_at=timezone.now())
    keys.seal(gone, {})
    gone.save()
    query = {"sinceRevision": 1, "epoch": 1}
    page = dispatch("changes", *auth, query, source.pk)
    assert page["removals"] == [str(gone.pk)] and not page["reset"] and not page["upserts"]
    source.reset_floor = 2
    source.last_success -= timedelta(minutes=10)
    source.save()
    page = dispatch("changes", *auth, query, source.pk)
    assert page["stale"] and page["reset"] and not page["removals"]
    assert page["upserts"][0]["rights"] == ["read"]
    denied(403, "operations", *auth, edit(row), source.pk)
    source.valid_until = timezone.now()
    source.save()
    denied(403, "changes", *auth, query, source.pk)


def test_uncertain_keeps_only_last_verified_snapshot_readable(auth):
    source = active(auth)
    row = member(source)
    source.state = "uncertain"
    source.save()
    status = dispatch("sources", *auth, {})["sources"][0]
    assert status["state"] == "uncertain" and status["lastSuccess"] == source.last_success.isoformat()
    assert status["stale"] and status["rights"] == ["read"]
    query = {"sinceRevision": 0, "epoch": 1}
    page = dispatch("changes", *auth, query, source.pk)
    assert page["stale"] and page["upserts"][0]["ics"] == "synthetic"
    assert page["upserts"][0]["rights"] == ["read"]
    denied(403, "operations", *auth, edit(row), source.pk)
    assert not Operation.objects.exists()
    Source.objects.update(last_success=None)
    assert dispatch("sources", *auth, {})["sources"][0]["rights"] == []
    denied(403, "changes", *auth, query, source.pk)


def test_json_expansion_cannot_block_pagination(auth):
    source = active(auth)
    first = member(source, ics="a" * 800_000)
    prefix = "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nSUMMARY:é"
    suffix = "\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
    ics = prefix + "\\" * (2**20 - len((prefix + suffix).encode())) + suffix
    second = member(source, revision=2, ics=ics)
    query = {"sinceRevision": 0, "epoch": 1}
    page = dispatch("changes", *auth, query, source.pk)
    assert page["upserts"][0]["resourceId"] == str(first.pk) and "ics" in page["upserts"][0]
    assert page["nextCursor"] and len(JSONResponse(page).body) <= 2**21
    last = dispatch("changes", *auth, {**query, "cursor": page["nextCursor"]}, source.pk)
    assert last["nextCursor"] is None and len(JSONResponse(last).body) <= 2**21
    (item,) = last["upserts"]
    assert item["resourceId"] == str(second.pk) and "ics" not in item
    assert base64.b64decode(item["icsBase64"], validate=True) == ics.encode()


def test_cursor_scope_and_byte_limit(auth):
    source = active(auth)
    for _ in range(3):
        member(source, ics="é" * 510_000)
    query = {"sinceRevision": 0, "epoch": 1}
    page = dispatch("changes", *auth, query, source.pk)
    assert len(page["upserts"]) == 2 and len(JSONResponse(page).body) <= 2**21
    query["cursor"] = page["nextCursor"]
    last = dispatch("changes", *auth, query, source.pk)
    assert len(last["upserts"]) == 1 and last["nextCursor"] is None
    denied(409, "changes", *auth, {**query, "sinceRevision": 1}, source.pk)
    denied(409, "changes", *auth, {**query, "cursor": "bad"}, source.pk)
    Source.objects.update(revision=3)
    denied(409, "changes", *auth, query, source.pk)


def test_receipts_and_epoch_fence(auth, monkeypatch):
    source = active(auth)
    row = member(source)
    body = edit(row)
    for extra in (
        {"href": "other"}, {"epoch": True}, {"changes": body["changes"] * 2},
        {"changes": [{"field": "DTSTART", "before": "a", "after": "b"}]},
    ):
        denied(400, "operations", *auth, {**body, **extra}, source.pk)
    denied(409, "operations", *auth, {**body, "baseVersion": str(uuid4())}, source.pk)
    queued = dispatch("operations", *auth, body, source.pk)
    assert queued["phase"] == "queued"
    assert dispatch("operations", *auth, body, source.pk) == queued
    denied(409, "operations", *auth, edit(row), source.pk)
    denied(409, "operations", *auth, {**body, "baseVersion": str(uuid4())}, source.pk)
    query = {"opId": body["opId"]}
    denied(404, "operation-status", *session("other"), query, source.pk)
    monkeypatch.setattr(control, "MAX_RECEIPTS", 1)
    denied(413, "operations", *auth, edit(member(source)), source.pk)
    assert dispatch("sources", *auth, {})["sources"][0]["atCapacity"]
    assert dispatch("pause", *auth, {"epoch": 1}, source.pk)["epoch"] == 2
    assert not Job.objects.exists()
    denied(409, "operations", *auth, body, source.pk)
    assert dispatch("operation-status", *auth, query, source.pk)["phase"] == "denied"
    assert dispatch("resume", *auth, {"epoch": 2}, source.pk)["state"] == "initializing"
    assert Job.objects.get().source_id == source.pk


def test_reauthorize_same_binding_only(auth):
    source = active(auth, "read")
    denied(403, "operations", *auth, edit(member(source)), source.pk)
    for path in ("other", "work"):
        body = ready(auth, (path,))
        query = {"epoch": 1, "discoveryId": body["discoveryId"], **body["selections"][0]}
        if path == "other":
            denied(409, "reauthorize", *auth, query, source.pk)
        else:
            assert dispatch("reauthorize", *auth, query, source.pk)["epoch"] == 2
    source.refresh_from_db()
    assert keys.unseal(source)["consent"] == "write" and source.last_success is None


def test_opaque_purge_with_unreadable_profile(auth, monkeypatch):
    source = active(auth)
    dispatch("operations", *auth, edit(member(source)), source.pk)
    Operation.objects.update(phase="dispatched")
    Source.objects.update(ciphertext=b"corrupt")
    denied(503, "changes", *auth, {"epoch": 1, "sinceRevision": 0}, source.pk)
    assert dispatch("sources", *auth, {})["sources"][0]["label"] is None
    monkeypatch.setattr(config, "enabled", lambda: False)
    denied(503, "discover", *auth, LOGIN)
    assert not dispatch("sources", *auth, {})["enabled"]
    denied(404, "disconnect", *session("other"), {"epoch": 1}, source.pk)
    assert dispatch("disconnect", *auth, {"epoch": 1}, source.pk)["unknown"]
    assert all(not model.objects.exists() for model in (Source, Operation, Resource, Job))


@pytest.mark.parametrize("phase", ["dispatched", "unknown"])
def test_disconnect_fences_and_bounds_reconciliation(auth, phase):
    source = active(auth)
    for _ in range(2):
        dispatch("operations", *auth, edit(member(source)), source.pk)
    uncertain = Operation.objects.first()
    uncertain.phase = phase
    uncertain.save()
    old_job = Job.objects.get()
    old_job.lease_id = uuid4()
    old_job.lease_until = timezone.now() + timedelta(seconds=60)
    old_job.save()
    draining = {"state": "disconnecting", "unknown": True}
    assert dispatch("disconnect", *auth, {"epoch": 1}, source.pk) == draining
    source.refresh_from_db()
    assert (source.epoch, source.revision, source.state) == (2, 3, "disconnecting")
    assert set(Operation.objects.values_list("phase", flat=True)) == {phase, "denied"}
    job = Job.objects.get()
    assert job.pk != old_job.pk and job.lease_id is None and job.due_at <= timezone.now()
    started = source.state_changed_at
    assert dispatch("disconnect", *auth, {"epoch": 2}, source.pk) == draining
    source.refresh_from_db()
    assert source.state_changed_at == started and Job.objects.get().pk == job.pk
    denied(409, "resume", *auth, {"epoch": 2}, source.pk)
    denied(409, "reauthorize", *auth, {
        "epoch": 2, "candidateId": str(uuid4()), "discoveryId": str(uuid4()), "consent": "read",
    }, source.pk)
    assert dispatch("sources", *auth, {})["sources"][0]["rights"] == []
    Source.objects.update(state_changed_at=started - timedelta(seconds=60))
    if phase == "dispatched":
        assert dispatch("disconnect", *auth, {"epoch": 2}, source.pk) == {"state": "disconnected", "unknown": True}
    else:
        assert dispatch("sources", *auth, {})["sources"] == []
    assert all(not model.objects.exists() for model in (Source, Operation, Resource, Job))


def test_entitlement_loss_blocks_admission_and_allows_purge(auth, monkeypatch):
    source = active(auth)
    dispatch("operations", *auth, edit(member(source)), source.pk)
    Operation.objects.update(phase="unknown")
    monkeypatch.setattr(config, "entitled", lambda owner: False)
    denied(503, "discover", *auth, LOGIN)
    denied(503, "changes", *auth, {"epoch": 1, "sinceRevision": 0}, source.pk)
    status = dispatch("sources", *auth, {})
    assert not status["enabled"] and status["sources"][0]["label"] is None
    assert [entry["sourceId"] for entry in status["sources"]] == [str(source.pk)]
    assert dispatch("disconnect", *auth, {"epoch": 1}, source.pk) == {"state": "disconnecting", "unknown": True}
    assert dispatch("sources", *auth, {})["sources"][0]["state"] == "disconnecting"
    Source.objects.update(state_changed_at=timezone.now() - timedelta(seconds=61))
    assert dispatch("sources", *auth, {}) == {"enabled": False, "sources": []}
    assert not Job.objects.exists()


def test_initial_progress_only_exposes_current_checkpoint_counts(auth):
    dispatch("connect", *auth, ready(auth))
    source = Source.objects.get()
    profile = keys.unseal(source)
    profile["stage"] = {
        "epoch": source.epoch, "revision": source.revision, "startedAt": timezone.now().isoformat(),
        "data": {"resources": [{"ics": "private-event"}], "pending": ["private-path", "another-path"]},
    }
    keys.seal(source, profile)
    source.save()
    status = dispatch("sources", *auth, {})["sources"][0]
    assert status["progress"] == {"done": 1, "total": 3}
    assert "private" not in str(status) and status["rights"] == []
    source.epoch += 1
    source.save()
    assert "progress" not in dispatch("sources", *auth, {})["sources"][0]
