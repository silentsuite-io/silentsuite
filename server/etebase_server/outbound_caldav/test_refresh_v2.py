"""Recipient freshness after the owner signs out. Only the provider is synthetic."""

from datetime import timedelta
from xml.etree import ElementTree as ET

import pytest
from django.utils import timezone
from fastapi import FastAPI
from fastapi.testclient import TestClient

from etebase_server.fastapi.test_list_limits import _add_collection
from etebase_server.hosted_caldav import provider, test_control, test_worker, worker
from etebase_server.hosted_caldav.control import dispatch
from etebase_server.hosted_caldav.models import DeploymentGate, Job, Operation, Source

from . import config, dav, dav_v2_store as store, grants_v2, service
from .models import DavMapping, Grant, GrantSource, Journal, Reservation
from .test_dav_v2 import _apply, envelope, grant_for, owner as owner
from .test_dav_v2_access import assert_retry
from .test_persistence import ics, native_write

pytestmark = pytest.mark.django_db(transaction=True)


@pytest.fixture(autouse=True)
def worker_gate(monkeypatch):
    DeploymentGate.objects.update_or_create(pk=1, defaults={"enabled": True, "heartbeat": timezone.now()})
    monkeypatch.setattr(provider, "Transport", lambda *args, **kwargs: pytest.fail("unexpected exchange"))


def complete(profile, previous, stage, *, guard):
    guard()
    return {"done": True, "resources": previous, "candidate": profile["candidate"], "token": "new"}


def test_poll_retires_expired_booking_without_losing_freshness(owner, monkeypatch):
    source = test_control.active(owner)
    grant, _ = grant_for(owner[0], hosted=source)
    owner[1].delete()
    grant_id = str(grant.pk)
    result = store.stage(grant_id, "bookings", "booking-1.ics", "PUT", "booking-1", envelope(), None, None)
    assert result["status"] == 102
    _apply(source)
    monkeypatch.setattr(provider, "snapshot", complete)
    test_worker.step()  # Confirm the provider version and release the uncertainty fence.
    assert store.snapshot(grant_id)["resources"][0]["ics"] == envelope()
    mapping = DavMapping.objects.get(grant=grant)
    assert Reservation.objects.filter(mapping=mapping, uncertain=False).exists()

    # Age the local booking past retention while the provider still lists the same version.
    end = timezone.now() - timedelta(days=1, seconds=1)
    DavMapping.objects.filter(pk=mapping.pk).update(booking_start=end - timedelta(minutes=30), booking_end=end)
    test_worker.step()
    assert not DavMapping.objects.filter(grant=grant).exists()
    assert not Reservation.objects.filter(grant=grant).exists()
    snapshot = store.snapshot(grant_id)
    assert snapshot["fresh"] and not snapshot["resources"]
    assert snapshot["busy"][0]["start"] == "2099-01-01T10:00:00Z"


def test_waiting_bookings_do_not_close_a_scheduler_while_the_owner_is_away(owner, monkeypatch):
    source = test_control.active(owner)
    native = _add_collection(owner[0])
    grant, _ = grant_for(owner[0], native=native)
    grant.mode, grant.expected_count = "scheduler", 2
    grant.save()
    row = GrantSource(grant=grant, ordinal=1, hosted_source=source, expected_epoch=source.epoch)
    grants_v2.seal(row, grants_v2._identity(source, False, timezone.now()))
    row.save()
    grants_v2.stamp(grant, service.resolve_scope(grant), timezone.now())
    grant_id = str(grant.pk)
    owner[1].delete()

    def book(name, hour):
        text = envelope(hour).replace("booking-1", name)
        return store.stage(grant_id, "bookings", name + ".ics", "PUT", name, text, None, None)["status"]

    def poll(profile, previous, stage, *, guard):
        guard()
        event = dict(test_worker.resource(), ics=ics("20990101T120000Z", "20990101T130000Z"))
        return {"done": True, "resources": [event], "candidate": profile["candidate"], "token": "new"}

    assert book("booking-1", 10) == 201
    assert Journal.objects.filter(grant=grant).count() == 1
    monkeypatch.setattr(provider, "snapshot", poll)
    test_worker.step()
    # The provider's change arrived, and the booking still blocks its time.
    snapshot = store.snapshot(grant_id)
    assert snapshot["fresh"] and len(snapshot["resources"]) == 1
    assert [row["start"] for row in snapshot["busy"]] == ["2099-01-01T10:00:00Z", "2099-01-01T12:00:00Z"]
    assert book("booking-2", 10) == 409
    assert book("booking-3", 12) == 409
    assert book("booking-4", 14) == 201
    assert Journal.objects.filter(grant=grant).count() == 2

    # A change in the encrypted calendar still needs an owner app.
    native_write(native)
    test_worker.step()
    snapshot = store.snapshot(grant_id)
    assert not snapshot["fresh"] and not snapshot["busy"]


