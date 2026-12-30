import hmac
import logging
import secrets
import typing as t
from datetime import datetime

import msgpack
import nacl
import nacl.encoding
import nacl.hash
import nacl.secret
import nacl.signing
from django.conf import settings
from django.contrib.auth import user_logged_in, user_logged_out
from django.core import exceptions as django_exceptions
from django.db import OperationalError, transaction
from django.db.models import Exists, F, OuterRef, Q
from django.utils import timezone
from django.utils.functional import cached_property
from fastapi import APIRouter, Depends, Request, status
from fastapi.responses import JSONResponse
from pydantic import StrictInt
from typing_extensions import Literal

from etebase_server.cloud_backup.models import BackupConfig
from etebase_server.django import app_settings, models
from etebase_server.django.models import (
    HeldUsername,
    LoginEmailChange,
    SignupPass,
    UserInfo,
    sha256_hex,
)
from etebase_server.django.signals import user_signed_up
from etebase_server.django.token_auth.models import REFRESH_GRACE_PERIOD, AuthToken, generate_key, get_default_expiry
from etebase_server.django.utils import SIGNUP_DISABLED, CallbackContext, create_user, create_user_blocked, get_user_queryset
from etebase_server.myauth.models import UserType, get_typed_user_model

from .. import hosted, mfa_service, webauthn_service
from ..db_hack import django_db_cleanup_decorator
from ..dependencies import AuthData, get_auth_data, get_authenticated_user, token_scheme
from ..exceptions import (
    AuthenticationFailed,
    HttpError,
    MfaAlreadyEnabled,
    MfaChallengeExpired,
    MfaDisabled,
    MfaInvalidCode,
    MfaRequired,
    MfaStepUpRequired,
    MfaTooManyAttempts,
    transform_validation_error,
)
from ..msgpack import AuthMsgpackRoute, MsgpackResponse
from ..utils import (
    BaseModel,
    claim_names,
    get_user_by_username_or_email,
    identity_snapshot,
    msgpack_decode,
    msgpack_encode,
    normalize_login_name,
    permission_responses,
)
from .owner import owner_mode_enabled, signup_grant_valid

User = get_typed_user_model()
authentication_router = APIRouter(route_class=AuthMsgpackRoute)
logger = logging.getLogger("etebase_server.fastapi.authentication")
REFRESH_TOKEN_BYTES = 32
SESSION_RESPONSE_HEADERS = {"Cache-Control": "no-store"}


class LoginChallengeIn(BaseModel):
    username: str


class LoginChallengeOut(BaseModel):
    salt: bytes
    challenge: bytes
    version: int


class LoginResponse(BaseModel):
    username: str
    challenge: bytes
    host: str
    action: Literal[
        "login", "changePassword", "changeLoginEmail", "mfaEnroll", "mfaDisable", "mfaRegenerate",
        "mfaWebauthnRegister", "mfaWebauthnRemove", "cloudBackupConnect",
    ]


class UserOut(BaseModel):
    username: str
    email: str
    pubkey: bytes
    encryptedContent: bytes

    @classmethod
    def from_orm(cls: t.Type["UserOut"], obj: UserType) -> "UserOut":
        return cls(
            username=obj.username,
            email=obj.email,
            pubkey=bytes(obj.userinfo.pubkey),
            encryptedContent=bytes(obj.userinfo.encryptedContent),
        )


class LoginOut(BaseModel):
    token: str
    user: UserOut

    @classmethod
    def from_orm(cls: t.Type["LoginOut"], obj: UserType, *, refreshable: bool = False) -> "LoginOut":
        user = UserOut.from_orm(obj)
        if refreshable:
            refresh_token = secrets.token_urlsafe(REFRESH_TOKEN_BYTES)
            token = AuthToken.objects.create(user=obj, refresh_digest=sha256_hex(refresh_token)).key
            return RefreshableLoginOut(token=token, user=user, refreshToken=refresh_token)
        return cls(token=AuthToken.objects.create(user=obj).key, user=user)


class RefreshableLoginOut(LoginOut):
    refreshToken: str


class RefreshOut(BaseModel):
    token: str
    refreshToken: str


def _refreshable_sessions(authorization: str, user_queryset):
    parts = authorization.split()
    # The 32-byte secret is encoded as 43 unpadded base64url characters.
    if len(parts) != 2 or parts[0].lower() != "refresh" or len(parts[1]) != 43 or not parts[1].isascii():
        raise AuthenticationFailed(detail="Invalid refresh token.")
    return AuthToken.objects.filter(
        Exists(user_queryset.filter(pk=OuterRef("user_id"), is_active=True)),
        refresh_digest=sha256_hex(parts[1]),
        expiry__gt=timezone.now() - REFRESH_GRACE_PERIOD,
    )


