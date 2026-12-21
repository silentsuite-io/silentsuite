"""Owner requests exercise the real lease code with a synthetic Billing decision."""

from datetime import timedelta
from unittest.mock import Mock
from uuid import uuid4

import pytest
from django.db import connection, transaction
from django.utils import timezone

from etebase_server.hosted_caldav import access, config as hosted_config
from etebase_server.hosted_caldav.models import AccessLease, DeploymentGate

from . import dav_store, service
from .models import Grant
from .test_grants_v2 import ROOT, activate, approval, create, hosted as hosted, selection
from .test_persistence import User, owner as owner, sharing as sharing, token

pytestmark = pytest.mark.django_db(transaction=True)


@pytest.fixture
def billing(hosted, settings, monkeypatch):
    settings.ETEBASE_SIGNUP_MODE = "hosted-pass"
    DeploymentGate.objects.update_or_create(pk=1, defaults={"enabled": True, "heartbeat": timezone.now()})
    monkeypatch.setattr(hosted_config, "entitled", access.allowed)
    decision = Mock(return_value=True)

    def verify(principal):
        assert connection.get_autocommit() and not connection.in_atomic_block
        assert principal == hosted.owner_id
        return decision()

    monkeypatch.setattr(access, "verify", verify)
    return decision


def expire():
    assert AccessLease.objects.update(valid_until=timezone.now() - timedelta(seconds=1)) == 1


def unavailable(response):
    assert response.status_code == 503
    assert response.headers["Retry-After"] == "60"
    assert response.json() == {"code": "access_unavailable"}


@pytest.mark.parametrize("decision", [None, False])
def test_first_issue_and_activation_retry_without_new_credentials(sharing, owner, hosted, billing, decision):
    _, source, headers = owner
    body = selection(source, hosted)
    billing.return_value = decision
    unavailable(sharing.post(ROOT, headers=headers, json=body))
    assert not Grant.objects.exists()
    expire()
    billing.return_value = True
    issued = create(sharing, headers, body)
    pending = issued["grant"]
    expire()
    billing.return_value = decision
    unavailable(sharing.post(f"{ROOT}/{pending['id']}/activate", headers=headers, json=approval(pending)))
    assert not Grant.objects.get().active
    expire()
    billing.return_value = True
    grant = activate(sharing, headers, pending)
    assert Grant.objects.count() == 1
    assert dav_store.authenticate(issued["username"], issued["password"], version=2) == str(grant.pk)


def test_secondary_hosted_source_requires_access_for_every_owner_action(sharing, owner, hosted, billing):
    _, source, headers = owner
    grant = activate(sharing, headers, create(sharing, headers, selection(source, hosted))["grant"])
    path = f"{ROOT}/{grant.pk}"
    expire()
    billing.return_value = None
    unavailable(sharing.get(path + "/state", headers=headers))
    billing.return_value = True
    snapshot = sharing.get(path + "/state", headers=headers).json()["grant"]
    guard = {k: snapshot[k] for k in ("generation", "sourceToken")}
    publish = dict(guard, projection={"full": [], "skipped": []})
    expire()
    billing.return_value = None
    unavailable(sharing.post(path + "/publish", headers=headers, json=publish))
    unavailable(sharing.post(path + f"/work/{uuid4()}/confirm", headers=headers, json=dict(guard, result={})))
    billing.return_value = True
    assert sharing.post(path + "/publish", headers=headers, json=publish).status_code == 200
    with transaction.atomic():
        service.lock_grants(hosted.owner_id, hosted_ids=[hosted.pk])
        hosted.epoch += 1
        hosted.save()
    proposal = sharing.get(path + "/state", headers=headers).json()["grant"]
    assert proposal["phase"] == "reconfirm"
    expire()
    billing.return_value = False
    unavailable(sharing.post(path + "/reconfirm", headers=headers, json=approval(proposal)))
    expire()
    billing.return_value = True
    assert sharing.post(path + "/reconfirm", headers=headers, json=approval(proposal)).status_code == 200
    assert billing.call_count == 8


def test_no_lookup_for_foreign_invalid_or_offline_management_requests(sharing, owner, hosted, billing, monkeypatch):
    _, source, headers = owner
    body = selection(hosted, source)
    issued = create(sharing, headers, body)
    path = ROOT + "/" + issued["grant"]["id"]
    foreign = token(User.objects.create_user(username="another-owner", password=None))
    expire()
    monkeypatch.setattr(access, "refresh", lambda _: pytest.fail("unexpected refresh"))
    assert sharing.post(ROOT, json=body).status_code == 401
    assert sharing.post(ROOT, headers=foreign, json=body).status_code == 404
    assert sharing.get(path + "/state", headers=foreign).status_code == 404
    assert sharing.post(path + "/activate", headers=foreign, json=approval(issued["grant"])).status_code == 404
    assert sharing.post(path + "/activate", headers=headers, json={}).status_code == 400
    assert sharing.post(ROOT, headers=headers, json=body | {"extra": True}).status_code == 400
    assert sharing.get(ROOT, headers=headers).json()["grants"][0]["phase"] == "blocked"
    assert sharing.delete(path, headers=headers).status_code == 204


@pytest.mark.parametrize("native_only", [True, False])
def test_native_and_self_hosted_grants_skip_refresh(sharing, owner, hosted, billing, monkeypatch, settings, native_only):
    _, source, headers = owner
    if not native_only:
        settings.ETEBASE_SIGNUP_MODE = "open"
    monkeypatch.setattr(access, "refresh", lambda _: pytest.fail("unexpected refresh"))
    body = selection(source) if native_only else selection(hosted)
    grant = activate(sharing, headers, create(sharing, headers, body)["grant"])
    assert sharing.get(f"{ROOT}/{grant.pk}/state", headers=headers).status_code == 200
    assert not AccessLease.objects.exists()


def test_expiry_between_refresh_and_locked_admission(sharing, owner, hosted, billing, monkeypatch):
    _, _, headers = owner
    grant = activate(sharing, headers, create(sharing, headers, selection(hosted))["grant"])
    refresh = access.refresh

    def expire_after_refresh(owner_id):
        assert refresh(owner_id) == "allowed"
        expire()
        return "allowed"

    monkeypatch.setattr(access, "refresh", expire_after_refresh)
    unavailable(sharing.get(f"{ROOT}/{grant.pk}/state", headers=headers))
