"""Logins and credential changes that race enabling MFA.

Login decides between a session and an MFA challenge under the account's
UserInfo row lock, and enabling MFA takes the same lock.  Each test pauses one
side inside its transaction and checks that the other side waits for it, in
both orders.  Needs real PostgreSQL row locks (each thread uses its own
connection), so it is skipped on SQLite.
"""

from __future__ import annotations

import base64
import threading
import time
from concurrent.futures import ThreadPoolExecutor

import nacl.signing
import pytest
from django.db import connection, connections
from fastapi.testclient import TestClient

from etebase_server import mfa
from etebase_server.django.models import LoginEmailChange, MfaPendingLogin, UserInfo
from etebase_server.django.token_auth.models import AuthToken
from etebase_server.fastapi import mfa_service
from etebase_server.fastapi.conftest import (
    AUTH_PREFIX,
    build_signed_response,
    decode_response,
    login_challenge,
    msgpack_post,
)
from etebase_server.fastapi.test_login_email_change import make_app_client, post_request
from etebase_server.fastapi.test_mfa_flow import MFA_KEY
from etebase_server.fastapi.utils import msgpack_encode

pytestmark = [
    pytest.mark.postgres_only,
    pytest.mark.django_db(transaction=True),
    pytest.mark.skipif(connection.vendor != "postgresql", reason="needs PostgreSQL row locks"),
]
WAIT = 30


@pytest.fixture
def mfa_settings(settings):
    settings.ETEBASE_MFA_ENCRYPTION_KEY = MFA_KEY
    return settings


class Pause:
    """Hold a thread at a patched point, inside its transaction, until released."""

    def __init__(self):
        self.reached = threading.Event()
        self.released = threading.Event()

    def __call__(self):
        if self.reached.is_set():
            return
        self.reached.set()
        self.released.wait(WAIT)


def in_thread(pool, work):
    def run():
        try:
            return work()
        finally:
            connections.close_all()

    return pool.submit(run)


def blocked_on_a_row_lock(future) -> bool:
    """True once another connection waits on a lock; False if ``future`` finished without waiting."""
    deadline = time.monotonic() + WAIT
    while time.monotonic() < deadline:
        with connection.cursor() as cursor:
            cursor.execute(
                "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'"
            )
            if cursor.fetchone()[0]:
                return True
        if future.done():
            return False
        time.sleep(0.02)
    raise AssertionError("the second request neither waited nor finished")


def start_enrollment(user) -> tuple[str, bytes]:
    token, secret_b32, _ = mfa_service.start_totp_enrollment(user)
    return token, base64.b32decode(secret_b32 + "=" * (-len(secret_b32) % 8))


def confirm(user, enrollment: str, secret: bytes, keep_key: str):
    return lambda: mfa_service.confirm_totp_enrollment(
        user, enrollment, mfa.totp_at(secret, mfa.current_totp_step()), keep_key=keep_key
    )


def signed_body(client, username, signing_key, action, extra=None):
    response, challenge = login_challenge(client, username)
    assert response.status_code == 200
    return build_signed_response(
        username=username,
        challenge_bytes=challenge["challenge"],
        signing_key=signing_key,
        action=action,
        extra=extra,
    )


def own_client(client):
    return TestClient(client.app, raise_server_exceptions=False)


def pause_confirm_after_its_locks(monkeypatch) -> Pause:
    pause = Pause()
    real = mfa_service.generate_recovery_codes

    def paused(user):
        pause()
        return real(user)

    monkeypatch.setattr(mfa_service, "generate_recovery_codes", paused)
    return pause


def test_login_that_read_mfa_off_finishes_before_enabling_revokes_sessions(
    auth_client, user_factory, signing_key, mfa_settings, monkeypatch
):
    user = user_factory(username="test_mfa_race_login_first")
    caller = AuthToken.objects.create(user=user)
    enrollment, secret = start_enrollment(user)
    body = signed_body(auth_client, user.username, signing_key, "login")
    pause = Pause()
    real = mfa_service.is_mfa_enabled

    def paused(checked_user):
        enabled = real(checked_user)
        pause()
        return enabled

    monkeypatch.setattr(mfa_service, "is_mfa_enabled", paused)

    with ThreadPoolExecutor(max_workers=2) as pool:
        try:
            login = in_thread(
                pool, lambda: msgpack_post(own_client(auth_client), f"{AUTH_PREFIX}/login/?refreshable=true", body)
            )
            assert pause.reached.wait(WAIT)
            enabling = in_thread(pool, confirm(user, enrollment, secret, caller.key))
            assert blocked_on_a_row_lock(enabling), "enabling MFA did not wait for the login in progress"
        finally:
            pause.released.set()
        login_response = login.result(WAIT)
        enabling.result(WAIT)

    assert login_response.status_code == 200, decode_response(login_response)
    # The password-only session committed first, so enabling MFA revoked it.
    assert list(AuthToken.objects.filter(user=user).values_list("key", flat=True)) == [caller.key]


