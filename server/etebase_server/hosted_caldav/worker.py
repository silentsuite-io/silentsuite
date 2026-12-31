"""One leased hosted CalDAV step. Network calls always run outside transactions."""

import secrets
import time
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timedelta
from uuid import UUID, uuid4

from django.conf import settings
from django.contrib.auth import get_user_model
from django.db import transaction
from django.db.models import Q
from django.db.models.functions import Now
from django.utils import timezone

from etebase_server.outbound_caldav import config as sharing, dav_v2, dav_v2_store, grants_v2, service
from etebase_server.outbound_caldav.models import DavReceipt, Reservation

from . import access, config, control, keys, provider
from .models import DeploymentGate, Discovery, Job, Operation, Resource, Source
from .transport import NonPublicAddress

LEASE = timedelta(seconds=60)
DRAIN = timedelta(seconds=60)
RETENTION = timedelta(hours=48)
LIVE = ("active", "initializing", "uncertain")
FINAL_ERRORS = ("denied", "unsupported", "conflict")


class Fenced(Exception):
    """No further exchange or publication is allowed for this claim."""


class AccessExpired(Fenced):
    """Stop the step without losing a dispatched operation or starving other jobs."""


def _check(condition):
    if not condition:
        raise Fenced


@dataclass(frozen=True)
class Claim:
    job_id: UUID
    lease_id: UUID
    generation: int
    owner_id: int
    source_id: UUID | None
    discovery_id: UUID | None
    epoch: int | None
    revision: int | None
    # Reserve 20 seconds for the last exchange and five to persist its outcome.
    start_before: float


@transaction.atomic
def claim(generation=None, *, start_before=None):
    if not config.enabled():
        return None
    generation = access.lock_generation(generation)
    if generation is None:
        return None
    # Claim only the job. Acquire account and source locks in the API's order in a separate transaction.
    job = (
        Job.objects.select_for_update(skip_locked=True, of=("self",))
        .filter(Q(lease_until=None) | Q(lease_until__lte=Now()), due_at__lte=Now())
        .filter(Q(source__owner__is_active=True) | Q(discovery__owner__is_active=True))
        .select_related("source", "discovery")
        .defer("source__ciphertext", "discovery__ciphertext")
        .order_by("due_at", "id").first()
    )
    if not job:
        return None
    row = job.source or job.discovery
    # Reservation takes the user lock. Skip a contended claim instead of
    # waiting for the owner while holding a job the eraser needs to drain.
    if not get_user_model().objects.select_for_update(skip_locked=True).filter(pk=row.owner_id, is_active=True).exists():
        return None
    job.lease_id = uuid4()
    job.lease_until = Now() + LEASE
    job.save(update_fields=["lease_id", "lease_until"])
    return Claim(job.pk, job.lease_id, generation, row.owner_id, job.source_id, job.discovery_id,
                 job.source.epoch if job.source else None, job.source.revision if job.source else None,
                 start_before if start_before is not None else time.monotonic() + 25)


def _lease(ticket):
    return Job.objects.filter(
        pk=ticket.job_id, lease_id=ticket.lease_id, source_id=ticket.source_id,
        discovery_id=ticket.discovery_id, lease_until__gt=Now(),
    )


def _subject(ticket):
    if ticket.source_id:
        return Source.objects.filter(
            pk=ticket.source_id, owner_id=ticket.owner_id, epoch=ticket.epoch, revision=ticket.revision,
            state__in=(*LIVE, "disconnecting"),
        ).filter(Q(valid_until=None) | Q(valid_until__gt=Now())).exclude(
            state="disconnecting", state_changed_at__lte=Now() - DRAIN,
        )
    return Discovery.objects.filter(
        pk=ticket.discovery_id, owner_id=ticket.owner_id, token__user_id=ticket.owner_id,
        state="pending", expires_at__gt=Now(),
    ).filter(Q(token__expiry=None) | Q(token__expiry__gt=Now()))


def _gate(ticket):
    return DeploymentGate.objects.filter(pk=1, generation=ticket.generation, enabled=True)