class Authentication(BaseModel):
    class Config:
        ignored_types = (cached_property,)

    response: bytes
    signature: bytes


class Login(Authentication):
    @cached_property
    def response_data(self) -> LoginResponse:
        try:
            return LoginResponse(**msgpack_decode(self.response))
        except (msgpack.UnpackException, ValueError, TypeError):
            # Pydantic validation errors are ValueErrors too.
            raise HttpError("invalid_response", "Invalid authentication response.") from None


class MfaStepUpFields(BaseModel):
    """Optional step-up fields carried inside a signed request.

    When MFA is enabled the server requires both; old clients fail closed
    because they never populate them.
    """

    mfaMethod: t.Optional[Literal["totp", "recovery"]] = None
    mfaCode: t.Optional[str] = None


class ChangePasswordResponse(LoginResponse, MfaStepUpFields):
    loginPubkey: bytes
    encryptedContent: bytes


class ChangePassword(Authentication):
    @cached_property
    def response_data(self) -> ChangePasswordResponse:
        try:
            return ChangePasswordResponse(**msgpack_decode(self.response))
        except (msgpack.UnpackException, ValueError, TypeError):
            raise HttpError("invalid_response", "Invalid authentication response.") from None


class ChangeLoginEmailResponse(LoginResponse, MfaStepUpFields):
    newUsername: str


class ChangeLoginEmail(Authentication):
    @cached_property
    def response_data(self) -> ChangeLoginEmailResponse:
        try:
            return ChangeLoginEmailResponse(**msgpack_decode(self.response))
        except (msgpack.UnpackException, ValueError, TypeError):
            raise HttpError("invalid_response", "Invalid authentication response.") from None


class MfaActionResponse(LoginResponse, MfaStepUpFields):
    keyId: StrictInt | None = None


class MfaSignedRequest(Authentication):
    @cached_property
    def response_data(self) -> MfaActionResponse:
        try:
            return MfaActionResponse(**msgpack_decode(self.response))
        except (msgpack.UnpackException, ValueError, TypeError):
            raise HttpError("invalid_response", "Invalid authentication response.") from None


class MfaTokenIn(BaseModel):
    mfaToken: str


class MfaVerifyIn(MfaTokenIn):
    method: Literal["totp", "recovery", "webauthn"]
    code: str | None = None
    assertion: t.Any = None


class KeyFinishIn(BaseModel):
    name: t.Any = None
    credential: t.Any = None


class MfaConfirmIn(BaseModel):
    enrollmentToken: str
    code: str


class MfaEnrollOut(BaseModel):
    secret: str
    provisioningUri: str
    enrollmentToken: str


class MfaRecoveryCodesOut(BaseModel):
    recoveryCodes: t.List[str]


class MfaStatusOut(BaseModel):
    enabled: bool
    methods: t.List[str]
    recoveryCodesRemaining: int
    enrollmentAvailable: bool


class UserSignup(BaseModel):
    username: str
    email: str


class SignupIn(BaseModel):
    user: UserSignup
    salt: bytes
    loginPubkey: bytes
    pubkey: bytes
    encryptedContent: bytes


# Outside the signed database key range, but representable as a MessagePack uint64.
SYNTHETIC_ID = 1 << 63


@django_db_cleanup_decorator
def get_login_user(request: Request, challenge: LoginChallengeIn, action: str) -> UserType:
    name = normalize_login_name(challenge.username)
    user_queryset = get_user_queryset(User.objects.all(), CallbackContext(request.path_params))
    try:
        user = get_user_by_username_or_email(user_queryset, name)
    except User.DoesNotExist:
        user = None
    if user is None or not hasattr(user, "userinfo"):
        # An unsaved user follows the same challenge and proof validation path.
        salt = hmac.digest(settings.SECRET_KEY.encode(), b"login-salt:" + name.encode(), "sha256")
        user = User(id=SYNTHETIC_ID)
        user.userinfo = UserInfo(salt=salt, loginPubkey=bytes(32))
        account = "name:" + name
    else:
        account = f"user:{user.pk}"

    wait = mfa_service.login_rate_limit(request, action, account)
    if wait:
        error = HttpError("rate_limited", "Too many sign-in attempts. Try again later.", status.HTTP_429_TOO_MANY_REQUESTS)
        error.headers = {"Cache-Control": "no-store", "Retry-After": str(wait)}
        raise error
    return user


def get_encryption_key(salt: bytes):
    key = nacl.hash.blake2b(settings.SECRET_KEY.encode(), encoder=nacl.encoding.RawEncoder)
    return nacl.hash.blake2b(
        b"",
        key=key,
        salt=salt[: nacl.hash.BLAKE2B_SALTBYTES],
        person=b"etebase-auth",
        encoder=nacl.encoding.RawEncoder,
    )


