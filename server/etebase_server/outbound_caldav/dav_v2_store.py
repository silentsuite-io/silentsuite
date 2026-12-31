"""DAV v2 admission, durable local changes and hosted operation receipts.

The caller of a worker hook holds the same owner, sorted source and grant
locks as admission. No network request is made from these transactions.
"""

from datetime import timedelta
from uuid import uuid4

from django.db import DatabaseError, transaction
from django.db.models import Count, Sum
from django.utils import timezone
from fastapi import HTTPException

from etebase_server.hosted_caldav import control as hosted, keys, provider
from etebase_server.hosted_caldav.models import Operation, Resource
from etebase_server.hosted_caldav.schema import REQUESTS

from . import config, dav_store, dav_v2_ical as calendar, service
from .dav_ical import booking_interval
from .kinds import KINDS, collection_name
from .models import DavMapping, DavReceipt, Journal, Reservation
from .schema import utc_instant, utc_string, valid_color_slots
from .service import ShareError, digest


class Unavailable(Exception):
    pass


def _save(row, data):
    from .grants_v2 import seal

    seal(row, data)
    row.save()


def _read(row):
    from .grants_v2 import unseal

    return unseal(row)


def _require(check, status):
    if not check:
        raise ShareError(status, "refused")


def authenticate(username, password):
    try:
        return dav_store.authenticate(username, password, version=2)
    except (DatabaseError, keys.KeyUnavailable):
        raise Unavailable from None


def _locked(grant_id):
    _, grant = service.lock_source_and_grant(service.uid(grant_id), version=2)
    return grant, service.resolve_scope(grant)


def _mappings(grant, index):
    return DavMapping.objects.filter(grant=grant, source_index=index)


def _hosted(grant, index, source):
    aliases = {row.provider_id: row for row in _mappings(grant, index)}
    seen = set()
    for resource in Resource.objects.filter(source=source, removed_at=None).order_by("id"):
        resource.source = source
        item = keys.unseal(resource)
        _require("read" in item["rights"] and len(seen) < config.MAX_OBJECTS, 503)
        alias = aliases.get(resource.pk)
        row = calendar.project(grant.pk, resource, item["ics"], _read(alias) if alias else None)
        _require(row["href"] not in seen, 503)
        seen.add(row["href"])
        yield row, resource, alias


def hosted_rows(grant, index, source):
    return [row for row, _, _ in _hosted(grant, index, source)]


def _stored(grant, index):
    deleted = {
        row.href_digest for row in Journal.objects.filter(grant=grant, source_index=index)
        if _read(row)["kind"] == "delete"
    }
    rows = []
    for row in _mappings(grant, index).order_by("pk"):
        if row.href_digest not in deleted:
            value = _read(row)
            rows.append({key: value[key] for key in ("href", "uid", "etag", "ics")})
    return rows


@service.clean_database
def snapshot(grant_id):
    try:
        now = timezone.now()
        grant_id = service.uid(grant_id)
        service.purge_on_read(grant_id, now, version=2)
        with service.read_transaction():
            _, grant = service.read_source_and_grant(grant_id, version=2)
            scope = service.resolve_scope(grant)
            fresh = service.fresh(grant, service.grant_tokens(grant)[1], now)
            result = dict(ownerId=grant.owner_id, mode=grant.mode, accessLevel=grant.access_level, fresh=fresh, zone=grant.zone)
            if grant.mode == "scheduler":
                return dict(
                    result,
                    coverageStart=utc_string(grant.coverage_start) if grant.coverage_start else None,
                    coverageEnd=utc_string(grant.coverage_end) if grant.coverage_end else None,
                    fallbackId=str(grant.fallback_id),
                    busy=service.served_busy(grant, scope.keys, now) if fresh else [],
                    resources=_stored(grant, 0) if fresh and scope.destination else [],
                )
            groups = {}
            if fresh:
                for index, (origin, _) in enumerate(scope.keys):
                    groups[index] = (hosted_rows(grant, index, scope.sources[index])
                                     if origin == "hosted" else _stored(grant, index))
                result["fresh"] = service.fresh(grant, service.grant_tokens(grant)[1], timezone.now())
            native_slots = [origin == "native" for origin, _ in scope.keys]
            colors = grant.calendar_colors if valid_color_slots(grant.mode, native_slots, grant.calendar_colors) else []
            return dict(result, kinds=["events"] * len(scope.keys), calendarNames=grant.calendar_names,
                        calendarColors=colors, resourcesBySource=groups, resources=[])
    except ShareError as error:
        if error.code == "access_unavailable":
            raise dav_store.AccessUnavailable from None
        if error.status == 404:
            return None
        raise Unavailable from None
    except (DatabaseError, keys.KeyUnavailable, ValueError, OverflowError):
        raise Unavailable from None


