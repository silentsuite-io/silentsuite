from datetime import timedelta
from uuid import uuid4

import pytest
from django.db import IntegrityError, transaction
from django.db.models.functions import Now
from django.utils import timezone

from etebase_server.django.token_auth.models import AuthToken
from etebase_server.myauth.models import get_typed_user_model

from . import config
from .keys import seal
from .models import DeploymentGate, Discovery, Job, Operation, RequestBudget, Resource, Source

User = get_typed_user_model()
pytestmark = pytest.mark.django_db


@pytest.fixture
def provision(settings, tmp_path):
    from django.core.management import call_command

    path = str(tmp_path / "keys")
    call_command("hosted_caldav_keygen", path)
    settings.ETEBASE_HOSTED_CALDAV_KEYRING = path
    settings.ETEBASE_HOSTED_CALDAV_DEPLOYMENT = "synthetic"

    def create(name):
        owner = User.objects.create_user(username=name, password=None)
        token = AuthToken.objects.create(user=owner)
        discovery = Discovery(owner=owner, token=token, expires_at=timezone.now() + timedelta(minutes=5))
        source = Source(owner=owner, request_id=uuid4(), selection_digest="a" * 64)
        resource = Resource(source=source)
        operation = Operation(source=source, epoch=1, op_id=uuid4(), resource_id=resource.pk)
        for row in (source, discovery, resource, operation):
            seal(row, {"test": name})
            row.save()
        Job.objects.create(discovery=discovery)
        Job.objects.create(source=source)
        RequestBudget.objects.create(owner=owner)
        return owner, token, source

    return create


def test_gate_is_off_by_default_and_singleton():
    gate, _ = DeploymentGate.objects.get_or_create(pk=1)
    assert not gate.enabled and gate.generation == 0 and gate.heartbeat is None
    with pytest.raises(IntegrityError), transaction.atomic():
        DeploymentGate.objects.create(id=2)


def test_worker_heartbeat_uses_database_clock(monkeypatch):
    monkeypatch.setattr(config, "configured", lambda: True)
    gate, _ = DeploymentGate.objects.get_or_create(pk=1)
    gates = DeploymentGate.objects.filter(pk=gate.pk)
    gates.update(enabled=True, heartbeat=Now())
    skewed_clock = timezone.now() + timedelta(minutes=5)
    monkeypatch.setattr(timezone, "now", lambda: skewed_clock)
    assert config.enabled()
    gates.update(heartbeat=Now() - timedelta(minutes=3))
    assert not config.enabled()
    gates.update(heartbeat=Now() + timedelta(minutes=3))
    assert not config.enabled()


def test_jobs_and_receipts_are_scoped(provision):
    owner, token, source = provision("first")
    discovery = Discovery.objects.get(token=token)
    Job.objects.all().delete()
    for parents in ({}, {"discovery": discovery, "source": source}):
        with pytest.raises(IntegrityError), transaction.atomic():
            Job.objects.create(**parents)
    operation = Operation.objects.get(source=source)
    operation.pk = uuid4()
    seal(operation, {"test": "duplicate"})
    with pytest.raises(IntegrityError), transaction.atomic():
        operation.save(force_insert=True)


def test_logout_cancels_only_pending_discovery(provision):
    owner, token, source = provision("first")
    AuthToken.objects.filter(pk=token.pk).update(generation=1)
    assert Discovery.objects.filter(token=token).exists()
    token.delete()
    assert not Discovery.objects.exists()
    assert Job.objects.get().source_id == source.pk
    assert Source.objects.filter(owner=owner).exists()


def assert_only_remaining(owner):
    assert Source.objects.get().owner == owner
    assert Discovery.objects.get().owner == owner
    assert RequestBudget.objects.get().owner == owner
    assert Resource.objects.get().source.owner == owner
    assert Operation.objects.get().source.owner == owner
    assert Job.objects.count() == 2


def test_delete_cascades_without_keys(provision, settings):
    first, _, _ = provision("first")
    second, _, _ = provision("second")
    settings.ETEBASE_HOSTED_CALDAV_KEYRING = ""
    first.delete()
    assert_only_remaining(second)


@pytest.mark.postgres_only
def test_bulk_deactivation_purges_even_without_worker_and_rolls_back_atomically(provision):
    first, _, _ = provision("first")
    second, _, _ = provision("second")
    with transaction.atomic():
        User.objects.filter(pk=first.pk).update(is_active=False)
        assert_only_remaining(second)
        transaction.set_rollback(True)
    assert Job.objects.count() == 4
    User.objects.filter(pk=first.pk).update(is_active=False)
    User.objects.filter(pk=first.pk).update(is_active=True)
    assert_only_remaining(second)