def _owner(ticket):
    return get_user_model().objects.filter(pk=ticket.owner_id, is_active=True)


def _require_access(owner):
    _check(owner)
    if not config.entitled(owner):
        raise AccessExpired


def guard(ticket):
    """Called again after DNS/TLS, immediately before sending credentials or a mutation."""
    if time.monotonic() >= ticket.start_before:
        raise provider.ProviderError("transient")
    _check(config.enabled() and _gate(ticket).exists())
    owner = _owner(ticket).first()
    _check(_subject(ticket).exists() and _lease(ticket).exists())
    _require_access(owner)


def _lock_scope(owner_id, source_ids):
    owner, _ = service.lock_grants(owner_id, hosted_ids=source_ids)
    # The owner lock excludes new rows. Lock existing children in stable order
    # before the lease, including holds on overlapping native calendars.
    for rows in (
        Reservation.objects.filter(owner_id=owner_id),
        Resource.objects.filter(source_id__in=source_ids),
        Operation.objects.filter(source_id__in=source_ids, phase__in=("queued", "dispatched", "unknown")),
    ):
        list(rows.select_for_update().order_by("pk").values_list("pk", flat=True))
    return owner


@contextmanager
def locked(ticket):
    # A claim never retains its independent job lock while entering this order.
    with service.stage_transaction() if ticket.source_id else transaction.atomic():
        if ticket.source_id:
            owner = _lock_scope(ticket.owner_id, [ticket.source_id])
            _check(owner.is_active and _gate(ticket).exists())
        else:
            _check(_gate(ticket).select_for_update().exists())
            owner = _owner(ticket).select_for_update().first()
        _check(config.enabled())
        _require_access(owner)
        row = _subject(ticket).select_for_update(of=("self",)).first()
        _check(row and _lease(ticket).select_for_update().exists())
        yield row
        _require_access(owner)
        # A long publication cannot outlive its lease. Removing the parent cascades the job.
        if row.pk and Job.objects.filter(pk=ticket.job_id).exists():
            _check(_lease(ticket).exists())


@transaction.atomic
def _release(ticket, due):
    _check(access.lock_generation(ticket.generation) is not None)
    _check(_lease(ticket).update(lease_id=None, lease_until=None, due_at=due) == 1)


def _save(row, data):
    keys.seal(row, data)
    row.save()


def _discover(ticket):
    with locked(ticket) as row:
        data = keys.unseal(row)
    reason = "empty"
    try:
        candidates = provider.discover(data["input"], guard=lambda: guard(ticket))
        if (not 0 < len(candidates) <= 64
                or len({control._binding(c) for c in candidates}) != len(candidates)
                or len({c["candidateId"] for c in candidates}) != len(candidates)
                or any("read" not in c["rights"] for c in candidates)):
            candidates = []
    except provider.ProviderError as error:
        # Keep a closed set of reasons, never provider text or the failed login.
        reason = {"unauthorized": "login", "unsupported": "unsupported",
                  "not_found": "address"}.get(error.code, "unavailable")
        if isinstance(error, NonPublicAddress):
            reason = "private"
        candidates = []
    with locked(ticket) as row:
        row.state = "ready" if candidates else "failed"
        _save(row, {**data, "candidates": candidates} if candidates else {"candidates": [], "reason": reason})
        _lease(ticket).delete()


def _live(source):
    ring = keys.load_keyring()
    members = {}
    for row in Resource.objects.filter(source=source, removed_at=None).iterator(chunk_size=32):
        row.source = source
        data = keys.unseal(row, ring=ring)
        _check(data["href"] not in members)
        members[data["href"]] = row, data
    return members


def _pending_targets(source):
    # An unresolved write can outlive the live row for its exact target.
    for op in Operation.objects.filter(source=source, phase__in=("dispatched", "unknown")).iterator(chunk_size=32):
        op.source = source
        yield keys.unseal(op)["intent"]["href"], op


def _put(source, row, data, now):
    row.version = uuid4()
    row.revision = source.revision
    row.removed_at = now if data is None else None
    _save(row, data or {})