def _outcome(receipt, expire=False):
    if receipt.status == 503:
        return {"status": 503}
    if receipt.status == 102:
        if expire or not receipt.operation_id or receipt.operation.phase not in hosted.PENDING:
            return {"status": 503}
        return {"status": 102, "intentId": str(receipt.pk)}
    return _read(receipt)["response"]


@service.clean_database
def result(grant_id, receipt_id, expire=False):
    try:
        with transaction.atomic():
            grant, _ = _locked(grant_id)
            receipt = DavReceipt.objects.filter(grant=grant, pk=service.uid(receipt_id)).exclude(status=200).first()
            return _outcome(receipt, expire) if receipt else {"status": 404}
    except ShareError as error:
        if dav_store.retryable_access(error):
            raise dav_store.AccessUnavailable from None
        return {"status": error.status}
    except (DatabaseError, keys.KeyUnavailable):
        return {"status": 503}


def _finish(receipt, status, etag=None):
    response = {"status": status}
    if etag:
        response["etag"] = etag
    receipt.status = status
    _save(receipt, {"response": response})
    return response


def _interval(grant, scope, mapping, text, now):
    interval = booking_interval(text, grant.zone)
    _require(interval, 422)
    # booking_allowed verifies additions outside this booking's existing span.
    spans = [(utc_instant(b["start"]), utc_instant(b["end"]))
             for b in service.served_busy(grant, scope.keys, now)]
    _require(interval[1] > now and service.booking_allowed(grant, interval, mapping, spans), 409)
    return interval


def _reserve(grant, scope, mapping, interval, uncertain):
    hold = Reservation.objects.create(
        owner_id=grant.owner_id, grant=grant, mapping=mapping, scope=list(scope.keys),
        start=interval[0], end=interval[1], uncertain=uncertain,
    )
    return str(hold.pk)


def _local(receipt, scope, mapping, old, body, kind, interval):
    from .control import stale_covering

    grant, index = receipt.grant, receipt.source_index
    source = scope.sources[index]
    native_uid, base = old.get("nativeUid"), old.get("nativeEtag")
    if native_uid:
        _require(not service.item_pending(grant.owner_id, source.uid, native_uid), 409)
        revision = service.native_revision(source, native_uid)
        _require(revision and not revision.deleted and revision.uid == base, 409)
    usage = Journal.objects.filter(grant=grant).aggregate(count=Count("pk"), size=Sum("size"))
    size = len((body["ics"] or "").encode())
    _require(
        usage["count"] < config.MAX_PENDING_PER_GRANT
        and service.pending_usage(grant.owner_id)[0] < config.MAX_PENDING_PER_OWNER
        and (usage["size"] or 0) + size <= config.MAX_PENDING_BYTES_PER_GRANT, 507,
    )
    if mapping is None:
        mapping = DavMapping(grant=grant, source_index=index, href_digest=digest(body["href"]))
    proposal = dict(
        mappingId=str(mapping.pk), kind=kind, href=body["href"], ics=body["ics"],
        nativeUid=native_uid, nativeEtag=base,
    )
    journal = Journal(
        grant=grant, source_index=index, href_digest=mapping.href_digest,
        item_digest=digest(source.uid, native_uid or body["uid"]), request_hash=receipt.request_hash, size=size,
    )
    if kind != "delete":
        total = DavMapping.objects.filter(grant=grant).exclude(pk=mapping.pk).aggregate(size=Sum("size"))
        _require((total["size"] or 0) + size <= config.MAX_BODY, 507)
        mapping.size = size
        if interval:
            mapping.booking_start, mapping.booking_end = interval
        body.update(nativeUid=native_uid, nativeEtag=base, etag=digest(str(mapping.pk), body["ics"]))
        _save(mapping, body)
        if interval:
            _reserve(grant, scope, mapping, interval, False)
    _save(journal, proposal)
    if grant.mode == "full":
        stale_covering(grant)
    return _finish(receipt, 201 if kind == "create" else 204, body.get("etag"))


