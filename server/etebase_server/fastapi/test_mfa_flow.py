"""Integration tests for the MFA login gate, enrollment and step-up flows."""

from __future__ import annotations

import base64
from datetime import timedelta
from io import StringIO

import nacl.signing
import pytest
from django.core.management import call_command
from django.utils import timezone
from fastapi.testclient import TestClient
from starlette.requests import Request

from etebase_server import mfa
from etebase_server.django.models import MfaPendingLogin, MfaRecoveryCode, MfaState
from etebase_server.django.token_auth.models import AuthToken
from etebase_server.fastapi import mfa_service
from etebase_server.fastapi.conftest import (
    AUTH_PREFIX,
    build_signed_response,
    decode_response,
    login_challenge,
    msgpack_post,
)

MFA_KEY = base64.urlsafe_b64encode(b"k" * 32).decode("ascii").rstrip("=")
MFA_KEY_BYTES = b"k" * 32


@pytest.fixture
def mfa_env(settings):
    settings.ETEBASE_MFA_ENCRYPTION_KEY = MFA_KEY
    settings.ETEBASE_MFA_ENROLLMENT_ENABLED = True
    return settings


def _current_code(secret: bytes) -> str:
    return mfa.totp_at(secret, mfa.current_totp_step())


def _wrong_code(secret: bytes) -> str:
    """A code that no step near now accepts, so a wrong-code test cannot pass by chance."""
    step = mfa.current_totp_step()
    accepted = {mfa.totp_at(secret, near) for near in range(step - 3, step + 4)}
    return next(code for code in (f"{n:06d}" for n in range(10**6)) if code not in accepted)


def _enable_mfa(user, *, secret: bytes | None = None, recovery_codes: list[str] | None = None) -> bytes:
    secret = secret or mfa.generate_totp_secret()
    MfaState.objects.create(
        user=user,
        totp_secret=mfa.encrypt_totp_secret(secret, MFA_KEY_BYTES),
        encryption_key_version=1,
        totp_enabled_at=timezone.now(),
        last_accepted_totp_step=mfa.current_totp_step() - 2,
    )
    for code in recovery_codes or []:
        MfaRecoveryCode.objects.create(user=user, code_hash=mfa.recovery_code_hash(code))
    return secret


def _start_login(client, username, signing_key, *, refreshable: bool = False):
    challenge_response, challenge_data = login_challenge(client, username)
    assert challenge_response.status_code == 200, decode_response(challenge_response)
    body = build_signed_response(
        username=username,
        challenge_bytes=challenge_data["challenge"],
        signing_key=signing_key,
        action="login",
    )
    path = f"{AUTH_PREFIX}/login/"
    if refreshable:
        path += "?refreshable=true"
    return msgpack_post(client, path, body)


def _verify(client, mfa_token: str, code: str, method: str = "totp"):
    return msgpack_post(
        client,
        f"{AUTH_PREFIX}/mfa/verify/",
        {"mfaToken": mfa_token, "method": method, "code": code},
    )


def _auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Token {token}"}


def _signed_action(client, *, username, signing_key, action, token, extra=None):
    challenge_response, challenge_data = login_challenge(client, username)
    assert challenge_response.status_code == 200, decode_response(challenge_response)
    payload = build_signed_response(
        username=username,
        challenge_bytes=challenge_data["challenge"],
        signing_key=signing_key,
        action=action,
        extra=extra,
    )
    return msgpack_post(client, f"{AUTH_PREFIX}/mfa/{action.replace('mfa', '').lower()}/", payload, headers=_auth(token))


def _signed_change_password(client, *, username, signing_key, token, extra=None):
    challenge_response, challenge_data = login_challenge(client, username)
    assert challenge_response.status_code == 200, decode_response(challenge_response)
    payload = build_signed_response(
        username=username,
        challenge_bytes=challenge_data["challenge"],
        signing_key=signing_key,
        action="changePassword",
        extra=extra,
    )
    return msgpack_post(client, f"{AUTH_PREFIX}/change_password/", payload, headers=_auth(token))