def save_changed_password(data: ChangePassword, user: UserType):
    response_data = data.response_data
    user_info: UserInfo = user.userinfo
    user_info.loginPubkey = response_data.loginPubkey
    user_info.encryptedContent = response_data.encryptedContent
    user_info.save()


def validate_login_request(
    validated_data: LoginResponse,
    challenge_sent_to_user: Authentication,
    user: UserType,
    expected_action: str,
    host_from_request: str,
):
    enc_key = get_encryption_key(bytes(user.userinfo.salt))
    box = nacl.secret.SecretBox(enc_key)
    try:
        challenge_data = msgpack_decode(box.decrypt(validated_data.challenge))
    except nacl.exceptions.CryptoError:
        raise HttpError("invalid_challenge", "Invalid challenge data.", status.HTTP_400_BAD_REQUEST)
    now = int(datetime.now().timestamp())
    if validated_data.action != expected_action:
        raise HttpError("wrong_action", f'Expected "{expected_action}" but got something else')
    elif now - challenge_data["timestamp"] > app_settings.CHALLENGE_VALID_SECONDS:
        raise HttpError("challenge_expired", "Login challenge has expired")
    elif challenge_data["userId"] != user.id:
        raise HttpError("wrong_user", "This challenge is for the wrong user")
    elif not settings.DEBUG and validated_data.host.split(":", 1)[0] != host_from_request.split(":", 1)[0]:
        raise HttpError(
            "wrong_host", f'Found wrong host name. Got: "{validated_data.host}" expected: "{host_from_request}"'
        )
    verify_key = nacl.signing.VerifyKey(bytes(user.userinfo.loginPubkey), encoder=nacl.encoding.RawEncoder)
    try:
        verify_key.verify(challenge_sent_to_user.response, challenge_sent_to_user.signature)
    except nacl.exceptions.BadSignatureError:
        raise HttpError("login_bad_signature", "Wrong password for user.", status.HTTP_401_UNAUTHORIZED)
    except ValueError:
        # nacl raises ValueError for a signature of the wrong length.
        raise HttpError("invalid_signature", "Invalid signature.", status.HTTP_401_UNAUTHORIZED)


@authentication_router.get("/is_etebase/")
async def is_etebase():
    pass


def challenge_payload(user_id: int) -> bytes:
    # packb normally chooses the shortest integer width. Use uint64 so encrypted
    # challenges have the same size and existing decoders still get an integer.
    return (b"\x82" + msgpack_encode("timestamp") + msgpack_encode(int(datetime.now().timestamp()))
            + msgpack_encode("userId") + b"\xcf" + user_id.to_bytes(8, "big"))


@authentication_router.post("/login_challenge/", response_model=LoginChallengeOut)
def login_challenge(request: Request, data: LoginChallengeIn):
    user = get_login_user(request, data, "challenge")
    salt = bytes(user.userinfo.salt)
    box = nacl.secret.SecretBox(get_encryption_key(salt))
    challenge = bytes(box.encrypt(challenge_payload(user.id), encoder=nacl.encoding.RawEncoder))
    return MsgpackResponse(LoginChallengeOut(salt=salt, challenge=challenge, version=user.userinfo.version))


@authentication_router.post("/login/", response_model=RefreshableLoginOut | LoginOut)
def login(data: Login, request: Request, refreshable: bool = False):
    user = get_login_user(request, LoginChallengeIn(username=data.response_data.username), "login")
    host = request.headers.get("Host")
    # Reject bad proofs without queuing unauthenticated traffic on the row lock.
    validate_login_request(data.response_data, data, user, "login", host)
    if user.id == SYNTHETIC_ID:
        raise HttpError("login_bad_signature", "Wrong password for user.", status.HTTP_401_UNAUTHORIZED)
    mfa_token = None
    ret = None
    with transaction.atomic():
        # Password changes take the same lock. Replace get_login_user's cached
        # reverse relation before checking again and issuing a token.
        user.userinfo = UserInfo.objects.select_for_update().get(owner=user)
        validate_login_request(data.response_data, data, user, "login", host)
        if not User.objects.filter(pk=user.pk, is_active=True).exists():
            raise AuthenticationFailed(detail="User inactive or deleted.")
        if mfa_service.is_mfa_enabled(user):
            # Fail before handing out a continuation if the server cannot
            # decrypt the factor later.  This is the fail-closed boundary.
            mfa_service.get_mfa_key()
            mfa_token, _ = mfa_service.create_pending_login(user, refreshable=refreshable)
        else:
            ret = LoginOut.from_orm(user, refreshable=refreshable)
            mfa_service.remember_login(request, user)
    if mfa_token is not None:
        # The transaction above committed the short-lived challenge; raising
        # here must not roll it back.
        raise MfaRequired(mfa_token, mfa_service.active_methods(user))
    user_logged_in.send(sender=user.__class__, request=None, user=user)
    return MsgpackResponse(ret, headers=SESSION_RESPONSE_HEADERS)