def _suspend(source, profile, now):
    source.state = "uncertain"
    source.state_changed_at = now
    profile.pop("token", None)


def _publish(source, profile, snapshot, now):
    candidate = snapshot["candidate"]
    if control._binding(candidate) != control._binding(profile["candidate"]) or "read" not in candidate["rights"]:
        raise provider.ProviderError("revoked")
    entries = snapshot["resources"]
    if (len(entries) > 2000 or len({item["href"] for item in entries}) != len(entries)
            or sum(len(item["ics"].encode()) for item in entries) > 32 << 20
            or any("read" not in item["rights"] for item in entries)):
        raise provider.ProviderError("uncertain")
    old = _live(source)
    partial = "overflow" in snapshot
    if partial and old.keys() - {item["href"] for item in entries} != set(snapshot.get("removed", ())):
        raise provider.ProviderError("uncertain")
    # A full poll may see an uncertain create before the dedicated read-back succeeds.
    # Bind that href once so subsequent edits and retries refer to the same target.
    pending_creates = {}
    spellings = {}
    for href in old:
        provider.check_spelling(spellings, href)
    for href, operation in _pending_targets(source):
        provider.check_spelling(spellings, href)
        if operation.phase == "unknown" and operation.resource_id is None:
            pending_creates[href] = operation
    for data in entries:
        provider.check_spelling(spellings, data["href"])
    changed_rights = candidate["rights"] != profile["candidate"]["rights"]
    source.revision += 1
    for data in entries:
        previous = old.pop(data["href"], None)
        row = previous[0] if previous else Resource(source=source)
        if previous is None or changed_rights or previous[1] != data:
            _put(source, row, data, now)
        # Bind the row even on a partial poll. After reauthorization the
        # read-back may run before another poll and must reuse this row.
        if operation := pending_creates.get(data["href"]):
            operation.resource_id = row.pk
            operation.save(update_fields=["resource_id"])
    for row, _ in old.values():
        _put(source, row, None, now)
    if partial:
        _suspend(source, profile, now)
        profile.update(candidate=candidate, partialEpoch=source.epoch, overflow=snapshot["overflow"], pollFirst=True)
        return
    profile.pop("partialEpoch", None)
    profile.pop("overflow", None)
    profile.update(candidate=candidate, token=snapshot["token"], tokenEpoch=source.epoch)
    source.last_success = now
    if source.state != "active":
        source.state = "active"
        source.state_changed_at = now


def _next(source, profile, delay):
    source.next_poll = timezone.now() + timedelta(seconds=delay)
    _save(source, profile)
    return source.next_poll


def _retry(source, profile, error):
    failures = min(profile.get("failures", 0) + 1, 8)
    profile["failures"] = failures
    if source.state == "initializing":
        profile["syncFailure"] = {
            "epoch": source.epoch,
            "reason": "unsupported" if error.code == "unsupported" else "retry",
        }
    if error.code != "transient":
        profile.pop("stage", None)
        profile.pop("partialStage", None)
    if error.code == "uncertain":
        # Provider membership is in doubt. Never infer removals from a partial response.
        _suspend(source, profile, timezone.now())
        if isinstance(error, provider.ReadLimit):
            profile.update(overflow=error.overflow, pollFirst=True)
    delay = max(error.retry_after or 0, min(3600, 30 * 2 ** (failures - 1)))
    # An owner operation can wake the job early. It cannot bypass provider backoff.
    if error.retry_after:
        profile["retryAfter"] = timezone.now().timestamp() + delay
    return _next(source, profile, delay)


def _continuing(stage, ticket):
    return (stage.get("epoch") == ticket.epoch and stage.get("revision") == ticket.revision
            and bool(stage.get("startedAt")))


def _checkpoint(profile, ticket, started_at, stage):
    # Older workers must never resume a partial import as a complete poll.
    key = "partialStage" if "overflow" in stage else "stage"
    profile[key] = {"epoch": ticket.epoch, "revision": ticket.revision,
                    "startedAt": started_at.isoformat(), "data": stage}


