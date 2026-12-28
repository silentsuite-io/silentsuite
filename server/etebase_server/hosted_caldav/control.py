"""Owner transactions for hosted calendars. Only a worker may contact a provider."""

import base64
import hashlib
import json
from datetime import timedelta
from uuid import UUID

from django.conf import settings
from django.contrib.auth import get_user_model
from django.core import signing
from django.db import connection, transaction
from django.utils import timezone
from fastapi import HTTPException
from fastapi.responses import JSONResponse
from pydantic import ValidationError

from etebase_server.django.token_auth.models import AuthToken

from . import access, config, keys, schema
from .models import DeploymentGate, Discovery, Job, Operation, Resource, Source

MAX_RECEIPTS = 100_000
PENDING = ("queued", "dispatched")
RIGHTS = ("read", "create", "update", "delete")
CURSOR_SALT = "hosted_caldav.changes"


def _require(condition, status=409):
    if not condition:
        raise HTTPException(status_code=status)


def _digest(body):
    return hashlib.sha256(json.dumps(body, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def _save(row, data):
    keys.seal(row, data)
    row.save()


def _candidate(candidate):
    label = candidate["label"]
    return {
        "candidateId": candidate["candidateId"],
        "label": label if 0 < len(label) <= 256 and label.isprintable() else "Calendar",
        "rights": [right for right in RIGHTS if right in candidate["rights"]],
    }


def _binding(candidate):
    # Discovery supplies canonical URLs after checking both against the consented origin.
    return candidate["principal"], candidate["collection"]


def _selection(data, selection):
    matches = [item for item in data["candidates"] if item["candidateId"] == selection.candidateId]
    _require(len(matches) == 1)
    candidate = matches[0]
    rights = _candidate(candidate)["rights"]
    _require("read" in rights and (selection.consent == "read" or len(rights) > 1), 403)
    return {"input": data["input"], "candidate": candidate, "consent": selection.consent}


def _discovery(owner, token, request):
    row = Discovery.objects.select_for_update().filter(owner=owner, token=token, pk=request.discoveryId).first()
    _require(row and row.expires_at > timezone.now(), 404)
    data = keys.unseal(row)
    _require(len(data["candidates"]) <= 64, 413)
    return row, data


def _connect(owner, token, request, body):
    sources = list(Source.objects.select_for_update().filter(owner=owner).order_by("id"))
    profiles = {source: keys.unseal(source) for source in sources}
    digest = _digest(body)
    previous = [source for source in sources if str(source.request_id) == request.requestId]
    if previous:
        _require(len(previous) == len(request.selections) and all(s.selection_digest == digest for s in previous))
        by_index = {profiles[s]["selectionIndex"]: str(s.pk) for s in previous}
        return {"sourceIds": [by_index[i] for i in range(len(previous))]}

    discovery, data = _discovery(owner, token, request)
    _require(discovery.state == "ready")
    _require(len(sources) + len(request.selections) <= 8, 413)
    seen = {_binding(profile["candidate"]) for profile in profiles.values()}
    ids = []
    for index, selection in enumerate(request.selections):
        profile = _selection(data, selection)
        binding = _binding(profile["candidate"])
        _require(binding not in seen)
        seen.add(binding)
        # Reauthorization replaces the candidate ID, but connect retries keep their order.
        profile["selectionIndex"] = index
        source = Source(owner=owner, request_id=request.requestId, selection_digest=digest)
        _save(source, profile)
        Job.objects.create(source=source)
        ids.append(str(source.pk))
    discovery.delete()
    return {"sourceIds": ids}


def _expired(source, now):
    return source.valid_until is not None and source.valid_until <= now


def _stale(source, now):
    return (
        source.state == "uncertain"
        or source.last_success is None
        or source.last_success + timedelta(minutes=10) <= now
    )


def _rights(source, profile, now):
    partial = source.state == "uncertain" and profile.get("partialEpoch") == source.epoch
    if (source.state not in ("active", "uncertain") or _expired(source, now)
            or (source.last_success is None and not partial)):
        return []
    rights = _candidate(profile["candidate"])["rights"]
    if "read" not in rights:
        return []
    return rights if profile["consent"] == "write" and not _stale(source, now) else ["read"]


def _status(source, enabled, now, *, premium_required=False):
    operations = Operation.objects.filter(source=source)
    capacity = operations.count() >= MAX_RECEIPTS
    status = {
        "sourceId": str(source.pk),
        "epoch": source.epoch,
        "revision": source.revision,
        "state": "expired" if _expired(source, now) else source.state,
        "validUntil": source.valid_until.isoformat() if source.valid_until else None,
        "lastSuccess": source.last_success.isoformat() if source.last_success else None,
        "nextPoll": source.next_poll.isoformat() if source.next_poll else None,
        "stale": _stale(source, now),
        "pending": operations.filter(phase__in=PENDING).count(),
        "atCapacity": capacity,
        "label": None,
        "capabilities": [],
        "rights": [],
    }
    if enabled or premium_required:
        try:
            profile = keys.unseal(source)
        except keys.KeyUnavailable:
            status["state"] = "unavailable"
        else:
            candidate = _candidate(profile["candidate"])
            if not enabled:
                # The signed-in owner needs the name to choose what to disconnect.
                status["label"] = candidate["label"]
                return status
            rights = _rights(source, profile, now)
            if status["state"] == "uncertain":
                if "overflow" in profile:
                    status["overflow"] = profile["overflow"]
                # Clients retain drafts during initialization. No snapshot from
                # an earlier authorization may be exposed while rebuilding.
                if not rights and source.last_success is None:
                    status["state"] = "initializing"
            status.update(
                label=candidate["label"], capabilities=candidate["rights"], rights=rights[:1] if capacity else rights
            )
            if status["state"] == "initializing":
                checkpoint = profile.get("stage", {})
                if (checkpoint.get("epoch") == source.epoch and checkpoint.get("revision") == source.revision
                        and checkpoint.get("startedAt") and "pending" in checkpoint["data"]):
                    cursor = checkpoint["data"]
                    # Only counts may leave the unpublished checkpoint.
                    done = len(cursor["resources"])
                    status["progress"] = {"done": done, "total": done + len(cursor["pending"])}
                failure = profile.get("syncFailure", {})
                if failure.get("epoch") == source.epoch:
                    status["syncIssue"] = failure["reason"]
    return status


def _changes(source, profile, request, now):
    rights = _rights(source, profile, now)
    _require("read" in rights, 403)
    if Operation.objects.filter(source=source).count() >= MAX_RECEIPTS:
        rights = ["read"]
    since = request.sinceRevision
    _require(since <= source.revision)
    reset = since == 0 or since < source.reset_floor
    scope = _digest([str(source.owner_id), str(source.pk), source.epoch, since, source.revision, reset])
    offset = 0
    if request.cursor is not None:
        try:
            bound, offset = signing.loads(request.cursor, salt=CURSOR_SALT)
        except signing.BadSignature:
            raise HTTPException(status_code=409) from None
        _require(bound == scope)

    rows = Resource.objects.filter(source=source)
    rows = rows.filter(removed_at=None) if reset else rows.filter(revision__gt=since)
    page = {
        "targetRevision": source.revision,
        "stale": _stale(source, now),
        "reset": reset,
        "upserts": [],
        "removals": [],
        "nextCursor": None,
    }
    # Reserve room for the signed continuation and JSON envelope. Count escaped UTF-8 bytes.
    budget = 2 * 1024 * 1024 - 2048
    remaining = budget
    for index, row in enumerate(rows.order_by("revision", "id")[offset : offset + 101].iterator(chunk_size=4)):
        if index == 100:
            page["nextCursor"] = signing.dumps([scope, offset + index], salt=CURSOR_SALT)
            break
        row.source = source
        data = keys.unseal(row)
        if row.removed_at:
            item = str(row.pk)
            bucket = "removals"
        else:
            _require("read" in data["rights"], 403)
            item = {
                "resourceId": str(row.pk),
                "version": str(row.version),
                "ics": data["ics"],
                "rights": [right for right in rights if right != "create" and right in data["rights"]],
            }
            bucket = "upserts"
        size = len(JSONResponse(item).body) + 1
        if size > budget and bucket == "upserts":
            # Escaped CRLF and backslashes can double a 1 MiB calendar in JSON.
            raw = item.pop("ics").encode("utf-8")
            _require(len(raw) <= 1024 * 1024, 413)
            item["icsBase64"] = base64.b64encode(raw).decode("ascii")
            size = len(JSONResponse(item).body) + 1
        remaining -= size
        if remaining < 0:
            _require(index, 413)
            page["nextCursor"] = signing.dumps([scope, offset + index], salt=CURSOR_SALT)
            break
        page[bucket].append(item)
    return page


def _receipt(operation, data):
    result = None
    if operation.phase == "applied":
        applied = data["result"]
        result = {"resourceId": str(UUID(applied["resourceId"]))}
        if applied.get("removed") is True:
            result["removed"] = True
        else:
            result["version"] = str(UUID(applied["version"]))
    return {"opId": str(operation.op_id), "phase": operation.phase, "result": result}


def _operation(source, profile, request, body, now):
    operations = Operation.objects.filter(source=source)
    previous = operations.filter(op_id=request.opId).first()
    if previous:
        data = keys.unseal(previous)
        _require(data["digest"] == _digest(body))
        return _receipt(previous, data)
    _require(request.action in _rights(source, profile, now), 403)
    _require(operations.count() < MAX_RECEIPTS and operations.filter(phase__in=PENDING).count() < 32, 413)
    target = None
    if request.action != "create":
        resource = Resource.objects.filter(source=source, pk=request.resourceId, removed_at=None).first()
        _require(resource, 404)
        _require(str(resource.version) == request.baseVersion)
        target = resource.pk
        _require(not operations.filter(resource_id=target, phase__in=(*PENDING, "unknown")).exists())
        resource.source = source
        rights = keys.unseal(resource)["rights"]
        _require("read" in rights and request.action in rights, 403)

    operation = Operation(source=source, op_id=request.opId, epoch=source.epoch, resource_id=target)
    data = {"proposal": body, "digest": _digest(body), "result": None}
    _save(operation, data)
    Job.objects.filter(source=source, due_at__gt=now).update(due_at=now)
    return _receipt(operation, data)


def _drain_expired(source, now):
    return source.state == "disconnecting" and now >= source.state_changed_at + timedelta(seconds=60)


def _transition(action, source, profile, request, token, now, enabled):
    operations = Operation.objects.filter(source=source)
    if action == "disconnect":
        unknown = operations.filter(phase__in=("dispatched", "unknown")).exists()
        drain = enabled and unknown and not _drain_expired(source, now)
        if drain:
            try:
                keys.unseal(source)
            except keys.KeyUnavailable:
                drain = False
        if not drain:
            source.delete()
            return {"state": "disconnected", "unknown": unknown}
        # A retry cannot reset the original deadline or replace a reconciliation lease.
        if source.state == "disconnecting":
            return {"state": "disconnecting", "unknown": True}
    elif action == "reauthorize":
        _require(not _expired(source, now), 403)
        discovery, data = _discovery(source.owner, token, request)
        _require(discovery.state == "ready")
        replacement = _selection(data, request)
        _require(_binding(replacement["candidate"]) == _binding(profile["candidate"]))
        replacement["selectionIndex"] = profile["selectionIndex"]
        keys.seal(source, replacement)
        discovery.delete()
    elif action == "resume":
        _require(source.state == "paused" and not _expired(source, now))
    else:
        _require(action == "pause" and source.state in ("initializing", "active", "uncertain"))
        # Resume must rebuild a complete snapshot before restoring access.
        profile.pop("stage", None)
        profile.pop("partialStage", None)
        profile.pop("partialEpoch", None)
        profile.pop("overflow", None)
        profile.pop("token", None)
        keys.seal(source, profile)

    Job.objects.filter(source=source).delete()
    from etebase_server.outbound_caldav.grants_v2 import fence_operations

    # Never leave a recipient waiting on work the provider will not receive.
    fence_operations(operations.filter(phase="queued") if action == "disconnect" else operations, now)
    source.epoch += 1
    source.revision += 1
    source.state_changed_at = now
    source.state = {"pause": "paused", "disconnect": "disconnecting"}.get(action, "initializing")
    source.last_success = source.next_poll = None
    source.save()
    if source.state != "paused":
        Job.objects.create(source=source, due_at=now)
    if action == "disconnect":
        return {"state": "disconnecting", "unknown": True}
    return {"epoch": source.epoch, "state": source.state}


@transaction.atomic
def _dispatch(action, user, token, body, request, source_id, decision):
    # Match worker lock order. Concurrent owners can share the gate, but a
    # rollback cannot commit between the admission check and the owner write.
    if connection.vendor == "postgresql":
        table = connection.ops.quote_name(DeploymentGate._meta.db_table)
        with connection.cursor() as cursor:
            cursor.execute(f"SELECT id FROM {table} WHERE id = 1 FOR SHARE")
    owner = get_user_model().objects.select_for_update().filter(pk=user.pk, is_active=True).first()
    _require(owner, 401)
    session = AuthToken.objects.select_for_update().filter(pk=token.pk, user=owner, key=token.key).first()
    _require(session and (session.expiry is None or session.expiry > timezone.now()), 401)
    deployed = config.enabled()
    enabled = deployed and action != "disconnect" and config.entitled(owner)
    if action == "sources":
        # Billing outages and an expired heartbeat are not deployment rollbacks.
        rolled_back = not deployed and DeploymentGate.objects.filter(pk=1, enabled=False).exists()
        sources = Source.objects.select_for_update().filter(owner=owner).order_by("id")
        premium_required = deployed and not enabled and decision == "denied"
        statuses = []
        for row in sources:
            now = timezone.now()
            if row.state == "disconnecting" and (rolled_back or _drain_expired(row, now)):
                row.delete()
            else:
                statuses.append(_status(row, enabled, now, premium_required=premium_required))
        result = {"enabled": enabled, "sources": statuses}
        if premium_required:
            result["premiumRequired"] = True
        return result
    _require(enabled or action == "disconnect", 503)
    if action == "discover":
        row = Discovery(owner=owner, token=session, expires_at=timezone.now() + timedelta(minutes=5))
        _save(row, {"input": body, "candidates": []})
        Job.objects.create(discovery=row)
        return {"discoveryId": str(row.pk)}
    if action == "discovery":
        row, data = _discovery(owner, session, request)
        choices = [_candidate(item) for item in data["candidates"]] if row.state == "ready" else []
        result = {"state": row.state, "candidates": choices}
        if row.state == "failed" and data.get("reason"):
            result["reason"] = data["reason"]
        return result
    if action == "connect":
        return _connect(owner, session, request, body)

    source = Source.objects.select_for_update().filter(owner=owner, pk=source_id).first()
    _require(source, 404)
    _require(source.state != "disconnecting" or action in ("disconnect", "operation-status"))
    now = timezone.now()
    profile = None if action == "disconnect" else keys.unseal(source)
    if action == "operation-status":
        operation = Operation.objects.filter(source=source, op_id=request.opId).first()
        _require(operation, 404)
        return _receipt(operation, keys.unseal(operation))
    _require(source.epoch == request.epoch)
    if action == "changes":
        return _changes(source, profile, request, now)
    if action == "operations":
        return _operation(source, profile, request, body, now)
    return _transition(action, source, profile, request, session, now, deployed)


def dispatch(action: str, user, token, body: dict, source_id: UUID | None = None) -> dict:
    validator = schema.REQUESTS.get(action)
    _require(validator, 404)
    try:
        request = validator.validate_python(body) if action == "operations" else validator.model_validate(body)
    except ValidationError:
        raise HTTPException(status_code=400) from None
    decision = None
    if action != "disconnect" and settings.ETEBASE_SIGNUP_MODE == "hosted-pass":
        # The route authenticated the session. Recheck before any external
        # lookup, then validate the session and current lease under lock below.
        session = AuthToken.objects.filter(pk=token.pk, user=user, key=token.key).first()
        _require(session and (session.expiry is None or session.expiry > timezone.now()), 401)
        decision = access.refresh(user.pk)
    if action in ("discover", "discovery", "connect", "reauthorize", "sources", "disconnect"):
        # A failed lookup must not roll back removal of expired credentials.
        Discovery.objects.filter(owner=user, expires_at__lte=timezone.now()).delete()
    try:
        return _dispatch(action, user, token, body, request, source_id, decision)
    except keys.KeyUnavailable:
        raise HTTPException(status_code=503) from None