def _validate_mfa_signed_proof(data: MfaSignedRequest, request: Request, user: UserType, action: str) -> None:
    """Lock the login material and verify the password-derived signature."""
    host = request.headers.get("Host")
    with transaction.atomic():
        user.userinfo = UserInfo.objects.select_for_update().get(owner=user)
        validate_login_request(data.response_data, data, user, action, host)


@authentication_router.post("/mfa/verify/", response_model=RefreshableLoginOut | LoginOut)
def mfa_verify(data: MfaVerifyIn, request: Request):
    ip_hash = mfa_service.ip_digest(request)
    retry_after = mfa_service.check_rate_limit("mfa_verify", user=None, ip_hash=ip_hash)
    if retry_after:
        raise MfaTooManyAttempts(retry_after)
    pending = mfa_service.get_pending_login(data.mfaToken)
    if pending is None:
        raise MfaInvalidCode()
    user = pending.user
    mfa_service.pending_login_result(pending)
    if not User.objects.filter(pk=user.pk, is_active=True).exists() or not mfa_service.is_mfa_enabled(user):
        mfa_service.consume_pending_login(pending)
        raise MfaChallengeExpired()
    ret = None
    with transaction.atomic():
        # Lock the account's MFA state first, then the challenge, so the
        # account lockout and the challenge's attempt cap hold under parallel
        # requests.  A failure is recorded here and committed with this
        # transaction; the error is raised only after it commits.
        state, locked = mfa_service.lock_pending(pending)
        if data.method == "webauthn":
            valid = "code" not in data.model_fields_set and webauthn_service.verify_assertion(
                state, locked, data.assertion, request
            )
        else:
            valid = data.code is not None and "assertion" not in data.model_fields_set and mfa_service.verify_factor(
                state, data.method, data.code
            )
        if mfa_service.record_factor_result(state, valid, scope="mfa_verify", ip_hash=ip_hash):
            mfa_service.consume_pending_login(locked)
            ret = LoginOut.from_orm(user, refreshable=locked.refreshable)
            mfa_service.remember_login(request, user)
        else:
            mfa_service.record_pending_failure(locked)
    if ret is None:
        raise MfaInvalidCode()
    mfa_service.audit("login_verified", user=user, request=request, method=data.method)
    user_logged_in.send(sender=user.__class__, request=None, user=user)
    return MsgpackResponse(ret, headers=SESSION_RESPONSE_HEADERS)


@authentication_router.post("/mfa/webauthn/options/")
def key_options(data: MfaTokenIn, request: Request):
    webauthn_service.require_origin(request)
    ip_hash = mfa_service.ip_digest(request)
    wait = mfa_service.check_rate_limit("mfa_key_options", user=None, ip_hash=ip_hash)
    if wait:
        raise MfaTooManyAttempts(wait)
    mfa_service.record_rate_limit_event("mfa_key_options", user=None, ip_hash=ip_hash)
    return MsgpackResponse({"publicKey": webauthn_service.options(data.mfaToken)})


@authentication_router.post("/mfa/webauthn/status/")
def key_status(request: Request, user: UserType = Depends(get_authenticated_user)):
    webauthn_service.require_origin(request)
    return MsgpackResponse(webauthn_service.key_status(user))


def _key_action(data: MfaSignedRequest, request: Request, auth: AuthData, *, remove: bool):
    webauthn_service.require_origin(request)
    if not remove and not settings.ETEBASE_MFA_ENROLLMENT_ENABLED:
        raise MfaDisabled()
    user = auth.user
    action = "mfaWebauthnRemove" if remove else "mfaWebauthnRegister"
    _validate_mfa_signed_proof(data, request, user, action)
    proof = data.response_data
    if remove and (proof.keyId is None or not 1 <= proof.keyId <= 2147483647):
        raise MfaInvalidCode()
    # Commit the code separately, even if the session or credentials change.
    mfa_service.consume_step_up_factor(
        user, proof.mfaMethod, proof.mfaCode, scope="mfa_key_remove" if remove else "mfa_key_register", request=request
    )
    with transaction.atomic():
        _validate_mfa_signed_proof(data, request, user, action)
        state = webauthn_service.lock_session_state(auth)
        if not remove:
            return MsgpackResponse({"publicKey": webauthn_service.begin(state, auth.token)})
        deleted, _ = webauthn_service.active_keys(state).filter(pk=proof.keyId).delete()
        if not deleted:
            raise MfaInvalidCode()
        mfa_service.invalidate_pending_logins(user)
        mfa_service.revoke_other_sessions(user, keep_key=auth.token.key, clear_keep_refresh=True)
    mfa_service.audit("security_key_removed", user=user)
    return MsgpackResponse(status_code=204)