def _poll(ticket, profile, previous, intent_hrefs):
    progress = profile.pop("stage", None)
    progress = profile.pop("partialStage", progress)
    stage = None
    # A paginated poll must predate a write if its first page predates the write.
    # Older checkpoints have no timestamp and cannot prove that ordering.
    started_at = timezone.now()
    if progress and _continuing(progress, ticket):
        stage = progress["data"]
        started_at = datetime.fromisoformat(progress["startedAt"])
    if not stage and profile.get("tokenEpoch") != ticket.epoch:
        profile.pop("token", None)
    # Amortize the sealed checkpoint across a bounded batch. Keep enough
    # time for a slow final request before the supervisor fences this job.
    until = time.monotonic() + 15
    for _ in range(32):
        # A failed read can mutate the provider cursor. Copy its containers,
        # sharing only immutable member records with the last completed step.
        cursor = {k: v.copy() if isinstance(v, (list, dict)) else v for k, v in stage.items()} if stage else None
        try:
            result = provider.snapshot(
                dict(profile, intentHrefs=intent_hrefs), previous, cursor, guard=lambda: guard(ticket),
            )
        except provider.ProviderError as error:
            if error.code != "transient" or not stage:
                raise
            with locked(ticket) as source:
                _checkpoint(profile, ticket, started_at, stage)
                return _retry(source, profile, error)
        if "overflow" in result and (not stage or "overflow" not in stage):
            # Fence sharing before the next provider exchange.
            break
        if result["done"] or not result.get("pending") or time.monotonic() >= until:
            break
        stage, previous = result, []
    with locked(ticket) as source:
        profile.pop("syncFailure", None)
        if result["done"]:
            now = timezone.now()
            _publish(source, profile, result, now)
            if "overflow" in result:
                return _next(source, profile, 270 + secrets.randbelow(61))
            profile.pop("failures", None)
            profile.pop("pollFirst", None)
            due = _next(source, profile, 270 + secrets.randbelow(61))
            dav_v2_store.reconcile_source(source, started_at)
            dav_v2.refresh_source(source, now, complete_poll=True)
            if Operation.objects.filter(source=source, phase="queued").exists():
                due = timezone.now()
        else:
            if "overflow" in result:
                _suspend(source, profile, timezone.now())
                profile.update(overflow=result["overflow"], pollFirst=True)
            _checkpoint(profile, ticket, started_at, result)
            due = _next(source, profile, 0)
    return due


def _settle(operation, phase, data, result=None):
    operation.phase = phase
    operation.settled_at = timezone.now()
    _save(operation, {**data, "result": result})
    dav_v2_store.settle(operation)


def _base(source, profile, operation, proposal):
    action = proposal["action"]
    if operation.epoch != source.epoch or action not in control._rights(source, profile, timezone.now()):
        raise provider.ProviderError("denied")
    if action == "create":
        if Resource.objects.filter(source=source, removed_at=None).count() >= 2000:
            raise provider.ProviderError("unsupported")
        return None
    row = Resource.objects.filter(source=source, pk=operation.resource_id, removed_at=None).first()
    if not row or str(row.version) != proposal["baseVersion"]:
        raise provider.ProviderError("conflict")
    row.source = source
    base = keys.unseal(row)
    if not base.get("etag") or "read" not in base["rights"] or action not in base["rights"]:
        raise provider.ProviderError("denied")
    return base


def _authorize(source, operation, data):
    # The sealed origin survives deletion of a DAV receipt. A revoked recipient
    # operation must never fall back to the owner's own authority.
    if "davGrant" not in data:
        return
    receipt = DavReceipt.objects.select_related("grant").filter(
        grant_id=data["davGrant"], operation=operation, status=service.PENDING,
        grant__owner_id=source.owner_id, grant__contract_version=2,
        grant__active=True, grant__access_level="read_write",
    ).first()
    if not receipt or not sharing.v2_enabled():
        raise provider.ProviderError("denied")
    grant = receipt.grant
    try:
        scope = service.resolve_scope(grant)
        target = ("hosted", str(source.pk))
        index = receipt.source_index
        if (index >= len(scope.keys) or scope.keys[index] != target
                or (grant.mode == "scheduler" and scope.destination != target)
                or not service.fresh(grant, service.grant_tokens(grant)[1], timezone.now())):
            raise provider.ProviderError("denied")
    except service.ShareError as error:
        if error.code == "access_unavailable":
            raise AccessExpired from None
        raise provider.ProviderError("denied") from None