@pytest.mark.django_db(transaction=True)
class TestMfaLoginGate:
    def test_password_only_login_returns_challenge_and_no_token(self, auth_client, user_factory, signing_key, mfa_env):
        user = user_factory(username="test_mfa_gate")
        codes = mfa.generate_recovery_codes()
        _enable_mfa(user, recovery_codes=codes)

        response = _start_login(auth_client, "test_mfa_gate", signing_key, refreshable=True)
        body = decode_response(response)

        assert response.status_code == 401
        assert body["code"] == "mfa_required"
        assert body["methods"] == ["totp", "recovery"]
        assert body["mfaToken"].startswith("mfa_")
        assert "token" not in body and "refreshToken" not in body
        assert response.headers["cache-control"] == "no-store"
        assert AuthToken.objects.count() == 0
        assert MfaPendingLogin.objects.filter(user=user, consumed_at__isnull=True).count() == 1

    def test_verify_with_totp_issues_requested_token_shape(self, auth_client, user_factory, signing_key, mfa_env):
        user = user_factory(username="test_mfa_verify")
        secret = _enable_mfa(user)

        start = _start_login(auth_client, "test_mfa_verify", signing_key, refreshable=True)
        token = decode_response(start)["mfaToken"]

        response = _verify(auth_client, token, _current_code(secret))
        body = decode_response(response)

        assert response.status_code == 200
        assert body["token"]
        assert body["refreshToken"]
        stored = AuthToken.objects.get(user=user)
        assert stored.key == body["token"]
        assert stored.refresh_digest is not None

    def test_verify_rejects_wrong_code(self, auth_client, user_factory, signing_key, mfa_env):
        user = user_factory(username="test_mfa_wrong")
        secret = _enable_mfa(user)
        start = _start_login(auth_client, "test_mfa_wrong", signing_key)
        token = decode_response(start)["mfaToken"]

        response = _verify(auth_client, token, _wrong_code(secret))

        assert response.status_code == 401
        assert decode_response(response)["code"] == "mfa_invalid_code"
        assert AuthToken.objects.count() == 0

    def test_challenge_is_single_use(self, auth_client, user_factory, signing_key, mfa_env):
        user = user_factory(username="test_mfa_once")
        secret = _enable_mfa(user)
        start = _start_login(auth_client, "test_mfa_once", signing_key)
        token = decode_response(start)["mfaToken"]
        code = _current_code(secret)

        assert _verify(auth_client, token, code).status_code == 200
        repeated = _verify(auth_client, token, code)

        assert repeated.status_code == 401
        assert decode_response(repeated)["code"] == "mfa_challenge_expired"

    def test_attempts_burn_challenge(self, auth_client, user_factory, signing_key, mfa_env):
        user = user_factory(username="test_mfa_attempts")
        secret = _enable_mfa(user)
        start = _start_login(auth_client, "test_mfa_attempts", signing_key)
        token = decode_response(start)["mfaToken"]

        for _ in range(5):
            response = _verify(auth_client, token, _wrong_code(secret))
            assert response.status_code == 401

        final = _verify(auth_client, token, _current_code(secret))
        assert final.status_code == 401
        assert decode_response(final)["code"] in {"mfa_challenge_expired", "mfa_too_many_attempts"}
        assert AuthToken.objects.count() == 0

    def test_totp_replay_across_challenges(self, auth_client, user_factory, signing_key, mfa_env):
        user = user_factory(username="test_mfa_replay")
        secret = _enable_mfa(user)
        code = _current_code(secret)

        first = _start_login(auth_client, "test_mfa_replay", signing_key)
        assert _verify(auth_client, decode_response(first)["mfaToken"], code).status_code == 200

        second = _start_login(auth_client, "test_mfa_replay", signing_key)
        replayed = _verify(auth_client, decode_response(second)["mfaToken"], code)

        assert replayed.status_code == 401
        assert decode_response(replayed)["code"] == "mfa_invalid_code"
        assert AuthToken.objects.count() == 1

    def test_recovery_code_is_single_use(self, auth_client, user_factory, signing_key, mfa_env):
        codes = mfa.generate_recovery_codes()
        user = user_factory(username="test_mfa_recovery")
        _enable_mfa(user, recovery_codes=codes)
        typed = mfa.format_recovery_code(codes[0]).lower()

        first = _start_login(auth_client, "test_mfa_recovery", signing_key)
        response = _verify(auth_client, decode_response(first)["mfaToken"], typed, method="recovery")
        assert response.status_code == 200
        assert MfaRecoveryCode.objects.filter(user=user, consumed_at__isnull=False).count() == 1

        second = _start_login(auth_client, "test_mfa_recovery", signing_key)
        reused = _verify(auth_client, decode_response(second)["mfaToken"], typed, method="recovery")

        assert reused.status_code == 401
        assert decode_response(reused)["code"] == "mfa_invalid_code"

    def test_enrollment_flag_off_does_not_bypass_enforcement(self, auth_client, user_factory, signing_key, mfa_env):
        mfa_env.ETEBASE_MFA_ENROLLMENT_ENABLED = False
        user = user_factory(username="test_mfa_flag")
        _enable_mfa(user)

        response = _start_login(auth_client, "test_mfa_flag", signing_key)

        assert response.status_code == 401
        assert decode_response(response)["code"] == "mfa_required"

    def test_missing_key_fails_closed(self, auth_client, user_factory, signing_key, mfa_env):
        mfa_env.ETEBASE_MFA_ENCRYPTION_KEY = None
        user = user_factory(username="test_mfa_nokey")
        _enable_mfa(user)

        response = _start_login(auth_client, "test_mfa_nokey", signing_key)

        assert response.status_code == 503
        assert decode_response(response)["code"] == "mfa_unavailable"

    def test_expired_challenge_rejected(self, auth_client, user_factory, signing_key, mfa_env):
        user = user_factory(username="test_mfa_expired")
        secret = _enable_mfa(user)
        start = _start_login(auth_client, "test_mfa_expired", signing_key)
        token = decode_response(start)["mfaToken"]
        MfaPendingLogin.objects.filter(user=user).update(expires_at=timezone.now() - timedelta(seconds=1))

        response = _verify(auth_client, token, _current_code(secret))

        assert response.status_code == 401
        assert decode_response(response)["code"] == "mfa_challenge_expired"

    def test_inactive_user_cannot_complete(self, auth_client, user_factory, signing_key, mfa_env):
        user = user_factory(username="test_mfa_inactive")
        secret = _enable_mfa(user)
        start = _start_login(auth_client, "test_mfa_inactive", signing_key)
        token = decode_response(start)["mfaToken"]
        type(user).objects.filter(pk=user.pk).update(is_active=False)

        response = _verify(auth_client, token, _current_code(secret))

        assert response.status_code == 401
        assert decode_response(response)["code"] == "mfa_challenge_expired"