@authentication_router.post("/mfa/webauthn/register/begin/")
def key_begin(data: MfaSignedRequest, request: Request, auth_data: AuthData = Depends(get_auth_data)):
    return _key_action(data, request, auth_data, remove=False)


@authentication_router.post("/mfa/webauthn/register/finish/", status_code=204)
def key_finish(data: KeyFinishIn, request: Request, auth_data: AuthData = Depends(get_auth_data)):
    webauthn_service.require_origin(request)
    if not webauthn_service.finish(auth_data, data.name, data.credential):
        raise MfaInvalidCode()
    mfa_service.audit("security_key_added", user=auth_data.user)


@authentication_router.post("/mfa/webauthn/remove/", status_code=204)
def key_remove(data: MfaSignedRequest, request: Request, auth_data: AuthData = Depends(get_auth_data)):
    return _key_action(data, request, auth_data, remove=True)


@authentication_router.get("/mfa/status/", response_model=MfaStatusOut)
def mfa_status(user: UserType = Depends(get_authenticated_user)):
    enabled = mfa_service.is_mfa_enabled(user)
    return MsgpackResponse(
        MfaStatusOut(
            enabled=enabled,
            methods=mfa_service.active_methods(user),
            recoveryCodesRemaining=mfa_service.recovery_codes_remaining(user),
            enrollmentAvailable=settings.ETEBASE_MFA_ENROLLMENT_ENABLED and not enabled,
        ),
        headers=SESSION_RESPONSE_HEADERS,
    )


@authentication_router.post("/mfa/enroll/", response_model=MfaEnrollOut)
def mfa_enroll(data: MfaSignedRequest, request: Request, auth_data: AuthData = Depends(get_auth_data)):
    if not settings.ETEBASE_MFA_ENROLLMENT_ENABLED:
        raise MfaDisabled()
    user = auth_data.user
    _validate_mfa_signed_proof(data, request, user, "mfaEnroll")
    if mfa_service.is_mfa_enabled(user):
        raise MfaAlreadyEnabled()
    token, secret, uri = mfa_service.start_totp_enrollment(user)
    mfa_service.audit("enrollment_started", user=user, request=request)
    return MsgpackResponse(
        MfaEnrollOut(secret=secret, provisioningUri=uri, enrollmentToken=token),
        headers=SESSION_RESPONSE_HEADERS,
    )


@authentication_router.post("/mfa/confirm/", response_model=MfaRecoveryCodesOut)
def mfa_confirm(data: MfaConfirmIn, request: Request, auth_data: AuthData = Depends(get_auth_data)):
    if not settings.ETEBASE_MFA_ENROLLMENT_ENABLED:
        raise MfaDisabled()
    user = auth_data.user
    ip_hash = mfa_service.ip_digest(request)
    retry_after = mfa_service.check_rate_limit("mfa_enroll_confirm", user=user, ip_hash=ip_hash)
    if retry_after:
        raise MfaTooManyAttempts(retry_after)
    try:
        codes = mfa_service.confirm_totp_enrollment(user, data.enrollmentToken, data.code, keep_key=auth_data.token.key)
    except MfaInvalidCode:
        mfa_service.record_rate_limit_event("mfa_enroll_confirm", user=user, ip_hash=ip_hash)
        raise
    mfa_service.audit("enabled", user=user, request=request)
    return MsgpackResponse(
        MfaRecoveryCodesOut(recoveryCodes=mfa_service.format_recovery_codes(codes)),
        headers=SESSION_RESPONSE_HEADERS,
    )


@authentication_router.post("/mfa/disable/", status_code=status.HTTP_204_NO_CONTENT, responses=permission_responses)
def mfa_disable(data: MfaSignedRequest, request: Request, auth_data: AuthData = Depends(get_auth_data)):
    # Disabling must stay possible even when new enrollment is disabled.
    user = auth_data.user
    _validate_mfa_signed_proof(data, request, user, "mfaDisable")
    mfa_service.consume_step_up_factor(
        user,
        data.response_data.mfaMethod,
        data.response_data.mfaCode,
        scope="mfa_disable",
        request=request,
    )
    mfa_service.disable_mfa(user, keep_key=auth_data.token.key)
    mfa_service.audit("disabled", user=user, request=request)