@pytest.mark.parametrize("case", ["hosted", "unchanged_native", "changed_native", "revoked"])
def test_only_complete_poll_recovers_current_share(owner, monkeypatch, case):
    source = test_control.active(owner)
    grant, _ = grant_for(owner[0], hosted=source)
    if case in ("unchanged_native", "changed_native"):
        native = _add_collection(owner[0])
        GrantSource.objects.create(grant=grant, ordinal=1, native_source=native)
        grant.expected_count = 2
        grant.save()
        grants_v2.stamp(grant, service.resolve_scope(grant), timezone.now())
    grant_id = str(grant.pk)
    assert store.snapshot(grant_id)["fresh"]
    owner[1].delete()

    def poll(profile, previous, stage, *, guard):
        guard()
        if source.state == "active":
            raise provider.ProviderError("uncertain")
        if stage is None:
            return {"done": False, "pending": []}
        event = dict(test_worker.resource(), ics=ics("20990101T120000Z", "20990101T130000Z"))
        return {"done": True, "resources": [event], "candidate": profile["candidate"], "token": "new"}

    monkeypatch.setattr(provider, "snapshot", poll)
    test_worker.step()
    source.refresh_from_db()
    assert source.state == "uncertain"
    test_worker.step()
    source.refresh_from_db()
    assert source.state == "uncertain" and source.revision == 2
    grant.refresh_from_db()
    assert grant.valid_until is None
    with pytest.raises(store.Unavailable):
        store.snapshot(grant_id)

    if case == "changed_native":
        native_write(native)
    elif case == "revoked":
        grants_v2.revoke(owner[0].pk, grant.pk, discard=True)
    test_worker.step()
    source.refresh_from_db()
    assert source.state == "active" and source.revision == 3
    snapshot = store.snapshot(grant_id)
    if case == "revoked":
        assert snapshot is None
    elif case == "changed_native":
        assert not snapshot["fresh"] and not snapshot["busy"]
    else:
        assert snapshot["fresh"]
        assert [row["start"] for row in snapshot["busy"]] == ["2099-01-01T12:00:00Z"]


@pytest.mark.parametrize("case", ["uncertain", "checkpoint", "partial"])
def test_uncertain_provider_retries_dav_and_discovery_with_same_login(owner, monkeypatch, case):
    source = test_control.active(owner)
    grant, password = grant_for(owner[0], hosted=source)
    owner[1].delete()
    auth = (grant.username, password)
    bookings = f"{config.DAV_V2_BASE}calendars/{grant.pk}/bookings/"
    charged = []

    async def allow(identifier):
        charged.append(identifier)
        return True

    def uncertain(profile, previous, stage, *, guard):
        guard()
        if case == "uncertain":
            raise provider.ProviderError("uncertain")
        issue = {"listed": 1, "oversized": 1, "excess": 0, "fileLabel": "big.ics", "blocked": False}
        return {"done": case == "partial", "resources": previous, "candidate": profile["candidate"],
                "overflow": issue, "pending": []}

    monkeypatch.setattr(dav.rate_limit, "take", allow)
    app = FastAPI()
    app.include_router(dav.router)
    with TestClient(app, base_url="https://calendar.test", follow_redirects=False) as client:
        def propfind(path, credentials=auth):
            return client.request("PROPFIND", path, auth=credentials, headers={"Depth": "0"})

        assert propfind(bookings).status_code == 207
        charged.clear()
        monkeypatch.setattr(provider, "snapshot", uncertain)
        test_worker.step()
        source.refresh_from_db()
        assert source.state == "uncertain"
        wrong = (grant.username, "x" * 43)
        assert propfind(bookings, wrong).status_code == 401
        assert propfind(dav.WELL_KNOWN, wrong).headers["location"] == dav.BASE
        assert not charged
        assert_retry(propfind(bookings))
        assert_retry(propfind(dav.WELL_KNOWN))
        assert charged == [str(grant.pk)] * 2

        monkeypatch.setattr(provider, "snapshot", complete)
        test_worker.step()
        discovery = propfind(dav.WELL_KNOWN)
        assert discovery.status_code == 307 and discovery.headers["location"] == config.DAV_V2_BASE
        assert propfind(bookings).status_code == 207

        grants_v2.revoke(owner[0].pk, grant.pk, discard=True)
        assert propfind(bookings).status_code == 401
        assert propfind(dav.WELL_KNOWN).headers["location"] == dav.BASE