@pytest.mark.django_db(transaction=True)
class TestMfaEnrollment:
    def test_enroll_confirm_and_revoke_other_sessions(self, auth_client, user_factory, signing_key, mfa_env):
        user = user_factory(username="test_mfa_enroll")
        login = _start_login(auth_client, "test_mfa_enroll", signing_key)
        token = decode_response(login)["token"]
        other = AuthToken.objects.create(user=user)

        start = _signed_action(
            auth_client,
            username="test_mfa_enroll",
            signing_key=signing_key,
            action="mfaEnroll",
            token=token,
        )
        body = decode_response(start)
        assert start.status_code == 200, body
        assert body["enrollmentToken"]
        assert body["provisioningUri"].startswith("otpauth://totp/")
        secret = base64.b32decode(body["secret"] + "=" * (-len(body["secret"]) % 8))

        confirm = msgpack_post(
            auth_client,
            f"{AUTH_PREFIX}/mfa/confirm/",
            {"enrollmentToken": body["enrollmentToken"], "code": _current_code(secret)},
            headers=_auth(token),
        )
        confirmed = decode_response(confirm)
        assert confirm.status_code == 200, confirmed
        assert len(confirmed["recoveryCodes"]) == 10
        assert all(len(code) == 19 and code.count("-") == 3 for code in confirmed["recoveryCodes"])

        status = auth_client.get(
            f"{AUTH_PREFIX}/mfa/status/",
            headers={**_auth(token), "Accept": "application/msgpack"},
        )
        status_body = decode_response(status)
        assert status.status_code == 200
        assert status_body["enabled"] is True
        assert status_body["methods"] == ["totp", "recovery"]
        assert status_body["recoveryCodesRemaining"] == 10

        assert AuthToken.objects.filter(pk=other.pk).exists() is False
        assert AuthToken.objects.filter(key=token).exists() is True

        next_login = _start_login(auth_client, "test_mfa_enroll", signing_key)
        assert next_login.status_code == 401
        assert decode_response(next_login)["code"] == "mfa_required"

    def test_enroll_requires_password_signature(self, auth_client, user_factory, signing_key, mfa_env):
        user_factory(username="test_mfa_enroll_sig")
        login = _start_login(auth_client, "test_mfa_enroll_sig", signing_key)
        token = decode_response(login)["token"]

        challenge_response, challenge_data = login_challenge(auth_client, "test_mfa_enroll_sig")
        payload = build_signed_response(
            username="test_mfa_enroll_sig",
            challenge_bytes=challenge_data["challenge"],
            signing_key=nacl.signing.SigningKey.generate(),
            action="mfaEnroll",
        )
        response = msgpack_post(auth_client, f"{AUTH_PREFIX}/mfa/enroll/", payload, headers=_auth(token))

        assert response.status_code == 401
        assert decode_response(response)["code"] == "login_bad_signature"

    def test_confirm_with_wrong_enrollment_token(self, auth_client, user_factory, signing_key, mfa_env):
        user = user_factory(username="test_mfa_confirm_bad")
        login = _start_login(auth_client, "test_mfa_confirm_bad", signing_key)
        token = decode_response(login)["token"]
        start = _signed_action(
            auth_client,
            username="test_mfa_confirm_bad",
            signing_key=signing_key,
            action="mfaEnroll",
            token=token,
        )
        secret = base64.b32decode(decode_response(start)["secret"] + "=" * (-len(decode_response(start)["secret"]) % 8))

        response = msgpack_post(
            auth_client,
            f"{AUTH_PREFIX}/mfa/confirm/",
            {"enrollmentToken": "not-the-token", "code": _current_code(secret)},
            headers=_auth(token),
        )

        assert response.status_code == 401
        assert decode_response(response)["code"] == "mfa_invalid_code"
        assert MfaState.objects.get(user=user).totp_enabled_at is None

    def test_stale_enrollment_expires(self, auth_client, user_factory, signing_key, mfa_env):
        user = user_factory(username="test_mfa_enroll_stale")
        login = _start_login(auth_client, "test_mfa_enroll_stale", signing_key)
        token = decode_response(login)["token"]
        start = _signed_action(
            auth_client,
            username="test_mfa_enroll_stale",
            signing_key=signing_key,
            action="mfaEnroll",
            token=token,
        )
        body = decode_response(start)
        secret = base64.b32decode(body["secret"] + "=" * (-len(body["secret"]) % 8))
        MfaState.objects.filter(user=user).update(totp_pending_expires_at=timezone.now() - timedelta(seconds=1))

        response = msgpack_post(
            auth_client,
            f"{AUTH_PREFIX}/mfa/confirm/",
            {"enrollmentToken": body["enrollmentToken"], "code": _current_code(secret)},
            headers=_auth(token),
        )

        assert response.status_code == 400
        assert decode_response(response)["code"] == "mfa_enrollment_expired"