@authentication_router.post("/mfa/regenerate/", response_model=MfaRecoveryCodesOut)
def mfa_regenerate(data: MfaSignedRequest, request: Request, auth_data: AuthData = Depends(get_auth_data)):
    user = auth_data.user
    _validate_mfa_signed_proof(data, request, user, "mfaRegenerate")
    mfa_service.consume_step_up_factor(
        user,
        data.response_data.mfaMethod,
        data.response_data.mfaCode,
        scope="mfa_regenerate",
        request=request,
    )
    codes = mfa_service.regenerate_recovery_codes(user, keep_key=auth_data.token.key)
    mfa_service.audit("recovery_regenerated", user=user, request=request)
    return MsgpackResponse(
        MfaRecoveryCodesOut(recoveryCodes=mfa_service.format_recovery_codes(codes)),
        headers=SESSION_RESPONSE_HEADERS,
    )


@authentication_router.post("/refresh_session/", response_model=RefreshOut, responses=permission_responses)
def refresh_session(request: Request, authorization: str = Depends(token_scheme)):
    user_queryset = get_user_queryset(User.objects.all(), CallbackContext(request.path_params))
    sessions = _refreshable_sessions(authorization, user_queryset)
    access_token = generate_key()
    refresh_token = secrets.token_urlsafe(REFRESH_TOKEN_BYTES)
    with transaction.atomic():
        if hosted.enabled():
            # A refresh waiting behind a reservation must recheck the account
            # in a fresh statement, even if it already matched the old grant.
            principal = sessions.values_list("user_id", flat=True).first()
            if not principal or not UserInfo.objects.select_for_update().filter(pk=principal).exists():
                raise AuthenticationFailed(detail="Invalid refresh token.")
        # A single conditional update consumes the grant and keeps the row's
        # identity stable for logout and administrative revocation.
        if not sessions.update(
            key=access_token,
            expiry=get_default_expiry(),
            refresh_digest=sha256_hex(refresh_token),
            generation=F("generation") + 1,
        ):
            raise AuthenticationFailed(detail="Invalid refresh token.")
    return MsgpackResponse(RefreshOut(token=access_token, refreshToken=refresh_token), headers=SESSION_RESPONSE_HEADERS)


@authentication_router.post("/logout/", status_code=status.HTTP_204_NO_CONTENT, responses=permission_responses)
def logout(authorization: str = Depends(token_scheme)):
    parts = authorization.split(maxsplit=1)
    if parts and parts[0].lower() == "refresh":
        # Users excluded from renewal can still revoke their session.
        token = _refreshable_sessions(authorization, User.objects.all()).select_related("user").first()
        if token is None:
            raise AuthenticationFailed(detail="Invalid refresh token.")
        auth_data = AuthData(token.user, token)
    else:
        auth_data = get_auth_data(authorization)
    auth_data.token.delete()
    user_logged_out.send(sender=auth_data.user.__class__, request=None, user=auth_data.user)


@authentication_router.post("/change_password/", status_code=status.HTTP_204_NO_CONTENT, responses=permission_responses)
def change_password(data: ChangePassword, request: Request, auth_data: AuthData = Depends(get_auth_data)):
    user = auth_data.user
    host = request.headers.get("Host")
    # Reject bad proofs and factors without queuing unauthenticated traffic on
    # the row lock.  The factor is checked before the password transaction so
    # its replay counter and rate-limit event survive a later failure.
    validate_login_request(data.response_data, data, user, "changePassword", host)
    factor_consumed = mfa_service.is_mfa_enabled(user)
    if factor_consumed:
        mfa_service.consume_step_up_factor(
            user,
            data.response_data.mfaMethod,
            data.response_data.mfaCode,
            scope="mfa_change_password",
            request=request,
        )
    with transaction.atomic():
        user.userinfo = UserInfo.objects.select_for_update().get(owner=user)
        if not User.objects.filter(pk=user.pk, is_active=True).exists():
            raise AuthenticationFailed(detail="User inactive or deleted.")
        validate_login_request(data.response_data, data, user, "changePassword", host)
        # Enabling MFA takes the same lock. If it committed after the check
        # above, this request carried no factor: fail closed.
        if not factor_consumed and mfa_service.is_mfa_enabled(user):
            raise MfaStepUpRequired(mfa_service.active_methods(user))
        save_changed_password(data, user)
        # A login started with the old password must not complete after this.
        mfa_service.invalidate_pending_logins(user)
        sessions = AuthToken.objects.filter(user=user)
        caller = auth_data.token
        # Disable renewal before deleting other sessions. If renewal won the row lock,
        # the caller's key has changed and that row must be deleted too.
        sessions.filter(pk=caller.pk, key=caller.key, refresh_digest__isnull=False).update(refresh_digest=None)
        sessions.exclude(pk=caller.pk, key=caller.key).delete()
        # A login change signed with the old credentials must not commit after a password change.
        LoginEmailChange.objects.filter(user=user, status__in=LoginEmailChange.OPEN_STATUSES).update(
            status=LoginEmailChange.SUPERSEDED, ended_at=timezone.now()
        )
        # Older backups open with the old password only, so make a new one now. A connection that waits for
        # the user (no next run) keeps waiting.
        BackupConfig.objects.filter(user=user, next_run_at__isnull=False).update(next_run_at=timezone.now())


