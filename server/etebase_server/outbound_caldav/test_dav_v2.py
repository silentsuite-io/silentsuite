"""Synthetic recipient requests. No provider traffic or account secrets."""

from datetime import timedelta
from types import SimpleNamespace
from uuid import uuid4

import pytest
from django.utils import timezone
from fastapi import FastAPI
from fastapi.testclient import TestClient

from etebase_server.fastapi.test_list_limits import _add_collection
from etebase_server.hosted_caldav import keys, provider, test_control
from etebase_server.hosted_caldav.models import Operation, Resource

from . import config, dav, dav_store, dav_v2_ical as calendar, dav_v2_store as store, grants_v2, service
from .dav_ical import booking_interval
from .models import DavMapping, DavReceipt, Grant, GrantSource, Journal, Reservation
from .test_persistence import EVENT_NAME, EVENT_UID, ics


def envelope(hour=10):
    # cal.diy ae027bb7, UTC organizer, one attendee, ics 2.37.0.
    return "\r\n".join([
        "BEGIN:VCALENDAR", "VERSION:2.0", "CALSCALE:GREGORIAN", "PRODID:adamgibbons/ics",
        "X-PUBLISHED-TTL:PT1H", "BEGIN:VTIMEZONE", "TZID:UTC", "BEGIN:STANDARD",
        "TZOFFSETFROM:+0000", "TZOFFSETTO:+0000", "TZNAME:UTC", "DTSTART:19700101T000000",
        "END:STANDARD", "END:VTIMEZONE", "BEGIN:VEVENT", "UID:booking-1", "SUMMARY:Secret",
        "DTSTAMP:20300101T120000Z", f"DTSTART;TZID=UTC:20990101T{hour:02d}0000",
        "DESCRIPTION:Recipient only", "ORGANIZER;CN=Owner;SCHEDULE-AGENT=CLIENT:mailto:o@example.invalid",
        "ATTENDEE;RSVP=FALSE;PARTSTAT=NEEDS-ACTION;CN=Guest;SCHEDULE-AGENT=CLIENT:",
        " mailto:g@example.invalid", "DURATION:PT30M", "END:VEVENT", "END:VCALENDAR", "",
    ])


def test_pinned_envelope_has_no_path_to_provider_scheduling():
    text = envelope()
    fields = calendar.booking_fields(text, "booking-1.ics", booking_interval(text, "UTC"))
    assert fields == {
        "SUMMARY": "Booking",
        "DTSTART": {"form": "utc", "value": "20990101T100000Z"},
        "DTEND": {"form": "utc", "value": "20990101T103000Z"},
    }
    provider_body = provider._create(fields, str(uuid4()))
    assert calendar.plain_fields(provider_body, booking=True) == fields
    assert b"booking-1" not in provider_body and b"example.invalid" not in provider_body


@pytest.mark.parametrize("line", [
    "SUMMARY:Second", "X-INVALID:1", "RRULE:FREQ=DAILY", "METHOD:REQUEST", "ATTENDEE:mailto:x@y",
    "A.ATTENDEE:mailto:x@y", "BEGIN:VALARM", "DTEND:20990101T120000Z", "TZID:UTC",
])
def test_unrecognized_booking_is_refused(line):
    original = envelope()
    changed = original.replace("DURATION:", line + "\r\nDURATION:")
    with pytest.raises((service.ShareError, ValueError)):
        calendar.booking_fields(changed, "booking-1.ics", booking_interval(original, "UTC"))


def test_private_projection_and_typed_delta():
    resource = SimpleNamespace(pk=uuid4(), version=uuid4())
    grant = uuid4()
    scheduled = ics().replace("END:VEVENT", (
        "ORGANIZER:mailto:a@example.invalid\r\nATTENDEE:mailto:b@example.invalid\r\n"
        "URL:https://example.invalid/home/\r\nX-PRIVATE:private\r\nEND:VEVENT"
    ))
    row = calendar.project(grant, resource, scheduled)
    assert all(value not in row["ics"] for value in ("example.invalid", EVENT_UID, "X-PRIVATE", "ATTENDEE"))
    assert row["uid"] != calendar.project(uuid4(), resource, scheduled)["uid"]
    served = row["ics"].encode()
    changed = served.replace(b"SUMMARY:Synthetic", b"SUMMARY:Updated")
    with pytest.raises(service.ShareError):
        calendar.update(scheduled.encode(), served, changed)
    plain = ics().replace("END:VEVENT", "URL:https://example.invalid/home/\r\nEND:VEVENT").encode()
    proposal = calendar.update(plain, served, changed)
    assert provider._update(proposal, plain) == plain.replace(b"SUMMARY:Synthetic", b"SUMMARY:Updated")
    for extra in (b"ATTENDEE:mailto:a@b", b"X-PRIVATE:1", b"RRULE:FREQ=DAILY", b"LOCATION;X-TEST=1:X"):
        with pytest.raises((ValueError, service.ShareError)):
            calendar.update(plain, served, changed.replace(b"END:VEVENT", extra + b"\r\nEND:VEVENT"))