def _proposal(resource, old, body, kind, interval):
    fields = calendar.booking_fields(body["ics"], body["href"], interval) if interval else None
    if kind == "create":
        return {"action": "create", "fields": fields or calendar.plain_fields(body["ics"].encode())}
    original = keys.unseal(resource)["ics"].encode()
    calendar.require(provider._ordinary(original))
    if "booking" in old:
        calendar.plain_fields(original, booking=True)
    target = {"resourceId": str(resource.pk), "baseVersion": str(resource.version)}
    if kind == "delete":
        return dict(target, action="delete", scope="series")
    if fields:
        # Keep the original object's private UID and stamp. Only the two
        # instants can change, even if the recipient changed the entire invite.
        before = calendar.plain_fields(original, booking=True)
        key = next(iter(calendar.ical._events(calendar.ical._parse(original))))
        changes = [{"field": k, "before": before[k], "after": fields[k]}
                   for k in ("DTSTART", "DTEND") if before[k] != fields[k]]
        calendar.require(changes)
        return dict(target, action="update", componentKey={"uid": key.uid, "recurrenceId": None}, changes=changes)
    return dict(target, **calendar.update(original, old["ics"].encode(), body["ics"].encode()))


def _enqueue(receipt, scope, resource, mapping, old, body, kind, interval, now):
    grant, index = receipt.grant, receipt.source_index
    source = scope.sources[index]
    if grant.mode == "scheduler" and mapping:
        resource = Resource.objects.filter(
            source=source, pk=mapping.provider_id, version=mapping.provider_version, removed_at=None,
        ).first()
        _require(resource, 412)
        resource.source = source
        old["booking"] = True
        _require(not Reservation.objects.filter(mapping=mapping, uncertain=True).exists(), 503)
    proposal = _proposal(resource, old, body, kind, interval)
    proposal.update(epoch=source.epoch, opId=str(uuid4()))
    request = REQUESTS["operations"].validate_python(proposal)
    pending = {"kind": kind, "body": body, "mapping": str(mapping.pk) if mapping else None, "holds": []}
    if grant.mode == "scheduler":
        if mapping:
            previous = Reservation.objects.filter(mapping=mapping)
            _require(previous.exists(), 503)
            previous.update(uncertain=True)
        if interval:
            pending["holds"].append(_reserve(grant, scope, mapping, interval, True))
            pending["interval"] = list(map(utc_string, interval))
    hosted._operation(source, keys.unseal(source), request, proposal, now)
    op = Operation.objects.get(source=source, op_id=request.opId)
    op.source = source
    hosted._save(op, dict(keys.unseal(op), davGrant=str(grant.pk)))
    receipt.operation = op
    _save(receipt, pending)
    return _outcome(receipt)


