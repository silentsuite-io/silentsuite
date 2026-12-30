"""Owner projections and encrypted native commits under the caller's scope locks."""
from types import SimpleNamespace
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from asgiref.sync import async_to_sync
from django.db import transaction
from pydantic import ValidationError

from etebase_server.hosted_caldav import keys
from etebase_server.hosted_caldav.models import Resource

from . import config, control, dav_ical, grants_v2, schema, service
from .grants_v2 import seal, unseal
from .models import DavMapping, Grant, Journal, Reservation
from .service import ShareError, digest, invalid, stale


def _native(scope):
    return [i for i, key in enumerate(scope.keys) if key[0] == "native"]


def bindings(grant, scope):
    if grant.mode != "full":
        return []
    result = []
    for row in DavMapping.objects.filter(grant=grant, source_index__in=_native(scope)):
        data = unseal(row)
        if data.get("nativeUid"):
            result.append(dict(sourceUid=scope.keys[row.source_index][1], href=data["href"],
                               nativeUid=data["nativeUid"], nativeEtag=data["nativeEtag"]))
    return result


def work(grant, scope):
    result = []
    for row in Journal.objects.filter(grant=grant).order_by("created_at", "pk"):
        data = unseal(row)
        data.pop("mappingId")
        result.append(dict(data, id=str(row.pk), sourceUid=scope.keys[row.source_index][1], conflict=row.conflict))
    return result


def _replace(grant, index, source, entries):
    live = control.native.CollectionItemRevision.objects.filter(
        item__collection=source, current=True, deleted=False
    ).exclude(item_id=source.main_item_id)
    current = dict(live.values_list("item__uid", "uid")[:config.MAX_OBJECTS + 1])
    if current != {key: value[0].nativeEtag for key, value in entries.items()}:
        raise stale()
    rows = DavMapping.objects.filter(grant=grant, source_index=index)
    existing = {unseal(row)["nativeUid"]: row for row in rows}
    previous = {row.href_digest for row in existing.values()}
    for key, (incoming, uid, body, _) in entries.items():
        href_hash = digest(incoming.href)
        row = existing.pop(key, None)
        if row is None:
            if href_hash in previous:
                raise stale()
            row = DavMapping(grant=grant, source_index=index, href_digest=href_hash)
        elif row.href_digest != href_hash:
            raise stale()
        row.size = len(body.encode())
        seal(row, dict(href=incoming.href, uid=uid, etag=digest(str(row.pk), body), ics=body,
                       nativeUid=key, nativeEtag=incoming.nativeEtag))
        row.save()
    rows.filter(pk__in=[row.pk for row in existing.values()]).delete()


def publish(grant, scope, payload, now):
    indices = _native(scope)
    guard = dict(generation=grant.generation, sourceToken=grants_v2.tokens_for(scope)[1])
    if not isinstance(payload, dict) or payload.keys() & guard.keys():
        raise invalid()
    try:
        if grant.mode == "scheduler":
            request = schema.BusyPublication.model_validate({**guard, **payload})
            if not indices and request.busy:
                raise invalid()
            grant.coverage_start, grant.coverage_end, grant.busy = control.prepare_busy(request)
            return
        request = schema.FullProjection.model_validate({**guard, **payload})
    except ValidationError:
        raise invalid() from None
    for incoming in request.full:
        if incoming.sourceUid is None or incoming.ics is None:
            raise invalid()
        incoming.content, incoming.ics = incoming.ics, None
    entries, _ = control.prepare_full(request, [(scope.keys[i][1], "events") for i in indices])
    for index, events in zip(indices, entries, strict=True):
        _replace(grant, index, scope.sources[index], events)