@pytest.mark.django_db(transaction=True)
class TestMfaStepUp:
    def _session(self, client, username, signing_key, secret):
        start = _start_login(client, username, signing_key, refreshable=True)
        verified = _verify(client, decode_response(start)["mfaToken"], _current_code(secret))
        body = decode_response(verified)
        assert verified.status_code == 200, body
        return body["token"], body["refreshToken"]

    def test_disable_requires_factor_and_revokes_sessions(self, auth_client, user_factory, signing_key, mfa_env):
        codes = mfa.generate_recovery_codes()
        user = user_factory(username="test_mfa_disable")
        secret = _enable_mfa(user, recovery_codes=codes)
        token, _ = self._session(auth_client, "test_mfa_disable", signing_key, secret)
        other = AuthToken.objects.create(user=user)

        missing = _signed_action(
            auth_client,
            username="test_mfa_disable",
            signing_key=signing_key,
            action="mfaDisable",
            token=token,
        )
        assert missing.status_code == 401
        assert decode_response(missing)["code"] == "mfa_required"

        bad = _signed_action(
            auth_client,
            username="test_mfa_disable",
            signing_key=signing_key,
            action="mfaDisable",
            token=token,
            extra={"mfaMethod": "totp", "mfaCode": _wrong_code(secret)},
        )
        assert bad.status_code == 401
        assert decode_response(bad)["code"] == "mfa_invalid_code"

        disabled = _signed_action(
            auth_client,
            username="test_mfa_disable",
            signing_key=signing_key,
            action="mfaDisable",
            token=token,
            extra={"mfaMethod": "recovery", "mfaCode": codes[0]},
        )
        assert disabled.status_code == 204
        assert AuthToken.objects.filter(pk=other.pk).exists() is False
        assert AuthToken.objects.filter(key=token).exists() is True
        assert MfaState.objects.get(user=user).totp_enabled_at is None

        plain = _start_login(auth_client, "test_mfa_disable", signing_key)
        assert plain.status_code == 200
        assert decode_response(plain)["token"]

    def test_regenerate_requires_factor(self, auth_client, user_factory, signing_key, mfa_env):
        codes = mfa.generate_recovery_codes()
        user = user_factory(username="test_mfa_regen")
        secret = _enable_mfa(user, recovery_codes=codes)
        token, _ = self._session(auth_client, "test_mfa_regen", signing_key, secret)

        response = _signed_action(
            auth_client,
            username="test_mfa_regen",
            signing_key=signing_key,
            action="mfaRegenerate",
            token=token,
            extra={"mfaMethod": "recovery", "mfaCode": codes[0]},
        )
        body = decode_response(response)

        assert response.status_code == 200
        assert len(body["recoveryCodes"]) == 10
        assert codes[0] not in body["recoveryCodes"]

        reused = _start_login(auth_client, "test_mfa_regen", signing_key)
        reused_response = _verify(
            auth_client, decode_response(reused)["mfaToken"], codes[1], method="recovery"
        )
        assert reused_response.status_code == 401

    def test_change_password_requires_factor(self, auth_client, user_factory, signing_key, mfa_env):
        user = user_factory(username="test_mfa_password")
        secret = _enable_mfa(user)
        token, _ = self._session(auth_client, "test_mfa_password", signing_key, secret)

        missing = _signed_change_password(
            auth_client,
            username="test_mfa_password",
            signing_key=signing_key,
            token=token,
            extra={"loginPubkey": bytes(signing_key.verify_key), "encryptedContent": b"\x00" * 64},
        )

        assert missing.status_code == 401
        assert decode_response(missing)["code"] == "mfa_required"

    def test_change_password_cancels_pending_logins(self, auth_client, user_factory, signing_key, mfa_env):
        codes = mfa.generate_recovery_codes()
        user = user_factory(username="test_mfa_pw_pending")
        secret = _enable_mfa(user, recovery_codes=codes)
        token, _ = self._session(auth_client, "test_mfa_pw_pending", signing_key, secret)
        pending = decode_response(_start_login(auth_client, "test_mfa_pw_pending", signing_key))["mfaToken"]

        changed = _signed_change_password(
            auth_client,
            username="test_mfa_pw_pending",
            signing_key=signing_key,
            token=token,
            extra={
                "loginPubkey": bytes(signing_key.verify_key),
                "encryptedContent": b"\x00" * 64,
                "mfaMethod": "recovery",
                "mfaCode": codes[0],
            },
        )
        assert changed.status_code == 204, decode_response(changed)
        # Make a fresh TOTP acceptable again, so only the cancellation can refuse it.
        MfaState.objects.filter(user=user).update(last_accepted_totp_step=mfa.current_totp_step() - 2)

        late = _verify(auth_client, pending, _current_code(secret))

        assert late.status_code == 401
        assert decode_response(late)["code"] == "mfa_challenge_expired"
        assert list(AuthToken.objects.filter(user=user).values_list("key", flat=True)) == [token]

    def test_refresh_token_revoked_by_enrollment(self, auth_client, user_factory, signing_key, mfa_env):
        user_factory(username="test_mfa_refresh")
        login = _start_login(auth_client, "test_mfa_refresh", signing_key, refreshable=True)
        token = decode_response(login)["token"]
        refresh = decode_response(login)["refreshToken"]

        start = _signed_action(
            auth_client,
            username="test_mfa_refresh",
            signing_key=signing_key,
            action="mfaEnroll",
            token=token,
        )
        body = decode_response(start)
        secret = base64.b32decode(body["secret"] + "=" * (-len(body["secret"]) % 8))
        confirm = msgpack_post(
            auth_client,
            f"{AUTH_PREFIX}/mfa/confirm/",
            {"enrollmentToken": body["enrollmentToken"], "code": _current_code(secret)},
            headers=_auth(token),
        )
        assert confirm.status_code == 200, decode_response(confirm)

        response = auth_client.post(
            f"{AUTH_PREFIX}/refresh_session/",
            headers={"Authorization": f"Refresh {refresh}"},
        )

        assert response.status_code == 401