def _stage(grant_id, collection, href, method, uid, text, match, none, deadline):
    grant, scope = _locked(grant_id)
    _require(grant.access_level == "read_write", 403)
    booking = grant.mode == "scheduler"
    count = len(scope.keys)
    names = ["bookings"] if booking else [collection_name("events", i, count) for i in range(count)]
    _require(collection in names and KINDS["events"].valid_name(href), 404)
    index = names.index(collection)
    origin, source_uid = scope.keys[index]
    source = scope.sources[index]
    if booking:
        _require(scope.destination == scope.keys[0] and not href.lower().startswith("busy-"), 403)
    if method == "PUT":
        _require(text and len(text.encode()) <= config.MAX_OBJECT, 413)
        _require(uid and len(uid) <= 1024 and uid == KINDS["events"].uid(href, text, booking=booking), 422)
        if origin == "hosted" and not booking:
            calendar.require(calendar.safe_uid(uid))
    else:
        _require(method == "DELETE" and uid is None and text is None, 405)
    _require(none in (None, "*") and not (match is not None and none), 400)
    now = timezone.now()
    _require(not deadline or deadline > now, 503)
    fingerprint = digest(
        str(grant.pk), origin, source_uid, getattr(source, "epoch", None), method, collection, href, match, none, text,
    )
    receipts = DavReceipt.objects.filter(grant=grant).exclude(status=200)
    receipts.exclude(status=102).filter(created_at__lt=now - config.REPLAY_WINDOW).delete()
    replay = receipts.filter(request_hash=fingerprint).first()
    if replay:
        return _outcome(replay)
    _require(service.fresh(grant, service.grant_tokens(grant)[1], now), 503)
    service.purge_bookings(grant, now)
    _require(receipts.count() < config.MAX_RECEIPTS_PER_GRANT, 507)
    for pending in receipts.filter(source_index=index, status=102):
        proposed = _read(pending)["body"]
        _require(proposed["href"] != href and (not uid or proposed["uid"] != uid), 503)
    _require(not Journal.objects.filter(grant=grant, source_index=index, href_digest=digest(href)).exists(), 409)
    mapping = _mappings(grant, index).filter(href_digest=digest(href)).first()
    old, resource = {}, None
    if origin == "hosted" and not booking:
        for visible, item, alias in _hosted(grant, index, source):
            if visible["href"] == href:
                old, resource, mapping = visible, item, alias
            else:
                _require(not uid or visible["uid"] != uid, 409)
        _require(old or not mapping, 412)
    else:
        if mapping:
            old = _read(mapping)
        elif uid:
            _require(all(row["uid"] != uid for row in _stored(grant, index)), 409)
    if old:
        _require(none is None, 412)
        _require(match is not None, 428)
        _require(match == old["etag"], 412)
        _require(not uid or uid == old["uid"], 409)
        kind = "replace" if method == "PUT" else "delete"
    else:
        _require(match is None, 412)
        _require(method == "PUT", 404)
        _require(booking or none == "*", 428)
        _require(DavMapping.objects.filter(grant=grant).count() < config.MAX_OBJECTS, 507)
        kind = "create"
    interval = _interval(grant, scope, mapping, text, now) if booking and text else None
    body = dict(href=href, uid=uid, ics=text)
    receipt = DavReceipt(grant=grant, source_index=index, request_hash=fingerprint)
    if origin == "native":
        return _local(receipt, scope, mapping, old, body, kind, interval)
    return _enqueue(receipt, scope, resource, mapping, old, body, kind, interval, now)


@service.clean_database
def stage(grant_id, collection, href, method, uid, text, match, none, *, deadline=None):
    try:
        with service.stage_transaction():
            return _stage(grant_id, collection, href, method, uid, text, match, none, deadline)
    except ShareError as error:
        if dav_store.retryable_access(error):
            raise dav_store.AccessUnavailable from None
        return {"status": error.status}
    except HTTPException as error:
        return {"status": 507 if error.status_code == 413 else error.status_code}
    except (ValueError, OverflowError):
        return {"status": 403}
    except (DatabaseError, keys.KeyUnavailable):
        return {"status": 503}