def _dispatch(ticket, profile, operation, data, base):
    proposal = data["proposal"]
    intent = provider.prepare(profile, proposal, base, guard=lambda: guard(ticket))
    with locked(ticket) as source:
        op = Operation.objects.select_for_update().get(pk=operation.pk, source=source)
        _check(op.phase == "queued" and _base(source, profile, op, proposal) == base)
        _authorize(source, op, data)
        _check(intent["action"] == proposal["action"])
        current = _live(source)
        spellings = {}
        for href in current:
            provider.check_spelling(spellings, href)
        for href, _ in _pending_targets(source):
            provider.check_spelling(spellings, href)
        provider.check_spelling(spellings, intent["href"])
        if intent["ics"] is not None:
            size = sum(len(item["ics"].encode()) for _, item in current.values())
            replaced = len(base["ics"].encode()) if base else 0
            if size - replaced + len(intent["ics"].encode()) > 32 << 20:
                raise provider.ProviderError("unsupported")
        op.phase = "dispatched"
        op.dispatch_at = timezone.now()
        data["intent"] = intent
        _save(op, data)

    # This call is reachable only from the transaction that won queued -> dispatched.
    # A process killed here leaves a read-only reconciliation for the next worker.
    def before_send():
        if "davGrant" in data:
            with locked(ticket) as source:
                _authorize(source, op, data)
        guard(ticket)
        _check(Source.objects.filter(
            pk=ticket.source_id, state="active", last_success__gt=Now() - timedelta(minutes=10),
        ).exists() and Operation.objects.filter(pk=op.pk, phase="dispatched").exists())

    provider.dispatch(profile, intent, guard=before_send)


def _reconcile(ticket, profile, operation, data):
    intent = data["intent"]
    expired = operation.dispatch_at and timezone.now() >= operation.dispatch_at + LEASE + timedelta(seconds=30)
    result = provider.reconcile(profile, intent, guard=lambda: guard(ticket), expired=bool(expired))
    _check((result is None) == (intent["action"] == "delete"))
    if result is not None:
        _check(result["href"] == intent["href"] and "read" in result["rights"])
    with locked(ticket) as source:
        op = Operation.objects.select_for_update().get(pk=operation.pk, source=source)
        _check(op.phase in ("dispatched", "unknown"))
        now = timezone.now()
        if source.state == "disconnecting":
            op.delete()
            if not Operation.objects.filter(source=source, phase__in=("dispatched", "unknown")).exists():
                source.delete()
            return now
        # A pause or same-binding reauthorization fences sends, not read-back.
        # The current lease and provider identity were rechecked under lock.
        _check(op.epoch == source.epoch or op.phase == "unknown")
        if op.resource_id:
            row = Resource.objects.get(pk=op.resource_id, source=source)
            row.source = source
        else:
            row = Resource(source=source)
            op.resource_id = row.pk
        # A partial poll can fill every slot while a write is unresolved.
        # Let the next listing free space before adding a new or restored row.
        if (result is not None and (not operation.resource_id or row.removed_at)
                and Resource.objects.filter(source=source, removed_at=None).count() >= provider._MAX_MEMBERS):
            raise provider.ReadLimit()
        source.revision += 1
        if not operation.resource_id or row.removed_at or keys.unseal(row) != result:
            _put(source, row, result, now)
        receipt = {"resourceId": str(row.pk)}
        if result is None:
            receipt["removed"] = True
        else:
            receipt["version"] = str(row.version)
        profile.pop("stage", None)
        due = _next(source, profile, 0)
        op.source = source
        _settle(op, "applied", data, receipt)
        dav_v2.refresh_source(source, now)
        return due