def confirm(grant, scope, work_id, payload, now):
    entry = Journal.objects.get(grant=grant, pk=work_id)
    if payload == {"conflict": True} and payload["conflict"] is True:
        entry.conflict = True
        entry.save(update_fields=["conflict"])
        return {"conflict": True}
    if entry.conflict or not isinstance(payload, dict) or set(payload) != {"item"}:
        raise invalid()
    try:
        item = schema.NativeItem.model_validate(payload["item"]).decoded()
    except ValidationError:
        raise invalid() from None
    source = scope.sources[entry.source_index]
    data = unseal(entry)
    row = DavMapping.objects.filter(grant=grant, source_index=entry.source_index,
                                    pk=data["mappingId"], href_digest=entry.href_digest).first()
    if not row:
        raise stale()
    body = unseal(row)
    intent = SimpleNamespace(kind=data["kind"], native_uid=data["nativeUid"],
                             native_etag=data["nativeEtag"], resource_id=row.pk)
    current = SimpleNamespace(pk=row.pk, native_etag=body["nativeEtag"])
    if body["nativeUid"] != intent.native_uid:
        raise stale()
    control.check_commit_target(source, intent, None if intent.kind == "create" else current, item)
    control.item_create(item, source, validate_etag=True)
    changed = service.native_revision(source, item.uid)
    if changed is None or changed.uid != item.content.uid:
        raise stale()
    result = dict(nativeUid=item.uid, nativeEtag=changed.uid)
    if intent.kind == "delete":
        Reservation.objects.filter(mapping=row).delete()
        row.delete()
    else:
        seal(row, {**body, **result})
        row.save()
        Reservation.objects.filter(mapping=row).exclude(start=row.booking_start, end=row.booking_end).delete()
    entry.delete()
    outgoing = control.CollectionItemOut.model_validate(item.model_dump(exclude={"etag"}))
    notification = (source.uid, changed.stoken.uid, [outgoing])
    transaction.on_commit(lambda: async_to_sync(control.notify)(notification), robust=True)
    return result


def refresh_source(source, now, *, complete_poll=False):
    """Only carry an approved projection forward while native inputs are unchanged."""
    for grant in Grant.objects.filter(grantsource__hosted_source=source, active=True, contract_version=2):
        if not grant.published_at or not grant.published_token:
            continue
        # A scheduler's waiting bookings are already busy time and leave the encrypted calendars unchanged.
        # Only an owner app can save them, so waiting for it here would close the share while no app is open.
        if grant.mode != "scheduler" and Journal.objects.filter(grant=grant).exists():
            continue
        # A single operation's read-back cannot restore suspended membership.
        if grant.valid_until is None and not complete_poll:
            continue
        try:
            scope = service.resolve_scope(grant)
            grants_v2.stamp(grant, scope, now, provider_refresh=True)
        except ShareError:
            continue


def _free(event):
    return any(name in event.properties and event.one(name).value.upper() == value
               for name, value in (("STATUS", "CANCELLED"), ("TRANSP", "TRANSPARENT")))


def _windows(ics, zone, start, end, budget):
    parsed = dav_ical._parse(ics, native_source=True)
    master = None
    replaced = set()
    for event in parsed.events:
        if "RECURRENCE-ID" not in event.properties:
            if master is not None:
                raise ValueError
            master = event
            continue
        rid = event.one("RECURRENCE-ID")
        if "RANGE" in rid.params or event.properties.keys() & {"RDATE", "EXDATE", "EXRULE", "RRULE"}:
            raise ValueError
        replaced.add(dav_ical._resolved_utc(dav_ical._date_value(rid), rid, zone, parsed.zones))
        if not _free(event):
            yield dav_ical._interval(event, zone, parsed.zones)
    if master is None or "EXRULE" in master.properties:
        raise ValueError
    if not _free(master):
        excluded = replaced | dav_ical._date_list(master, "EXDATE", zone, parsed.zones, budget)
        for first, last in dav_ical._recurrences(master, zone, parsed.zones, start, end, budget):
            if first not in excluded:
                yield first, last


def merged_busy(grant, now):
    scope = service.resolve_scope(grant)
    ids = [s.pk for (origin, _), s in zip(scope.keys, scope.sources, strict=True) if origin == "hosted"]
    start, end = grant.coverage_start, grant.coverage_end
    if not start or not end:
        raise stale()
    extra = []
    budget = [10_000]
    try:
        zone = ZoneInfo(grant.zone)
        rows = Resource.objects.filter(source_id__in=ids, removed_at=None)
        for row in rows.iterator(chunk_size=32):
            dav_ical._recurrence_limit(budget)
            for first, last in _windows(keys.unseal(row)["ics"], zone, start, end, budget):
                if first < end and start < last and first < last:
                    extra.append((max(start, first), min(end, last)))
                    if len(extra) > config.MAX_BUSY_INTERVALS:
                        raise ValueError
        return service.merge_busy(grant, grant.busy, extra, now)
    except (ValueError, KeyError, OverflowError, ZoneInfoNotFoundError, keys.KeyUnavailable):
        # Unsupported provider data must never open an apparent gap.
        return service.merge_busy(grant, [], [(start, end)], now)