def test_lockout_delay_grows_and_caps():
    assert [mfa_service.lockout_delay(n) for n in range(5)] == [None] * 5
    assert mfa_service.lockout_delay(5) == timedelta(minutes=1)
    assert mfa_service.lockout_delay(6) == timedelta(minutes=2)
    assert mfa_service.lockout_delay(15) == timedelta(minutes=1024)
    assert mfa_service.lockout_delay(16) == timedelta(hours=24)
    assert mfa_service.lockout_delay(10**6) == timedelta(hours=24)


@pytest.mark.django_db(transaction=True)
class TestMfaLockout:
    def test_consecutive_failures_lock_the_account_until_it_expires(
        self, auth_client, user_factory, signing_key, mfa_env
    ):
        user = user_factory(username="test_mfa_lockout")
        secret = _enable_mfa(user)
        first = decode_response(_start_login(auth_client, "test_mfa_lockout", signing_key))["mfaToken"]
        second = decode_response(_start_login(auth_client, "test_mfa_lockout", signing_key))["mfaToken"]

        # Four failures on one challenge leave it usable; the fifth, on another
        # challenge, locks the whole account.
        for _ in range(4):
            assert decode_response(_verify(auth_client, first, _wrong_code(secret)))["code"] == "mfa_invalid_code"
        assert decode_response(_verify(auth_client, second, _wrong_code(secret)))["code"] == "mfa_invalid_code"
        state = MfaState.objects.get(user=user)
        assert state.failed_attempts == 5
        assert state.locked_until is not None

        locked = _verify(auth_client, first, _current_code(secret))
        assert locked.status_code == 429
        assert decode_response(locked)["code"] == "mfa_too_many_attempts"
        assert 1 <= int(locked.headers["retry-after"]) <= 61
        assert AuthToken.objects.count() == 0

        MfaState.objects.filter(user=user).update(locked_until=timezone.now() - timedelta(seconds=1))
        accepted = _verify(auth_client, first, _current_code(secret))
        assert accepted.status_code == 200, decode_response(accepted)
        state.refresh_from_db()
        assert state.failed_attempts == 0
        assert state.locked_until is None

    def test_failure_after_an_expired_lock_locks_for_longer(self, auth_client, user_factory, signing_key, mfa_env):
        user = user_factory(username="test_mfa_backoff")
        secret = _enable_mfa(user)
        MfaState.objects.filter(user=user).update(failed_attempts=5, locked_until=timezone.now() - timedelta(seconds=1))
        token = decode_response(_start_login(auth_client, "test_mfa_backoff", signing_key))["mfaToken"]

        assert decode_response(_verify(auth_client, token, _wrong_code(secret)))["code"] == "mfa_invalid_code"

        state = MfaState.objects.get(user=user)
        assert state.failed_attempts == 6
        assert state.locked_until > timezone.now() + timedelta(seconds=110)

    def test_step_up_failures_share_the_account_lockout(self, auth_client, user_factory, signing_key, mfa_env):
        codes = mfa.generate_recovery_codes()
        user = user_factory(username="test_mfa_lock_step")
        secret = _enable_mfa(user, recovery_codes=codes)
        token = AuthToken.objects.create(user=user).key

        for _ in range(5):
            bad = _signed_action(
                auth_client,
                username="test_mfa_lock_step",
                signing_key=signing_key,
                action="mfaRegenerate",
                token=token,
                extra={"mfaMethod": "totp", "mfaCode": _wrong_code(secret)},
            )
            assert bad.status_code == 401
            assert decode_response(bad)["code"] == "mfa_invalid_code"

        locked = _signed_action(
            auth_client,
            username="test_mfa_lock_step",
            signing_key=signing_key,
            action="mfaRegenerate",
            token=token,
            extra={"mfaMethod": "recovery", "mfaCode": codes[0]},
        )
        assert locked.status_code == 429
        assert decode_response(locked)["code"] == "mfa_too_many_attempts"
        assert MfaRecoveryCode.objects.filter(user=user, consumed_at__isnull=True).count() == len(codes)

        start = _start_login(auth_client, "test_mfa_lock_step", signing_key)
        login = _verify(auth_client, decode_response(start)["mfaToken"], _current_code(secret))
        assert login.status_code == 429

    def test_unknown_challenge_tokens_do_not_count(self, auth_client, user_factory, mfa_env):
        user = user_factory(username="test_mfa_lock_anon")
        _enable_mfa(user)

        for _ in range(10):
            assert _verify(auth_client, "mfa_" + "x" * 43, "000000").status_code == 401

        state = MfaState.objects.get(user=user)
        assert state.failed_attempts == 0
        assert state.locked_until is None