@authentication_router.get("/whoami/", responses=permission_responses)
def whoami(user: UserType = Depends(get_authenticated_user)):
    """The caller's current identity `{id, username, loginVersion}` from one consistent read (JSON)."""
    return JSONResponse(identity_snapshot(user.pk))


@authentication_router.post("/dashboard_url/", responses=permission_responses)
def dashboard_url(request: Request, user: UserType = Depends(get_authenticated_user)):
    get_dashboard_url = app_settings.DASHBOARD_URL_FUNC
    if get_dashboard_url is None:
        raise HttpError("not_supported", "This server doesn't have a user dashboard.")

    ret = {
        "url": get_dashboard_url(CallbackContext(request.path_params, user=user)),
    }
    return MsgpackResponse(ret)


REGISTRATION_TOKEN_HEADER = "x-silentsuite-registration-token"


def check_registration_token(request: Request, username: str):
    """Require the owner registration token header for every signup when configured.

    Only the request header is accepted: never a query parameter, forwarded identity,
    or the bootstrap token. The supplied value is never logged or echoed. In owner mode
    only a valid signed owner grant for this username and Host is accepted."""
    if owner_mode_enabled():
        valid = signup_grant_valid(request, username)
    else:
        registration_token = settings.ETEBASE_REGISTRATION_TOKEN
        if not registration_token:
            return
        supplied = request.headers.getlist(REGISTRATION_TOKEN_HEADER)
        supplied_token = supplied[0] if len(supplied) == 1 else ""
        matches = hmac.compare_digest(registration_token.encode("utf-8"), supplied_token.encode("utf-8"))
        valid = bool(supplied_token) and matches
    if not valid:
        raise HttpError(
            "registration_token_required",
            "A valid registration token is required to create an account on this server.",
            status.HTTP_403_FORBIDDEN,
        )


def signup_identity_taken(user_queryset, user_data: UserSignup) -> bool:
    """Whether the new username or email already identifies another user.

    Logins and invitations look a name containing '@' up by username or by email,
    so a new account must not reuse another user's username, nor turn an existing
    email or username into an ambiguous lookup (all compared case-insensitively).
    Both values are normalized the way create_user stores them (NFKC and lower
    case for the username), so look-alike characters can't slip past the check.
    """
    username = User.normalize_username(user_data.username)
    email = User.objects.normalize_email(user_data.email)
    taken = Q(**{User.USERNAME_FIELD: username})
    if "@" in username:
        taken |= Q(**{User.EMAIL_FIELD + "__iexact": username})
    if email:
        taken |= Q(**{User.USERNAME_FIELD + "__iexact": email}) | Q(**{User.EMAIL_FIELD + "__iexact": email})
    if user_queryset.filter(taken).exists():
        return True
    # Checked after the users: a rename that commits in between is then seen by one of the two
    # reads (the old name is either still a username or already held).
    held_names = {normalize_login_name(username)} | ({normalize_login_name(email)} if email else set())
    return HeldUsername.objects.filter(name__in=held_names).exists()


def refuse_taken_identity(user_queryset, user_data: UserSignup) -> None:
    if signup_identity_taken(user_queryset, user_data):
        raise HttpError("user_exists", "User already exists", status_code=status.HTTP_409_CONFLICT)


def refuse_hosted_signup(reason: str) -> t.NoReturn:
    # The reason code only, never the pass or the address. WARNING so it shows without a logging setup.
    logger.warning("hosted signup refused: reason=%s", reason)
    raise HttpError(
        "registration_token_required",
        "A valid registration token is required to create an account on this server.",
        status.HTTP_403_FORBIDDEN,
    )


def supplied_signup_pass(request: Request) -> str:
    """Hosted pass mode: the one signup pass header, or refuse."""
    supplied = request.headers.getlist(REGISTRATION_TOKEN_HEADER)
    if not supplied or supplied == [""]:
        refuse_hosted_signup("missing")
    if len(supplied) != 1:
        refuse_hosted_signup("invalid")
    return supplied[0]