def test_operation_read_back_cannot_recover_suspended_share(owner, monkeypatch):
    source, _, _ = test_worker.queue(owner, monkeypatch)
    grant, _ = grant_for(owner[0], hosted=source)
    owner[1].delete()
    source.state = "uncertain"
    source.save()
    source.state = "active"
    source.save()
    monkeypatch.setattr(provider, "dispatch", lambda profile, intent, *, guard: guard())

    def read(profile, intent, *, guard, expired):
        guard()
        return {**intent["base"], "ics": intent["ics"], "etag": '"2"'}

    monkeypatch.setattr(provider, "reconcile", read)
    test_worker.step()
    assert Operation.objects.get(source=source).phase == "applied"
    assert not store.snapshot(str(grant.pk))["fresh"]


@pytest.mark.parametrize("case", ["unpublished", "changed_epoch"])
def test_complete_poll_cannot_approve_a_share(owner, monkeypatch, case):
    source = test_control.active(owner)
    grant, _ = grant_for(owner[0], hosted=source)
    owner[1].delete()
    if case == "unpublished":
        grant.published_token = ""
        grant.published_at = None
        grant.save(update_fields=["published_token", "published_at"])
    else:
        source.epoch += 1
        source.save(update_fields=["epoch"])
    prior_publication = grant.published_at
    monkeypatch.setattr(provider, "snapshot", complete)
    test_worker.step()
    source.refresh_from_db()
    assert source.state == "active" and source.revision == 3
    grant.refresh_from_db()
    assert grant.published_at == prior_publication
    if case == "unpublished":
        assert not grant.published_token
        assert not store.snapshot(str(grant.pk))["fresh"]
    else:
        with pytest.raises(store.Unavailable):
            store.snapshot(str(grant.pk))


def test_full_share_serves_only_the_selected_calendar_when_uids_collide(owner, monkeypatch):
    team_id, personal_id = dispatch("connect", *owner, test_control.ready(owner, ("team", "personal")))["sourceIds"]
    home = "https://dav.example.org/home/"
    # Both calendars hold a different event under the same UID and file name.
    remote = {home + "team/": "Team review", home + "personal/": "Personal appointment"}
    polled = []

    def poll(profile, previous, stage, *, guard):
        guard()
        collection = profile["candidate"]["collection"]
        polled.append(collection)
        body = ics("20990101T120000Z", "20990101T130000Z", summary=remote[collection], uid="shared-event")
        event = {"href": "shared-event.ics", "etag": '"1"', "ics": body, "rights": ["read", "update", "delete"]}
        return {"done": True, "resources": [event], "candidate": profile["candidate"], "token": "t"}

    def refresh_both():
        polled.clear()
        Job.objects.update(due_at=timezone.now() - timedelta(seconds=1))
        tickets = [worker.claim(), worker.claim()]
        assert all(tickets) and worker.claim() is None
        for ticket in tickets:
            worker.process(ticket)
        assert sorted(polled) == sorted(remote)

    monkeypatch.setattr(provider, "snapshot", poll)
    refresh_both()
    team = Source.objects.get(pk=team_id)
    assert team.state == "active" and Source.objects.get(pk=personal_id).state == "active"

    now = timezone.now()
    password, salt = service.issue_secret(), bytes(32)
    grant = Grant.objects.create(
        owner=owner[0], hosted_source=team, mode="full", access_level="read_only", contract_version=2,
        active=True, expected_count=1, zone="UTC", label="Synthetic", username=service.issue_secret(),
        salt=salt, verifier=service.password_verifier(salt, password),
    )
    row = GrantSource(grant=grant, ordinal=0, hosted_source=team, expected_epoch=team.epoch)
    grants_v2.seal(row, grants_v2._identity(team, False, now))
    row.save()
    grants_v2.stamp(grant, service.resolve_scope(grant), now)

    async def allow(identifier):
        return True

    monkeypatch.setattr(dav.rate_limit, "take", allow)
    app = FastAPI()
    app.include_router(dav.router)
    auth = (grant.username, password)
    calendars = f"{config.DAV_V2_BASE}calendars/{grant.pk}/"
    collection = calendars + "full/"
    with TestClient(app, base_url="https://calendar.test", follow_redirects=False) as client:
        def listing(path):
            response = client.request("PROPFIND", path, auth=auth, headers={"Depth": "1"})
            assert response.status_code == 207
            return {element.findtext("{DAV:}href") for element in ET.fromstring(response.content)}

        def served():
            assert listing(calendars) == {calendars, collection}
            members = listing(collection) - {collection}
            assert len(members) == 1
            response = client.get(members.pop(), auth=auth)
            assert response.status_code == 200
            return response.text

        first = served()
        assert "SUMMARY:Team review\r\n" in first and "Personal" not in first

        remote[home + "team/"] = "Team review moved"
        remote[home + "personal/"] = "Personal appointment moved"
        refresh_both()
        second = served()
        assert "SUMMARY:Team review moved\r\n" in second and "Personal" not in second
