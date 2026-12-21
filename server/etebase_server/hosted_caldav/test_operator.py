"""One-shot gate management on synthetic installations, without starting workers."""

from datetime import timedelta
from io import StringIO
from threading import Event
from uuid import uuid4

import pytest
from django.core.management import call_command
from django.core.management.base import CommandError
from django.db import transaction
from django.db.models.functions import Now
from django.utils import timezone

from . import config, keys, operator, test_control
from .management.commands import hosted_caldav_worker
from .models import AccessLease, DeploymentGate, Discovery, Job, Operation, RequestBudget, Resource, Source
from .test_races import race

pytestmark = pytest.mark.django_db(transaction=True)


@pytest.fixture(autouse=True)
def closed(monkeypatch):
    DeploymentGate.objects.update_or_create(pk=1, defaults={"enabled": False, "generation": 0, "heartbeat": None})
    monkeypatch.setattr(hosted_caldav_worker.multiprocessing, "get_context", lambda *_: pytest.fail("worker launch"))


def command(*args):
    output = StringIO()
    call_command("hosted_caldav_worker", *args, stdout=output)
    return output.getvalue()


def test_startup_is_not_commissioning(monkeypatch):
    monkeypatch.setattr(config, "configured", lambda: True)
    with pytest.raises(CommandError):
        command()
    assert command("--status") == '{"enabled":false,"heartbeat_fresh":false,"generation":0}\n'


@pytest.mark.parametrize("args", [
    ("--enable", "0"), ("--enable-generation", "bad"),
    ("--enable-generation", "-1"), ("--enable-generation", "1.5"), ("--enable-generation", "1_0"),
    ("--enable-generation", "+0"), ("--enable-generation", "9223372036854775807"),
    ("--status", "--rollback"), ("--status", "--enable-generation", "0"),
    ("--enable-generation", "0", "--rollback"),
])
def test_invalid_or_conflicting_modes(monkeypatch, args):
    monkeypatch.setattr(config, "configured", lambda: True)
    with pytest.raises(CommandError):
        command(*args)
    assert DeploymentGate.objects.filter(enabled=False, generation=0).exists()


def test_refuse_configuration_migrations_and_missing_gate(monkeypatch):
    monkeypatch.setattr(config, "configured", lambda: False)
    with pytest.raises(CommandError, match="configuration"):
        command("--enable-generation", "0")
    monkeypatch.setattr(config, "configured", lambda: True)
    with monkeypatch.context() as patch:
        patch.setattr(operator.MigrationExecutor, "migration_plan", lambda *_: [object()])
        with pytest.raises(CommandError, match="migrations"):
            command("--enable-generation", "0")
    DeploymentGate.objects.all().delete()
    for args in [("--status",), ("--enable-generation", "0")]:
        with pytest.raises(CommandError):
            command(*args)
    assert not DeploymentGate.objects.exists()


def test_empty_commissioning_exact_generation_and_status(monkeypatch):
    monkeypatch.setattr(config, "configured", lambda: True)
    owner, _ = test_control.session("synthetic")
    RequestBudget.objects.create(owner=owner)
    AccessLease.objects.create(owner=owner, generation=0, deployment="synthetic")
    with pytest.raises(CommandError):
        command("--enable-generation", "1")
    DeploymentGate.objects.update(heartbeat=timezone.now() - timedelta(hours=1))
    with pytest.raises(CommandError):
        command("--enable-generation", "0")
    DeploymentGate.objects.update(heartbeat=None)
    command("--enable-generation", "0")
    assert command("--status") == '{"enabled":true,"heartbeat_fresh":false,"generation":1}\n'
    assert not config.enabled()
    for generation in ("0", "1"):
        with pytest.raises(CommandError):
            command("--enable-generation", generation)
    # Match the worker clock. SQLite can compare a microsecond app timestamp as future.
    DeploymentGate.objects.update(heartbeat=Now())
    assert command("--status") == '{"enabled":true,"heartbeat_fresh":true,"generation":1}\n'
    assert config.enabled()
    for offset in (-121, 60):
        DeploymentGate.objects.update(heartbeat=timezone.now() + timedelta(seconds=offset))
        assert command("--status") == '{"enabled":true,"heartbeat_fresh":false,"generation":1}\n'
        assert not config.enabled()
    monkeypatch.setattr(config, "configured", lambda: False)
    command("--rollback")
    assert command("--status") == '{"enabled":false,"heartbeat_fresh":false,"generation":2}\n'


