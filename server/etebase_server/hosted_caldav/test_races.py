"""Competing API requests on distinct PostgreSQL connections."""

from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

import pytest
from django.contrib.auth import get_user_model
from django.db import DatabaseError, connections, transaction
from fastapi import HTTPException

from etebase_server.django.token_auth.models import AuthToken

from . import test_control as fixtures
from .control import dispatch
from .models import DeploymentGate, Discovery, Job, Operation, Source

pytestmark = [pytest.mark.postgres_only, pytest.mark.django_db(transaction=True)]


@pytest.fixture
def sessions(settings, monkeypatch):
    first = fixtures.setup_owner(settings, monkeypatch)
    owner = first[0]
    return first, (owner, AuthToken.objects.create(user=owner))


def race(left, right):
    gate = Barrier(2)

    def run(call):
        try:
            gate.wait(timeout=10)
            return call()
        except HTTPException as error:
            return error.status_code
        finally:
            connections.close_all()

    with ThreadPoolExecutor(max_workers=2) as pool:
        return list(pool.map(run, (left, right)))


def test_same_binding_across_sessions(sessions):
    first, second = sessions
    left, right = fixtures.ready(first), fixtures.ready(second)
    results = race(lambda: dispatch("connect", *first, left), lambda: dispatch("connect", *second, right))
    assert 409 in results and {"sourceIds": [str(Source.objects.get().pk)]} in results
    assert Discovery.objects.count() == 1 and Job.objects.count() == 2


def test_identical_connect_retries_consume_once(sessions):
    first, _ = sessions
    body = fixtures.ready(first)

    def connect():
        return dispatch("connect", *first, body)

    assert race(connect, connect) == [{"sourceIds": [str(Source.objects.get().pk)]}] * 2
    assert not Discovery.objects.exists() and Job.objects.count() == 1


def test_one_pending_edit_across_devices(sessions):
    first, second = sessions
    source = fixtures.active(first)
    row = fixtures.member(source)
    results = race(
        lambda: dispatch("operations", *first, fixtures.edit(row), source.pk),
        lambda: dispatch("operations", *second, fixtures.edit(row), source.pk),
    )
    assert 409 in results
    assert {"opId": str(Operation.objects.get().op_id), "phase": "queued", "result": None} in results


def test_bulk_deactivation_cannot_leave_late_admission(sessions):
    first, _ = sessions
    body = fixtures.ready(first)
    results = race(
        lambda: dispatch("connect", *first, body),
        lambda: get_user_model().objects.filter(pk=first[0].pk).update(is_active=False),
    )
    assert results[0] == 401 or "sourceIds" in results[0]
    assert results[1] == 1
    assert not any(model.objects.exists() for model in (Source, Discovery, Job))


def test_gate_change_waits_for_admission(sessions):
    DeploymentGate.objects.get_or_create(pk=1)

    def try_exclusive_lock():
        try:
            with transaction.atomic():
                DeploymentGate.objects.select_for_update(nowait=True).get(pk=1)
        except DatabaseError as error:
            cause = error.__cause__
            return getattr(cause, "sqlstate", None) or getattr(cause, "pgcode", None)
        finally:
            connections.close_all()

    with ThreadPoolExecutor(max_workers=1) as pool:
        with transaction.atomic():
            dispatch("discover", *sessions[0], fixtures.LOGIN)
            assert pool.submit(try_exclusive_lock).result(timeout=10) == "55P03"
        assert pool.submit(try_exclusive_lock).result(timeout=10) is None
