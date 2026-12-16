"""Recipient freshness after the owner signs out. Only the provider is synthetic."""

from datetime import timedelta

import pytest
from django.utils import timezone
from fastapi import FastAPI
from fastapi.testclient import TestClient

from etebase_server.fastapi.test_list_limits import _add_collection
from etebase_server.hosted_caldav import provider, test_control, test_worker
from etebase_server.hosted_caldav.models import DeploymentGate, Operation

from . import config, dav, dav_v2_store as store, grants_v2, service
from .models import DavMapping, GrantSource, Reservation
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


def test_uncertain_provider_retries_dav_and_discovery_with_same_login(owner, monkeypatch):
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
        raise provider.ProviderError("uncertain")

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