@pytest.fixture
def owner(settings, monkeypatch):
    settings.ETEBASE_OUTBOUND_CALDAV_ENABLED = True
    settings.ETEBASE_OUTBOUND_CALDAV_SAFE_INGRESS = True
    settings.ETEBASE_OUTBOUND_CALDAV_ORIGIN = "https://calendar.test"
    monkeypatch.setattr(settings, "ETEBASE_OUTBOUND_CALDAV_GRANTS_V2_ENABLED", True, raising=False)
    return test_control.setup_owner(settings, monkeypatch)


def grant_for(owner, native=None, hosted=None):
    now = timezone.now()
    password = service.issue_secret()
    salt = bytes(32)
    grant = Grant.objects.create(
        owner=owner, source=native, hosted_source=hosted, mode="scheduler" if hosted else "full",
        contract_version=2, active=True, expected_count=1, zone="UTC", label="Synthetic",
        username=service.issue_secret(), salt=salt, verifier=service.password_verifier(salt, password),
        coverage_start=now - timedelta(days=1), coverage_end=now.replace(year=2100, month=1, day=2),
    )
    row = GrantSource(grant=grant, ordinal=0, native_source=native, hosted_source=hosted)
    if hosted:
        row.expected_epoch = hosted.epoch
        grants_v2.seal(row, grants_v2._identity(hosted, True, now))
    row.save()
    grants_v2.stamp(grant, service.resolve_scope(grant), now)
    return grant, password


@pytest.mark.django_db(transaction=True)
def test_version_scoped_native_durable_write_and_replay(owner, monkeypatch):
    grant, password = grant_for(owner[0], native=_add_collection(owner[0]))

    async def allow(_):
        return True

    monkeypatch.setattr(dav.rate_limit, "take", allow)
    app = FastAPI()
    app.include_router(dav.router)
    auth = (grant.username, password)
    with TestClient(app, base_url="https://calendar.test", follow_redirects=False) as client:
        discovery = client.request("PROPFIND", dav.WELL_KNOWN, auth=auth)
        assert discovery.status_code == 307 and discovery.headers["location"] == config.DAV_V2_BASE
        assert "no-store" in discovery.headers["cache-control"]
        assert client.request("PROPFIND", dav.WELL_KNOWN_CARD, auth=auth).headers["location"] == dav.BASE
        assert client.request("PROPFIND", dav.WELL_KNOWN).headers["location"] == dav.BASE
        assert client.request("PROPFIND", dav.WELL_KNOWN, auth=(auth[0], "x" * 43)).headers["location"] == dav.BASE
        assert client.options(dav.BASE, auth=auth).status_code == 401
        assert client.options(config.DAV_V2_BASE, auth=auth).status_code == 200
        path = f"{config.DAV_V2_BASE}calendars/{grant.pk}/full/{EVENT_NAME}"
        headers = {"Content-Type": "text/calendar", "If-None-Match": "*"}
        response = client.put(path, auth=auth, content=ics(), headers=headers)
        assert response.status_code == 201
        assert client.put(path, auth=auth, content=ics(), headers=headers).headers["etag"] == response.headers["etag"]
        assert client.get(path, auth=auth).text == ics()
        assert Journal.objects.filter(grant=grant).count() == 1
        assert EVENT_UID.encode() not in bytes(Journal.objects.get(grant=grant).ciphertext)
        assert client.delete(path, auth=auth, headers={"If-Match": response.headers["etag"]}).status_code == 409
        monkeypatch.setattr(config, "MAX_PENDING_PER_GRANT", 1)
        other = path.replace(EVENT_NAME, "other.ics")
        assert client.put(other, auth=auth, content=ics(uid="other"), headers=headers).status_code == 507
        assert dav_store.snapshot(str(grant.pk)) is None
        assert dav_store.result(str(grant.pk), str(uuid4()))["status"] == 404
        assert dav_store.stage(str(grant.pk), "full", EVENT_NAME, "PUT", EVENT_UID, ics(), None, "*")["status"] == 404
        grant.grantsource_set.all().delete()
        assert client.options(config.DAV_V2_BASE, auth=auth).status_code == 401