def _step(ticket):
    with locked(ticket) as source:
        profile = keys.unseal(source)
        draining = source.state == "disconnecting"
        now = timezone.now()
        wait = profile.pop("retryAfter", 0) - now.timestamp()
        if wait > 0:
            return now + timedelta(seconds=wait)
        operations = Operation.objects.filter(source=source).order_by("created_at", "id")
        if draining:
            op = operations.filter(phase__in=("dispatched", "unknown")).first()
            if op is None or "input" not in profile:
                source.delete()
                return None
        else:
            op = operations.filter(epoch=source.epoch, phase="dispatched").first()
            if not op and not profile.get("pollFirst"):
                op = operations.filter(phase="unknown").order_by("settled_at", "id").first()
            if not op and source.state == "active" and not control._stale(source, timezone.now()):
                op = operations.filter(epoch=source.epoch, phase="queued").first()
        if op:
            op.source = source
            data = keys.unseal(op)
            if op.phase == "queued":
                try:
                    _authorize(source, op, data)
                    base = _base(source, profile, op, data["proposal"])
                except provider.ProviderError as error:
                    _settle(op, error.code, data)
                    return timezone.now()
        else:
            # Once the provider has built its pending list it no longer reads previous members.
            stage = profile.get("partialStage") or profile.get("stage", {})
            continuing = _continuing(stage, ticket) and "pending" in stage["data"]
            previous = [] if continuing else [entry for _, entry in _live(source).values()]
            intent_hrefs = [] if continuing else [href for href, _ in _pending_targets(source)]
    if not op:
        return _poll(ticket, profile, previous, intent_hrefs)
    if op.phase == "queued":
        try:
            _dispatch(ticket, profile, op, data, base)
        except provider.ProviderError as error:
            if error.code not in FINAL_ERRORS:
                raise
            with locked(ticket) as source:
                current = Operation.objects.select_for_update().get(pk=op.pk, source=source)
                _check(current.phase in ("queued", "dispatched"))
                current.source = source
                _settle(current, error.code, data)
                return timezone.now()
    try:
        return _reconcile(ticket, profile, op, data)
    except provider.ProviderError as error:
        # A denial while reading back says nothing about whether the earlier write landed.
        # Divergence after a DAV write is not a definite precondition failure.
        if error.code in ("denied", "unsupported") or ("davGrant" in data and error.code == "conflict"):
            error = provider.ProviderError("unknown", error.retry_after)
        return _failure(ticket, error, recovering=op.pk)


def _failure(ticket, error, *, recovering=None):
    with locked(ticket) as source:
        now = timezone.now()
        if error.code == "revoked":
            source.delete()
            return None
        if source.state == "disconnecting":
            if error.code == "unauthorized":
                source.delete()
                return None
            return now + timedelta(seconds=max(5, error.retry_after or 0))
        profile = keys.unseal(source)
        operations = Operation.objects.filter(source=source, epoch=source.epoch)
        if error.code == "unauthorized":
            grants_v2.fence_operations(operations, now)
            source.state = "unauthorized"
            source.epoch += 1
            source.revision += 1
            source.state_changed_at = now
            source.last_success = source.next_poll = None
            _save(source, {k: profile[k] for k in ("candidate", "selectionIndex", "consent")})
            _lease(ticket).delete()
            return None
        if recovering:
            op = Operation.objects.filter(source=source, pk=recovering, phase__in=("dispatched", "unknown")).first()
        else:
            op = operations.filter(phase="dispatched").first()
        if op:
            op.source = source
            _settle(op, error.code if error.code in FINAL_ERRORS else "unknown", keys.unseal(op))
            if recovering:
                # Alternate uncertain read-backs with complete polls. A single unresolved
                # write must not indefinitely starve all other changes on the calendar.
                profile["pollFirst"] = True
        return _retry(source, profile, error)