def test_login_waits_for_enabling_and_then_requires_the_second_factor(
    auth_client, user_factory, signing_key, mfa_settings, monkeypatch
):
    user = user_factory(username="test_mfa_race_enable_first")
    caller = AuthToken.objects.create(user=user)
    enrollment, secret = start_enrollment(user)
    body = signed_body(auth_client, user.username, signing_key, "login")
    pause = pause_confirm_after_its_locks(monkeypatch)

    with ThreadPoolExecutor(max_workers=2) as pool:
        try:
            enabling = in_thread(pool, confirm(user, enrollment, secret, caller.key))
            assert pause.reached.wait(WAIT)
            login = in_thread(
                pool, lambda: msgpack_post(own_client(auth_client), f"{AUTH_PREFIX}/login/?refreshable=true", body)
            )
            assert blocked_on_a_row_lock(login), "login did not wait for MFA to be enabled"
        finally:
            pause.released.set()
        enabling.result(WAIT)
        login_response = login.result(WAIT)

    assert login_response.status_code == 401
    assert decode_response(login_response)["code"] == "mfa_required"
    assert list(AuthToken.objects.filter(user=user).values_list("key", flat=True)) == [caller.key]
    assert MfaPendingLogin.objects.filter(user=user, consumed_at__isnull=True).count() == 1


def test_password_change_without_a_factor_fails_once_mfa_was_enabled(
    auth_client, user_factory, signing_key, mfa_settings, monkeypatch
):
    user = user_factory(username="test_mfa_race_password")
    caller = AuthToken.objects.create(user=user)
    other = AuthToken.objects.create(user=user)
    enrollment, secret = start_enrollment(user)
    old_pubkey = bytes(UserInfo.objects.get(owner=user).loginPubkey)
    new_key = nacl.signing.SigningKey.generate()
    body = signed_body(
        auth_client,
        user.username,
        signing_key,
        "changePassword",
        extra={"loginPubkey": bytes(new_key.verify_key), "encryptedContent": b"\x01" * 64},
    )
    pause = pause_confirm_after_its_locks(monkeypatch)

    with ThreadPoolExecutor(max_workers=2) as pool:
        try:
            enabling = in_thread(pool, confirm(user, enrollment, secret, caller.key))
            assert pause.reached.wait(WAIT)
            change = in_thread(
                pool,
                lambda: msgpack_post(
                    own_client(auth_client),
                    f"{AUTH_PREFIX}/change_password/",
                    body,
                    headers={"Authorization": f"Token {other.key}"},
                ),
            )
            assert blocked_on_a_row_lock(change), "the password change did not wait for MFA to be enabled"
        finally:
            pause.released.set()
        enabling.result(WAIT)
        change_response = change.result(WAIT)

    assert change_response.status_code == 401
    assert decode_response(change_response)["code"] == "mfa_required"
    assert bytes(UserInfo.objects.get(owner=user).loginPubkey) == old_pubkey


def test_login_email_request_without_a_factor_fails_once_mfa_was_enabled(
    settings, tmp_path, user_factory, signing_key, mfa_settings, monkeypatch
):
    client = make_app_client(settings, tmp_path, monkeypatch)
    user = user_factory(username="race-rename@example.com", email="race-rename@example.com")
    caller = AuthToken.objects.create(user=user)
    other = AuthToken.objects.create(user=user)
    enrollment, secret = start_enrollment(user)
    body = msgpack_encode(
        signed_body(
            client, user.username, signing_key, "changeLoginEmail", extra={"newUsername": "race-new@example.com"}
        )
    )
    pause = pause_confirm_after_its_locks(monkeypatch)

    with ThreadPoolExecutor(max_workers=2) as pool:
        try:
            enabling = in_thread(pool, confirm(user, enrollment, secret, caller.key))
            assert pause.reached.wait(WAIT)
            request = in_thread(pool, lambda: post_request(own_client(client), other.key, body))
            assert blocked_on_a_row_lock(request), "the login change did not wait for MFA to be enabled"
        finally:
            pause.released.set()
        enabling.result(WAIT)
        response = request.result(WAIT)

    assert response.status_code == 401
    assert response.json()["code"] == "mfa_required"
    assert not LoginEmailChange.objects.exists()
