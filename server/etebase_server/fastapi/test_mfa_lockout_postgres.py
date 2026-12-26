"""Parallel wrong second factors cannot exceed the MFA limits.

Every factor check takes the account's MFA state row lock and records its
outcome in the same transaction, so the challenge attempt cap and the account
lockout hold under concurrency.  Needs real PostgreSQL row locks (each thread
uses its own connection), so it is skipped on SQLite.
"""

from __future__ import annotations

import threading
from collections import Counter
from concurrent.futures import ThreadPoolExecutor

import pytest
from django.db import connection, connections
from django.utils import timezone
from fastapi.testclient import TestClient

from etebase_server.django.models import MfaPendingLogin, MfaRateLimitEvent, MfaState
from etebase_server.django.token_auth.models import AuthToken
from etebase_server.fastapi import mfa_service
from etebase_server.fastapi.conftest import (
    AUTH_PREFIX,
    build_signed_response,
    decode_response,
    login_challenge,
    msgpack_post,
)
from etebase_server.fastapi.test_mfa_flow import MFA_KEY, _enable_mfa, _wrong_code

pytestmark = [
    pytest.mark.postgres_only,
    pytest.mark.django_db(transaction=True),
    pytest.mark.skipif(connection.vendor != "postgresql", reason="needs PostgreSQL row locks"),
]
WAIT = 30
ERROR_CODES = {"mfa_invalid_code", "mfa_challenge_expired", "mfa_too_many_attempts"}


@pytest.fixture
def mfa_settings(settings):
    settings.ETEBASE_MFA_ENCRYPTION_KEY = MFA_KEY
    return settings


def run_together(client, requests):
    """Send every request at once, each from its own client and connection."""
    barrier = threading.Barrier(len(requests))

    def run(request):
        try:
            own = TestClient(client.app, raise_server_exceptions=False)
            barrier.wait(WAIT)
            return request(own)
        finally:
            connections.close_all()

    with ThreadPoolExecutor(max_workers=len(requests)) as pool:
        futures = [pool.submit(run, request) for request in requests]
        responses = [future.result(WAIT * 2) for future in futures]
    return Counter(decode_response(response)["code"] for response in responses)


def verify_request(token, code):
    return lambda own: msgpack_post(
        own, f"{AUTH_PREFIX}/mfa/verify/", {"mfaToken": token, "method": "totp", "code": code}
    )


def test_parallel_wrong_codes_on_one_challenge_stop_at_its_cap(auth_client, user_factory, mfa_settings):
    user = user_factory(username="test_mfa_par_one")
    wrong = _wrong_code(_enable_mfa(user))
    token, _ = mfa_service.create_pending_login(user, refreshable=False)

    codes = run_together(auth_client, [verify_request(token, wrong) for _ in range(12)])

    assert set(codes) <= ERROR_CODES, codes
    assert codes["mfa_invalid_code"] == mfa_service.MAX_PENDING_ATTEMPTS
    pending = MfaPendingLogin.objects.get(user=user)
    assert pending.attempts == mfa_service.MAX_PENDING_ATTEMPTS
    assert pending.consumed_at is not None
    assert MfaState.objects.get(user=user).failed_attempts == mfa_service.MAX_PENDING_ATTEMPTS
    assert MfaRateLimitEvent.objects.filter(user=user).count() == mfa_service.MAX_PENDING_ATTEMPTS


def test_parallel_login_and_step_up_failures_stop_at_the_account_lockout(
    auth_client, user_factory, signing_key, mfa_settings
):
    user = user_factory(username="test_mfa_par_many")
    wrong = _wrong_code(_enable_mfa(user))
    # Four challenges allow 20 attempts between them; the account allows 5.
    tokens = [mfa_service.create_pending_login(user, refreshable=False)[0] for _ in range(4)]
    session = AuthToken.objects.create(user=user).key
    step_up_bodies = []
    for _ in range(6):
        response, challenge = login_challenge(auth_client, "test_mfa_par_many")
        assert response.status_code == 200
        step_up_bodies.append(
            build_signed_response(
                username="test_mfa_par_many",
                challenge_bytes=challenge["challenge"],
                signing_key=signing_key,
                action="mfaRegenerate",
                extra={"mfaMethod": "totp", "mfaCode": wrong},
            )
        )

    def step_up_request(body):
        return lambda own: msgpack_post(
            own, f"{AUTH_PREFIX}/mfa/regenerate/", body, headers={"Authorization": f"Token {session}"}
        )

    requests = [verify_request(token, wrong) for token in tokens for _ in range(3)]
    requests += [step_up_request(body) for body in step_up_bodies]
    codes = run_together(auth_client, requests)

    allowed = mfa_service.LOCKOUT_FREE_FAILURES + 1
    assert set(codes) <= ERROR_CODES, codes
    assert codes["mfa_invalid_code"] == allowed
    assert codes["mfa_too_many_attempts"] == len(requests) - allowed
    state = MfaState.objects.get(user=user)
    assert state.failed_attempts == allowed
    assert state.locked_until > timezone.now()
    assert MfaRateLimitEvent.objects.filter(user=user).count() == allowed


def test_parallel_login_proofs_share_one_budget(auth_client, signing_key, monkeypatch):
    monkeypatch.setattr(mfa_service, "LOGIN_PAIR_LIMIT", 2)
    body = build_signed_response(username="parallel", challenge_bytes=bytes(64), signing_key=signing_key)

    def send(client):
        return msgpack_post(client, f"{AUTH_PREFIX}/login/", body)

    assert run_together(auth_client, [send] * 6) == {"invalid_challenge": 2, "rate_limited": 4}


def test_parallel_login_account_budget(auth_client, signing_key, monkeypatch):
    monkeypatch.setattr(mfa_service, "LOGIN_ACCOUNT_LIMIT", 2)
    body = build_signed_response(username="parallel", challenge_bytes=bytes(64), signing_key=signing_key)

    def attempt(index):
        def send(client):
            peer = TestClient(client.app, client=(f"192.0.2.{index}", 1234))
            return msgpack_post(peer, f"{AUTH_PREFIX}/login/", body)

        return send

    assert run_together(auth_client, [attempt(i) for i in range(6)]) == {"invalid_challenge": 2, "rate_limited": 4}