def consume_signup_pass(signup_pass: str, user_data: UserSignup, user_queryset) -> bool:
    """Use up a live pass issued for exactly this username and email, inside the signup transaction.

    The raw values must already be the canonical address the pass was issued for, so the stored
    username and email are both that address. A later refusal in the transaction rolls this back.
    """
    digest = sha256_hex(signup_pass)
    now = timezone.now()
    if user_data.username == user_data.email:
        claimed = SignupPass.objects.filter(
            pass_hash=digest, email=user_data.username, consumed_at__isnull=True, expires_at__gt=now
        ).update(consumed_at=now)
        if claimed == 1:
            # The update holds this exact pass until signup commits. Other passes can differ.
            return SignupPass.objects.get(pass_hash=digest).legacy
    row = SignupPass.objects.filter(pass_hash=digest).first()
    if row is None:
        refuse_hosted_signup("invalid")
    if row.email != user_data.username or user_data.username != user_data.email:
        refuse_hosted_signup("mismatch")
    if row.consumed_at is not None:
        # A repeat of a signup that already succeeded still learns that the account exists.
        refuse_taken_identity(user_queryset, user_data)
        refuse_hosted_signup("consumed")
    refuse_hosted_signup("expired")


def signup_save(data: SignupIn, request: Request) -> UserType:
    user_data = data.user
    signup_pass = None
    if settings.ETEBASE_HOSTED_SIGNUP_PASS_REQUIRED:
        signup_pass = supplied_signup_pass(request)
    else:
        check_registration_token(request, user_data.username)
    try:
        return _signup_save_atomic(data, request, signup_pass)
    except OperationalError:
        # SQLite: a concurrent writer claimed the database between our checks and our insert.
        raise HttpError(
            "try_again", "The server is busy. Please try again.", status.HTTP_503_SERVICE_UNAVAILABLE
        ) from None


def _signup_save_atomic(data: SignupIn, request: Request, signup_pass: t.Optional[str] = None) -> UserType:
    user_data = data.user
    with transaction.atomic():
        bootstrap_token = settings.ETEBASE_BOOTSTRAP_ADMIN_TOKEN
        if bootstrap_token and not models.UserInfo.objects.exists():
            supplied_token = request.query_params.get("bootstrap_token", "")
            if not hmac.compare_digest(bootstrap_token.encode("utf-8"), supplied_token.encode("utf-8")):
                raise HttpError(
                    "bootstrap_token_required",
                    "A valid bootstrap token is required for the first account on this server.",
                    status.HTTP_403_FORBIDDEN,
                )

        if app_settings.CREATE_USER_FUNC is create_user_blocked:
            raise HttpError("signup_disabled", SIGNUP_DISABLED, status.HTTP_403_FORBIDDEN)

        # Serializes against renames and other signups claiming the same names (PostgreSQL). Lock the
        # values create_user stores (normalized username, normalized and trimmed email), so a signup
        # and a rename claiming the same stored address always take the same lock.
        claim_names([User.normalize_username(user_data.username), User.objects.normalize_email(user_data.email)])
        user_queryset = get_user_queryset(User.objects.all(), CallbackContext(request.path_params))
        # The pass comes before the account check: only the holder of a pass for this address is told
        # that the account exists. That refusal rolls the pass back, so it stays usable.
        legacy = True if signup_pass is None else consume_signup_pass(signup_pass, user_data, user_queryset)
        refuse_taken_identity(user_queryset, user_data)
        if not legacy and not hosted.enabled():
            raise hosted.unavailable()

        # Create the user and save the casing the user chose as the first name
        try:
            instance = create_user(
                CallbackContext(request.path_params),
                **user_data.dict(),
                password=None,
                first_name=user_data.username,
            )
            instance.full_clean()
        except HttpError as e:
            raise e
        except django_exceptions.ValidationError as e:
            transform_validation_error("user", e)
        except django_exceptions.PermissionDenied as e:
            raise HttpError("signup_disabled", str(e), status.HTTP_403_FORBIDDEN) from None
        except OperationalError:
            raise
        except Exception:
            logger.error("Unexpected signup error while creating user")
            raise HttpError("generic", "An error occurred during signup. Please try again.")

        models.UserInfo.objects.create(**data.dict(exclude={"user"}), owner=instance)
        # With the hosted plan integration on, a user without an access marker is refused (503). The
        # marker is written here, with the account, so a signup that never reaches Billing still has
        # one. Billing will only accept a matching policy when provisioning finishes.
        if hosted.enabled():
            models.HostedAccount.objects.create(user=instance, legacy=legacy)
    return instance


@authentication_router.post("/signup/", response_model=LoginOut, status_code=status.HTTP_201_CREATED)
def signup(data: SignupIn, request: Request):
    user = signup_save(data, request)
    ret = LoginOut.from_orm(user)
    user_signed_up.send(sender=user.__class__, request=None, user=user)
    return MsgpackResponse(ret)