def settle(operation):
    """Commit a read-back and its recipient outcome in the same worker transaction."""
    receipt = DavReceipt.objects.select_related("grant").filter(operation=operation, status=102).first()
    if not receipt or operation.phase in ("queued", "dispatched", "unknown"):
        return
    grant = receipt.grant
    pending = _read(receipt)
    mappings = _mappings(grant, receipt.source_index)
    mapping = mappings.filter(pk=pending["mapping"]).first() if pending["mapping"] else None
    holds = Reservation.objects.filter(grant=grant)
    added = holds.filter(pk__in=pending["holds"])
    if operation.phase != "applied":
        added.delete()
        if mapping:
            holds.filter(mapping=mapping).update(uncertain=False)
        return _finish(receipt, {"conflict": 412, "denied": 403, "unsupported": 403}.get(operation.phase, 503))

    source = operation.source
    data = keys.unseal(operation)
    result = data["result"]
    booking = grant.mode == "scheduler"
    body = pending["body"]
    kind = pending["kind"]
    if booking and mapping:
        holds = holds.filter(mapping=mapping)
    else:
        holds = added
    fence = dict(revision=source.revision, fence=timezone.now())
    if kind == "delete":
        _require(result.get("removed") and result["resourceId"] == str(operation.resource_id), 503)
        if mapping:
            if booking:
                # A delete tombstone can be followed by a NEW resource ID for
                # the same path. Verify absence by grant-scoped path digest.
                holds.update(**fence, provider_id=_path_id(grant.pk, data["intent"]["href"]))
            mapping.delete()
        return _finish(receipt, 204)

    resource = Resource.objects.get(
        pk=result["resourceId"], version=result["version"], source=source, removed_at=None,
    )
    resource.source = source
    item = keys.unseal(resource)
    _require(item["ics"] == data["intent"]["ics"], 503)
    if booking:
        calendar.plain_fields(item["ics"].encode(), booking=True)
        if not mapping:
            mapping = DavMapping(grant=grant, source_index=receipt.source_index, href_digest=digest(body["href"]))
        mapping.provider_id, mapping.provider_version = resource.pk, resource.version
        mapping.booking_start, mapping.booking_end = map(utc_instant, pending["interval"])
        mapping.size = len(body["ics"].encode())
        etag = digest(str(mapping.pk), str(resource.version), body["ics"])
        _save(mapping, dict(body, etag=etag, nativeUid=None, nativeEtag=None))
        holds.update(mapping=mapping, **fence)
    else:
        # A DAV create must remain addressable by the recipient's chosen
        # local name. An alias holds no copy of provider event details.
        if kind == "create":
            mapping = DavMapping(grant=grant, source_index=receipt.source_index, href_digest=digest(body["href"]))
            mapping.provider_id = resource.pk
            _save(mapping, {"href": body["href"], "uid": body["uid"]})
        etag = calendar.project(grant.pk, resource, item["ics"], _read(mapping) if mapping else None)["etag"]
    return _finish(receipt, 201 if kind == "create" else 204, etag)


def _path_id(grant_id, href):
    from uuid import UUID

    return UUID(hex=digest(str(grant_id), href)[:32])


def reconcile_source(source, started_at):
    """Only complete polls begun after read-back can retire an uncertain slot."""
    now = timezone.now()
    current = {
        row.pk: row for row in Resource.objects.filter(source=source, removed_at=None)
    }
    mappings = DavMapping.objects.filter(
        grant__owner_id=source.owner_id, grant__contract_version=2, provider_id__isnull=False,
    ).select_related("grant")
    for mapping in mappings:
        grant = mapping.grant
        if not grant.grantsource_set.filter(ordinal=mapping.source_index, hosted_source=source).exists():
            continue
        row = current.get(mapping.provider_id)
        if grant.mode == "full":
            if not row:
                mapping.delete()
            continue
        held = Reservation.objects.filter(mapping=mapping)
        pending = held.filter(uncertain=True)
        if pending.exists():
            if pending.exclude(revision__lte=source.revision, fence__lt=started_at).exists():
                continue
            if row and row.version == mapping.provider_version:
                held.exclude(start=mapping.booking_start, end=mapping.booking_end).delete()
                held.update(uncertain=False, revision=None, fence=None)
                continue
            # A divergent first poll cannot prove either outcome. Unlink the
            # recipient but preserve both opaque intervals through their end.
            pending.update(revision=None, fence=None)
        if not row or row.version != mapping.provider_version or mapping.booking_end + timedelta(days=1) <= now:
            # Hosted busy time comes from the just-published provider rows.
            # Retiring a recipient alias changes no native projection.
            held.filter(uncertain=False).delete()
            mapping.delete()

    cancellations = Reservation.objects.filter(
        grant__hosted_source=source, grant__owner_id=source.owner_id, grant__contract_version=2,
        mapping__isnull=True, provider_id__isnull=False, uncertain=True,
        revision__lte=source.revision, fence__lt=started_at,
    )
    if cancellations.exists():
        paths = []
        for row in current.values():
            row.source = source
            paths.append(keys.unseal(row)["href"])
        for hold in cancellations:
            if all(_path_id(hold.grant_id, path) != hold.provider_id for path in paths):
                hold.delete()
            else:
                hold.revision = hold.fence = None
                hold.save(update_fields=["revision", "fence"])