def process(ticket):
    """Leave a failed lease to expire. Never log provider data or exception details."""
    try:
        if settings.ETEBASE_SIGNUP_MODE == "hosted-pass":
            _check(_gate(ticket).exists() and _lease(ticket).exists())
            decision = access.refresh(ticket.owner_id, generation=ticket.generation)
            if decision != "allowed":
                delay = timedelta(hours=1) if decision == "denied" else timedelta(minutes=1)
                _release(ticket, Now() + delay)
                return
        try:
            if ticket.discovery_id:
                _discover(ticket)
                return
            try:
                due = _step(ticket)
            except provider.ProviderError as error:
                due = _failure(ticket, error)
        except AccessExpired:
            due = Now() + timedelta(minutes=1)
        if due is not None:
            _release(ticket, due)
    except Fenced:
        return


def _maintenance_sources(query):
    owners = query.order_by("owner_id").values_list("owner_id", flat=True).distinct()
    for owner_id in list(owners):
        service.lock_owner(owner_id)
        ids = list(query.filter(owner_id=owner_id).values_list("pk", flat=True))
        _lock_scope(owner_id, ids)
        yield from query.filter(owner_id=owner_id, pk__in=ids).defer("ciphertext").order_by("pk")


@service.stage_transaction()
def cleanup(generation=None):
    """Maintenance can run before the first heartbeat. Keep unresolved writes intact."""
    if access.lock_generation(generation) is None:
        return
    now = timezone.now()
    cutoff = now - RETENTION
    Discovery.objects.filter(Q(expires_at__lte=now) | Q(token__expiry__lte=now)).delete()
    expired_sources = Source.objects.filter(
        Q(valid_until__lte=now) | Q(state="disconnecting", state_changed_at__lte=now - DRAIN)
    )
    for source in _maintenance_sources(expired_sources):
        source.delete()
    unresolved = Operation.objects.filter(phase__in=("unknown", "dispatched"), resource_id__isnull=False)
    expired = Resource.objects.filter(removed_at__lte=cutoff).exclude(pk__in=unresolved.values("resource_id"))
    for source in Source.objects.select_for_update(skip_locked=True).filter(
        pk__in=expired.values("source_id")
    ).order_by("pk")[:32]:
        rows = expired.filter(source=source)
        floor = rows.order_by("-revision").values_list("revision", flat=True).first()
        if floor:
            source.reset_floor = max(source.reset_floor, floor)
            source.save(update_fields=["reset_floor"])
            rows.delete()
    receipts = (
        Operation.objects.select_for_update(skip_locked=True, of=("self",))
        .filter(phase__in=(*FINAL_ERRORS, "applied"), settled_at__lte=cutoff)
        .select_related("source").defer("source__ciphertext").order_by("settled_at", "pk")
    )
    for op in receipts[:64]:
        data = keys.unseal(op)
        # Null settled_at marks a compact receipt. The replay digest remains until disconnect.
        op.settled_at = None
        _save(op, {"digest": data["digest"], "result": data["result"]})


@service.stage_transaction()
def rollback():
    """Fence all admissions before stopping workers. No provider requests or remote deletes."""
    gate = DeploymentGate.objects.select_for_update().get(pk=1)
    if not gate.enabled and gate.heartbeat is None and not (
        Operation.objects.filter(phase__in=("queued", "dispatched")).exists()
        or Discovery.objects.exists() or Source.objects.filter(state__in=("active", "disconnecting")).exists()
    ):
        return
    gate.enabled = False
    gate.generation += 1
    gate.heartbeat = None
    gate.save()
    now = timezone.now()
    Discovery.objects.all().delete()
    for source in _maintenance_sources(Source.objects.all()):
        grants_v2.fence_operations(Operation.objects.filter(source=source), now)
        if source.state == "disconnecting":
            source.delete()
            continue
        source.epoch += 1
        source.revision += 1
        source.state_changed_at = now
        source.last_success = source.next_poll = None
        if source.state in LIVE:
            source.state = "initializing"
            Job.objects.update_or_create(source=source, defaults={"due_at": now, "lease_id": None, "lease_until": None})
        source.save(update_fields=["epoch", "revision", "state_changed_at", "last_success", "next_poll", "state"])