def _apply(source):
    """Simulate the provider's verified byte-for-byte result without dispatch."""
    operation = Operation.objects.get(source=source, phase="queued")
    operation.source = source
    data = keys.unseal(operation)
    proposal = data["proposal"]
    action = proposal["action"]
    path = "https://provider.invalid/synthetic.ics"
    if action == "create":
        row = Resource(source=source)
        body = provider._create(proposal["fields"], str(uuid4())).decode()
    else:
        row = Resource.objects.get(pk=operation.resource_id)
        original = keys.unseal(row)["ics"].encode()
        body = None if action == "delete" else provider._update(proposal, original).decode()
    source.revision += 1
    source.save()
    row.revision, row.version = source.revision, uuid4()
    if body:
        keys.seal(row, {"ics": body, "href": path, "rights": ["read", "update", "delete"], "etag": '"e"'})
        result = {"resourceId": str(row.pk), "version": str(row.version)}
    else:
        row.removed_at = timezone.now()
        keys.seal(row, {})
        result = {"resourceId": str(row.pk), "removed": True}
    row.save()
    operation.resource_id, operation.phase = row.pk, "applied"
    data.update(intent={"href": path, "ics": body}, result=result)
    keys.seal(operation, data)
    operation.save()
    store.settle(operation)
    return body


@pytest.mark.django_db(transaction=True)
def test_hosted_booking_fence_and_conditional_replay(owner, monkeypatch):
    source = test_control.active(owner)
    grant, _ = grant_for(owner[0], hosted=source)
    monkeypatch.setattr(service, "served_busy", lambda *args: [])

    def stage(text, etag=None):
        return store.stage(str(grant.pk), "bookings", "booking-1.ics", "PUT" if text else "DELETE",
                           "booking-1" if text else None, text, etag, None)

    def publish():
        grants_v2.stamp(grant, service.resolve_scope(grant), timezone.now())

    start = timezone.now()
    first = stage(envelope())
    assert first["status"] == 102
    assert store.result(str(grant.pk), first["intentId"], expire=True)["status"] == 503
    assert "example.invalid" not in str(keys.unseal(Operation.objects.get(source=source)))
    assert not DavMapping.objects.filter(grant=grant).exists()
    assert "SUMMARY:Booking" in _apply(source)
    publish()
    created = stage(envelope())
    assert created["status"] == 201 and Operation.objects.filter(source=source).count() == 1
    assert store.snapshot(str(grant.pk))["resources"][0]["ics"] == envelope()
    store.reconcile_source(source, start)
    assert Reservation.objects.get(grant=grant).uncertain
    assert stage(envelope(12), created["etag"])["status"] == 503
    store.reconcile_source(source, timezone.now() + timedelta(seconds=1))
    assert not Reservation.objects.get(grant=grant).uncertain
    assert stage(envelope(12), "wrong")["status"] == 412
    assert stage(envelope(12), created["etag"])["status"] == 102
    assert Reservation.objects.filter(grant=grant, uncertain=True).count() == 2
    assert "DTSTART:20990101T120000Z" in _apply(source)
    publish()
    moved = stage(envelope(12), created["etag"])
    assert moved["status"] == 204
    store.reconcile_source(source, timezone.now() + timedelta(seconds=1))
    assert Reservation.objects.get(grant=grant).start.hour == 12
    assert stage(None, moved["etag"])["status"] == 102
    assert _apply(source) is None
    assert stage(None, moved["etag"]) == {"status": 204}
    assert not DavMapping.objects.filter(grant=grant).exists()
    assert Reservation.objects.get(grant=grant).uncertain
    store.reconcile_source(source, timezone.now() + timedelta(seconds=1))
    assert not Reservation.objects.filter(grant=grant).exists()
    assert DavReceipt.objects.filter(grant=grant).count() == 3


@pytest.mark.django_db(transaction=True)
@pytest.mark.parametrize("pause", [True, False])
@pytest.mark.parametrize("reschedule", [True, False])
def test_cancel_before_dispatch_settles_receipt_and_holds(owner, monkeypatch, pause, reschedule):
    source = test_control.active(owner)
    grant, _ = grant_for(owner[0], hosted=source)
    monkeypatch.setattr(service, "served_busy", lambda *args: [])

    def stage(hour, etag=None):
        return store.stage(str(grant.pk), "bookings", "booking-1.ics", "PUT",
                           "booking-1", envelope(hour), etag, None)

    pending = stage(10)
    assert pending["status"] == 102
    if reschedule:
        _apply(source)
        grants_v2.stamp(grant, service.resolve_scope(grant), timezone.now())
        store.reconcile_source(source, timezone.now() + timedelta(seconds=1))
        pending = stage(12, stage(10)["etag"])
        assert pending["status"] == 102
    if pause:
        test_control.dispatch("pause", *owner, {"epoch": source.epoch}, source.pk)
    else:
        source.state = "uncertain"
        source.save()
    receipt = DavReceipt.objects.get(pk=pending["intentId"])
    assert receipt.operation.phase == "denied"
    assert receipt.status == 403
    assert grants_v2.unseal(receipt) == {"response": {"status": 403}}
    holds = Reservation.objects.filter(grant=grant)
    assert holds.count() == int(reschedule)
    if reschedule:
        assert holds.get().start.hour == 10 and not holds.get().uncertain