@pytest.mark.postgres_only
def test_configuration_requires_a_keyring_and_isolation(settings, monkeypatch):
    settings.ETEBASE_HOSTED_CALDAV_ENABLED = True
    settings.ETEBASE_HOSTED_CALDAV_SAFE_INGRESS = True
    settings.ETEBASE_HOSTED_CALDAV_ORIGIN = "https://api.example.test"
    settings.ETEBASE_HOSTED_CALDAV_WEB_ORIGIN = "https://web.example.test"
    settings.ETEBASE_HOSTED_CALDAV_DEPLOYMENT = "synthetic"
    settings.ETEBASE_HOSTED_CALDAV_ISOLATED_EGRESS = False
    monkeypatch.setattr(config, "PERMISSIONS_READ", [])
    monkeypatch.setattr(config, "PERMISSIONS_READWRITE", [])
    monkeypatch.setattr(keys, "load_keyring", lambda: keys.Keyring(1, {1: bytes(32)}))
    with pytest.raises(CommandError):
        command("--enable-generation", "0")
    settings.ETEBASE_HOSTED_CALDAV_ISOLATED_EGRESS = True

    def missing():
        raise keys.KeyUnavailable

    with monkeypatch.context() as patch:
        patch.setattr(keys, "load_keyring", missing)
        with pytest.raises(CommandError):
            command("--enable-generation", "0")
    command("--enable-generation", "0")
    assert DeploymentGate.objects.filter(enabled=True, heartbeat=None, generation=1).exists()


def test_discovery_blocks_initial_commissioning(monkeypatch):
    monkeypatch.setattr(config, "configured", lambda: True)
    user, token = test_control.session("synthetic")
    Discovery.objects.create(owner=user, token=token, expires_at=timezone.now(), state="failed",
                             key_version=1, nonce=bytes(24), ciphertext=b"synthetic")
    with pytest.raises(CommandError, match="empty"):
        command("--enable-generation", "0")


def test_rollback_retains_data_and_refuses_reopening(monkeypatch, settings):
    monkeypatch.setattr(config, "configured", lambda: True)
    command("--enable-generation", "0")
    auth = test_control.setup_owner(settings, monkeypatch)
    source = test_control.active(auth)
    test_control.member(source)
    for phase in ("queued", "dispatched"):
        Operation.objects.create(source=source, op_id=uuid4(), epoch=1, phase=phase,
                                 key_version=1, nonce=bytes(24), ciphertext=b"synthetic")
    command("--rollback")
    assert Source.objects.get().state == "initializing" and Job.objects.exists()
    assert set(Operation.objects.values_list("phase", flat=True)) == {"unknown", "denied"}
    # Exercise each guard in turn, including retained child rows and the bare source.
    for model in (Job, Operation, Resource, Source):
        assert model.objects.exists()
        with pytest.raises(CommandError, match="empty"):
            command("--enable-generation", "2")
        assert DeploymentGate.objects.filter(enabled=False, generation=2, heartbeat=None).exists()
        model.objects.all().delete()


@pytest.mark.postgres_only
def test_concurrent_enable_and_rollback(monkeypatch):
    monkeypatch.setattr(config, "configured", lambda: True)

    def enable():
        try:
            command("--enable-generation", "0")
        except CommandError:
            return False
        return True

    assert sorted(race(enable, enable)) == [False, True]
    assert DeploymentGate.objects.filter(enabled=True, generation=1).exists()
    command("--rollback")
    enabled, rolling_back = Event(), Event()

    def hold_enable():
        with transaction.atomic():
            command("--enable-generation", "2")
            enabled.set()
            assert rolling_back.wait(10)

    def rollback():
        assert enabled.wait(10)
        with transaction.atomic():
            assert not DeploymentGate.objects.get(pk=1).enabled
            rolling_back.set()
            command("--rollback")

    race(hold_enable, rollback)
    assert DeploymentGate.objects.filter(enabled=False, generation=4, heartbeat=None).exists()
