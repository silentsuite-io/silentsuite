"""Recipient DAV must not turn a hosted access lapse into a bad password or free time."""

from datetime import timedelta
from uuid import uuid4

import pytest
from django.utils import timezone
from fastapi import FastAPI
from fastapi.testclient import TestClient

from etebase_server.fastapi.test_list_limits import _add_collection
from etebase_server.hosted_caldav import access, config as hosted_config, provider, test_control
from etebase_server.hosted_caldav.models import AccessLease, DeploymentGate, Operation

from . import config, dav, dav_v2_store as store, grants_v2, service
from .models import DavReceipt, GrantSource, Reservation
from .test_dav_v2 import envelope, grant_for, owner as owner

pytestmark = pytest.mark.django_db(transaction=True)


@pytest.fixture
def recipient(owner, settings, monkeypatch):
    user = owner[0]
    settings.ETEBASE_SIGNUP_MODE = "open"
    source = test_control.active(owner)
    grant, password = grant_for(user, hosted=source)
    GrantSource.objects.create(grant=grant, ordinal=1, native_source=_add_collection(user))
    grant.expected_count = 2
    grant.save()
    grants_v2.stamp(grant, service.resolve_scope(grant), timezone.now())

    settings.ETEBASE_SIGNUP_MODE = "hosted-pass"
    gate, _ = DeploymentGate.objects.update_or_create(pk=1, defaults={"enabled": True})
    lease = AccessLease.objects.create(
        owner=user, deployment=access._deployment(), generation=gate.generation,
        granted=True, valid_until=timezone.now() + timedelta(minutes=1),
    )
    monkeypatch.setattr(hosted_config, "entitled", access.allowed)

    def unexpected(*args, **kwargs):
        pytest.fail("DAV recipients cannot refresh access or contact a provider")

    monkeypatch.setattr(access, "refresh", unexpected)
    monkeypatch.setattr(access, "verify", unexpected)
    monkeypatch.setattr(provider.Transport, "request", unexpected)
    charged = []

    async def allow(identifier):
        charged.append(identifier)
        return True

    monkeypatch.setattr(dav.rate_limit, "take", allow)
    app = FastAPI()
    app.include_router(dav.router)
    with TestClient(app, base_url="https://calendar.test", follow_redirects=False) as client:
        yield client, grant, (grant.username, password), lease, charged


def assert_retry(response):
    assert response.status_code == 503
    assert response.headers["retry-after"] == "60"
    assert "no-store" in response.headers["cache-control"]
    assert not response.content
    assert not {"location", "www-authenticate", "etag"}.intersection(response.headers)


@pytest.mark.parametrize("state", ["denied", "expired", "transient"])
def test_lapsed_mixed_grant_and_recovery(recipient, state):
    client, grant, auth, lease, charged = recipient
    if state == "denied":
        lease.granted = False
    elif state == "expired":
        lease.valid_until = timezone.now() - timedelta(seconds=1)
    else:
        lease.valid_until = None
    lease.save()
    root = config.DAV_V2_BASE
    home = f"{root}calendars/{grant.pk}/"
    booking = home + "bookings/booking-1.ics"
    bad = client.options(root, auth=(auth[0], "x" * 43))
    assert bad.status_code == 401 and "www-authenticate" in bad.headers
    assert not charged
    requests = [
        ("PROPFIND", dav.WELL_KNOWN), ("HEAD", dav.WELL_KNOWN), ("OPTIONS", root),
        ("PROPFIND", home), ("REPORT", home + "busy/"), ("GET", booking),
        ("HEAD", booking), ("PUT", booking), ("DELETE", booking),
    ]
    for method, url in requests:
        assert_retry(client.request(method, url, auth=auth))
    assert charged == [str(grant.pk)] * len(requests)
    assert not (Operation.objects.exists() or Reservation.objects.exists() or DavReceipt.objects.exists())

    lease.granted, lease.valid_until = True, timezone.now() + timedelta(minutes=1)
    lease.save()
    assert client.request("PROPFIND", dav.WELL_KNOWN, auth=auth).headers["location"] == root
    assert client.request("PROPFIND", home, auth=auth, headers={"Depth": "1"}).status_code == 207
    lease.delete()
    grant.active = False
    grant.save()
    assert client.options(root, auth=auth).status_code == 401
    grant.delete()
    assert client.options(root, auth=auth).status_code == 401


@pytest.mark.parametrize("point", ["snapshot", "fresh", "stage", "result"])
def test_expiry_after_authentication(recipient, monkeypatch, point):
    client, grant, auth, lease, charged = recipient
    module = service if point == "fresh" else store
    original = getattr(module, point)

    def expire(*args, **kwargs):
        AccessLease.objects.filter(pk=lease.pk).update(valid_until=None)
        return original(*args, **kwargs)

    monkeypatch.setattr(module, point, expire)
    root = config.DAV_V2_BASE
    if point in ("stage", "result"):
        if point == "result":
            # Simulate the wait after admission without queuing a provider operation.
            monkeypatch.setattr(store, "stage", lambda *a, **k: {"status": 102, "intentId": str(uuid4())})
            monkeypatch.setattr(dav, "WAIT_SECONDS", 0)
        response = client.put(
            f"{root}calendars/{grant.pk}/bookings/booking-1.ics", auth=auth, content=envelope(),
            headers={"Content-Type": "text/calendar", "If-None-Match": "*"},
        )
    else:
        response = client.options(root, auth=auth)
    assert_retry(response)
    assert charged == [str(grant.pk)]
    assert not (Operation.objects.exists() or Reservation.objects.exists() or DavReceipt.objects.exists())


def test_secondary_hosted_source_fences_full_grant_only(recipient):
    client, mixed, _, lease, _ = recipient
    native = _add_collection(mixed.owner)
    full, password = grant_for(mixed.owner, native=native)
    binding = GrantSource(grant=full, ordinal=1, hosted_source=mixed.hosted_source,
                          expected_epoch=mixed.hosted_source.epoch)
    grants_v2.seal(binding, grants_v2._identity(mixed.hosted_source, True, timezone.now()))
    binding.save()
    full.expected_count = 2
    full.save()
    grants_v2.stamp(full, service.resolve_scope(full), timezone.now())
    local, secret = grant_for(mixed.owner, native=native)
    lease.delete()
    path = f"{config.DAV_V2_BASE}calendars/{full.pk}/events-1/"
    assert_retry(client.request("PROPFIND", path, auth=(full.username, password), headers={"Depth": "1"}))
    assert client.options(config.DAV_V2_BASE, auth=(local.username, secret)).status_code == 200


def test_lapsed_access_still_obeys_grant_limit(recipient, monkeypatch):
    client, grant, auth, lease, _ = recipient
    lease.delete()

    async def limited(identifier):
        assert identifier == str(grant.pk)
        return False

    monkeypatch.setattr(dav.rate_limit, "take", limited)
    for path in (dav.WELL_KNOWN, config.DAV_V2_BASE):
        response = client.options(path, auth=auth)
        assert response.status_code == 429 and response.headers["retry-after"] == "1"
        assert not response.content and "location" not in response.headers