@pytest.mark.django_db(transaction=True)
def test_cleanup_deletes_only_mfa_state_without_a_decision(user_factory):
    empty = user_factory(username="test_mfa_clean_empty")
    enrolling = user_factory(username="test_mfa_clean_enrolling")
    with_codes = user_factory(username="test_mfa_clean_codes")
    MfaState.objects.create(user=empty)
    MfaState.objects.create(
        user=enrolling,
        totp_secret=b"ciphertext",
        totp_pending_expires_at=timezone.now() + timedelta(minutes=5),
    )
    MfaState.objects.create(user=with_codes)
    MfaRecoveryCode.objects.create(user=with_codes, code_hash=mfa.recovery_code_hash(mfa.generate_recovery_code()))

    call_command("cleanup_mfa", stdout=StringIO())

    assert set(MfaState.objects.values_list("user_id", flat=True)) == {enrolling.pk, with_codes.pk}


def test_client_ip_ignores_client_supplied_forwarded_for(settings):
    settings.ETEBASE_BEHIND_PROXY = True
    request = Request(
        {
            "type": "http",
            "headers": [(b"x-forwarded-for", b"203.0.113.9, 198.51.100.7")],
            "client": ("198.51.100.7", 4321),
        }
    )

    assert mfa_service.client_ip(request) == "198.51.100.7"


@pytest.mark.django_db(transaction=True)
def test_recent_network_requires_completed_mfa(auth_app, user_factory, signing_key, mfa_env, monkeypatch):
    secret = _enable_mfa(user_factory(username="mfa_recent"))
    client = TestClient(auth_app, client=("2001:db8::1", 1234))
    monkeypatch.setattr(mfa_service, "LOGIN_ACCOUNT_LIMIT", 1)
    start = _start_login(client, "mfa_recent", signing_key)
    token = decode_response(start)["mfaToken"]
    assert _start_login(client, "mfa_recent", signing_key).status_code == 429
    assert _verify(client, token, _current_code(secret)).status_code == 200
    sibling = TestClient(auth_app, client=("2001:db8::2", 1234))
    assert decode_response(_start_login(sibling, "mfa_recent", signing_key))["code"] == "mfa_required"
    assert _start_login(TestClient(auth_app, client=("2001:db8:0:1::1", 1234)), "mfa_recent", signing_key).status_code == 429


def test_mfa_source_network():
    def digest(peer):
        return mfa_service.ip_digest(Request({"type": "http", "client": (peer, 1234)}))

    assert digest("2001:db8::1") == digest("2001:db8::2")
    assert digest("2001:db8::1") != digest("2001:db8:0:1::1")
    assert digest("::ffff:192.0.2.1") == digest("192.0.2.1")
    assert digest("testclient") is not None
