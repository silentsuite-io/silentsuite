"""Browser security keys as a second factor. All signature checks belong to webauthn."""

import json
import secrets

import cbor2
import webauthn
from django.conf import settings
from django.db import IntegrityError, transaction
from django.db.models import Q
from django.utils import timezone
from webauthn.helpers.cose import COSEAlgorithmIdentifier
from webauthn.helpers.decode_credential_public_key import decode_credential_public_key
from webauthn.helpers.decoded_public_key_to_cryptography import decoded_public_key_to_cryptography
from webauthn.helpers.structs import (
    AuthenticatorAttachment,
    AuthenticatorSelectionCriteria,
    AuthenticatorTransport,
    CredentialDeviceType,
    PublicKeyCredentialDescriptor,
    ResidentKeyRequirement,
    UserVerificationRequirement,
)

from etebase_server.django.models import MfaSecurityKey, MfaState, sha256_hex
from etebase_server.django.token_auth.models import AuthToken
from etebase_server.myauth.models import get_typed_user_model

from . import mfa_service
from .exceptions import AuthenticationFailed, MfaChallengeExpired, MfaDisabled, MfaInvalidCode, MfaNotEnabled
from .utils import b64decode, b64encode

ALGORITHMS = [COSEAlgorithmIdentifier.ECDSA_SHA_256, COSEAlgorithmIdentifier.EDDSA]
MAX_KEYS = 5


def origin_allowed(request):
    origin = settings.ETEBASE_WEBAUTHN_ORIGIN
    return bool(origin and settings.ETEBASE_WEBAUTHN_RP_ID and request.headers.getlist("origin") == [origin])


def require_origin(request):
    if not origin_allowed(request):
        raise MfaDisabled()
    mfa_service.get_mfa_key()


def active_keys(state):
    # An older writer can cycle TOTP without deleting prior credentials.
    return MfaSecurityKey.objects.filter(user_id=state.user_id, created_at__gte=state.totp_enabled_at)


def descriptors(state):
    return [
        PublicKeyCredentialDescriptor(
            id=bytes(key.credential_id),
            transports=[AuthenticatorTransport(t) for t in key.transports.split()] or None,
        )
        for key in active_keys(state).filter(rp_id=settings.ETEBASE_WEBAUTHN_RP_ID).order_by("pk")
    ]


def key_status(user):
    state = MfaState.objects.filter(user=user, totp_enabled_at__isnull=False).first()
    keys = [
        {
            "keyId": key.pk,
            "name": key.name,
            "createdAt": key.created_at.isoformat(),
            "lastUsedAt": key.last_used_at.isoformat() if key.last_used_at else None,
            "usable": key.rp_id == settings.ETEBASE_WEBAUTHN_RP_ID,
        }
        for key in active_keys(state).order_by("pk")
    ] if state else []
    return {"keys": keys, "canRegister": bool(state and settings.ETEBASE_MFA_ENROLLMENT_ENABLED and len(keys) < MAX_KEYS)}


def lock_session_state(auth):
    """Caller holds the account lock. Recheck the exact access grant after waiting."""
    state = MfaState.objects.select_for_update().filter(user=auth.user, totp_enabled_at__isnull=False).first()
    if not state:
        raise MfaNotEnabled()
    token = AuthToken.objects.select_for_update().filter(user=auth.user, pk=auth.token.pk, key=auth.token.key)
    if not token.filter(Q(expiry__isnull=True) | Q(expiry__gt=timezone.now())).exists():
        raise AuthenticationFailed()
    if not get_typed_user_model().objects.filter(pk=auth.user.pk, is_active=True).exists():
        raise AuthenticationFailed()
    return state


def begin(state, token):
    MfaSecurityKey.objects.filter(user_id=state.user_id, created_at__lt=state.totp_enabled_at).delete()
    if active_keys(state).count() >= MAX_KEYS:
        raise MfaDisabled()
    state.webauthn_handle = state.webauthn_handle or secrets.token_bytes(32)
    state.registration_challenge = secrets.token_bytes(32)
    state.registration_expires_at = timezone.now() + mfa_service.PENDING_LOGIN_TTL
    state.registration_totp_at = state.totp_enabled_at
    state.registration_origin = settings.ETEBASE_WEBAUTHN_ORIGIN
    state.registration_session_hash = sha256_hex(token.key)
    state.save(update_fields=["webauthn_handle", *MfaState.EMPTY_REGISTRATION])
    options = webauthn.generate_registration_options(
        rp_id=settings.ETEBASE_WEBAUTHN_RP_ID,
        rp_name="SilentSuite",
        user_id=bytes(state.webauthn_handle),
        user_name="SilentSuite account",
        challenge=state.registration_challenge,
        supported_pub_key_algs=ALGORITHMS,
        exclude_credentials=descriptors(state),
        authenticator_selection=AuthenticatorSelectionCriteria(
            authenticator_attachment=AuthenticatorAttachment.CROSS_PLATFORM,
            resident_key=ResidentKeyRequirement.DISCOURAGED,
            user_verification=UserVerificationRequirement.DISCOURAGED,
        ),
    )
    return json.loads(webauthn.options_to_json(options))


@transaction.atomic
def options(token):
    pending = mfa_service.get_pending_login(token)
    if not pending:
        raise MfaInvalidCode()
    state, locked = mfa_service.lock_pending(pending)
    allowed = descriptors(state)
    if not allowed:
        return None
    if locked.webauthn_challenge is None:
        locked.webauthn_challenge = secrets.token_bytes(32)
        locked.webauthn_origin = settings.ETEBASE_WEBAUTHN_ORIGIN
        locked.save(update_fields=["webauthn_challenge", "webauthn_origin"])
    elif locked.webauthn_origin != settings.ETEBASE_WEBAUTHN_ORIGIN:
        raise MfaChallengeExpired()
    result = webauthn.generate_authentication_options(
        rp_id=settings.ETEBASE_WEBAUTHN_RP_ID,
        challenge=bytes(locked.webauthn_challenge),
        allow_credentials=allowed,
        user_verification=UserVerificationRequirement.DISCOURAGED,
    )
    return json.loads(webauthn.options_to_json(result))


def decode(value, maximum):
    if not isinstance(value, str) or not 1 <= len(value) <= (maximum * 4 + 2) // 3:
        raise ValueError
    raw = b64decode(value)
    if b64encode(raw) != value:
        raise ValueError
    return raw


def unique_object(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError
    return result


def reject_constant(_):
    raise ValueError


def parse_credential(credential):
    raw_id = decode(credential["rawId"], 1023)
    if credential["id"] != credential["rawId"] or credential["type"] != "public-key":
        raise ValueError
    if credential.get("authenticatorAttachment") not in (None, "cross-platform"):
        raise ValueError
    response = credential["response"]
    client = json.loads(
        decode(response["clientDataJSON"], 4096).decode("utf-8"),
        object_pairs_hook=unique_object, parse_constant=reject_constant,
    )
    if client.get("crossOrigin", False) is not False or "topOrigin" in client:
        raise ValueError
    decode(client["challenge"], 32)
    return raw_id, response


def cbor_map(raw):
    # Reject trailing bytes and alternate encodings before verification.
    value = cbor2.loads(raw, max_depth=8, allow_duplicate_keys=False, allow_indefinite=False)
    if not isinstance(value, dict) or cbor2.dumps(value) != raw:
        raise ValueError
    return value


def check_public_key(raw):
    cose = cbor_map(raw)
    if any(type(n) is not int for n in (*cose, cose[1], cose[3], cose[-1])):
        raise ValueError
    if (cose[1], cose[3], cose[-1]) == (2, -7, 1):
        coordinates = [-2, -3]
    elif (cose[1], cose[3], cose[-1]) == (1, -8, 6):
        coordinates = [-2]
    else:
        raise ValueError
    if set(cose) != {1, 3, -1, *coordinates} or any(
        not isinstance(cose[i], bytes) or len(cose[i]) != 32 for i in coordinates
    ):
        raise ValueError
    decoded_public_key_to_cryptography(decode_credential_public_key(raw))


def single_device(result):
    return result.credential_device_type == CredentialDeviceType.SINGLE_DEVICE and not result.credential_backed_up


def registration_key(state, name, credential):
    name = name.strip()
    if not 1 <= len(name) <= 40 or not name.isprintable():
        raise ValueError
    raw_id, response = parse_credential(credential)
    transports = response.get("transports", [])
    if not isinstance(transports, list) or len(transports) > 5 or len(set(transports)) != len(transports):
        raise ValueError
    if any(t not in ("usb", "nfc", "ble", "hybrid", "smart-card") for t in transports):
        raise ValueError
    attestation = cbor_map(decode(response["attestationObject"], 8192))
    if set(attestation) != {"fmt", "attStmt", "authData"} or attestation["fmt"] != "none" or attestation["attStmt"] != {}:
        raise ValueError
    auth_data = attestation["authData"]
    if not isinstance(auth_data, bytes) or len(auth_data) < 55 or not auth_data[32] & 0x40:
        raise ValueError
    # The verifier re-encodes the embedded COSE map. Bound its original
    # representation too, including any unsolicited extension output.
    if int.from_bytes(auth_data[53:55], "big") != len(raw_id):
        raise ValueError
    payload = auth_data[55 + len(raw_id):]
    cose = cbor2.loads(payload, max_depth=8, allow_duplicate_keys=False, allow_indefinite=False)
    encoded = cbor2.dumps(cose)
    if not payload.startswith(encoded) or len(encoded) > 256:
        raise ValueError
    if auth_data[32] & 0x80:
        cbor_map(payload[len(encoded):])
    elif payload != encoded:
        raise ValueError
    result = webauthn.verify_registration_response(
        credential=credential,
        expected_challenge=bytes(state.registration_challenge),
        expected_rp_id=settings.ETEBASE_WEBAUTHN_RP_ID,
        expected_origin=settings.ETEBASE_WEBAUTHN_ORIGIN,
        supported_pub_key_algs=ALGORITHMS,
    )
    if result.credential_id != raw_id or result.credential_public_key != encoded or not single_device(result):
        raise ValueError
    check_public_key(result.credential_public_key)
    return MfaSecurityKey(
        user_id=state.user_id, name=name, credential_id=raw_id, public_key=result.credential_public_key,
        sign_count=result.sign_count, transports=" ".join(transports), rp_id=settings.ETEBASE_WEBAUTHN_RP_ID,
    )


@transaction.atomic
def finish(auth, name, credential):
    mfa_service.lock_account(auth.user)
    state = lock_session_state(auth)
    if not state.registration_challenge or state.registration_session_hash != sha256_hex(auth.token.key):
        return False
    # Consume even a rejected response. Return failures so this write commits.
    MfaState.objects.filter(pk=state.pk).update(**MfaState.EMPTY_REGISTRATION)
    if (
        not settings.ETEBASE_MFA_ENROLLMENT_ENABLED
        or state.registration_origin != settings.ETEBASE_WEBAUTHN_ORIGIN
        or state.registration_totp_at != state.totp_enabled_at
        or not state.registration_expires_at or state.registration_expires_at <= timezone.now()
        or active_keys(state).count() >= MAX_KEYS
    ):
        return False
    try:
        key = registration_key(state, name, credential)
    except Exception:
        # The parsers can include credential material in their exceptions.
        return False
    try:
        with transaction.atomic():
            key.save(force_insert=True)
    except IntegrityError:
        return False
    mfa_service.invalidate_pending_logins(auth.user)
    return True


def verify_assertion(state, pending, credential, request):
    if not origin_allowed(request) or pending.webauthn_origin != settings.ETEBASE_WEBAUTHN_ORIGIN:
        return False
    if not pending.webauthn_challenge or not state.webauthn_handle:
        return False
    mfa_service.get_mfa_key()
    try:
        raw_id, response = parse_credential(credential)
        if response.get("userHandle") is not None and decode(response["userHandle"], 64) != bytes(state.webauthn_handle):
            return False
        decode(response["signature"], 128)
        auth_data = decode(response["authenticatorData"], 2048)
        if len(auth_data) < 37 or auth_data[32] & 0x40:
            return False
        if auth_data[32] & 0x80:
            cbor_map(auth_data[37:])
        elif len(auth_data) != 37:
            return False
    except Exception:
        return False
    key = active_keys(state).select_for_update().filter(
        credential_id=raw_id, rp_id=settings.ETEBASE_WEBAUTHN_RP_ID
    ).first()
    if not key:
        return False
    try:
        check_public_key(bytes(key.public_key))
        result = webauthn.verify_authentication_response(
            credential=credential,
            expected_challenge=bytes(pending.webauthn_challenge),
            expected_rp_id=settings.ETEBASE_WEBAUTHN_RP_ID,
            expected_origin=settings.ETEBASE_WEBAUTHN_ORIGIN,
            credential_public_key=bytes(key.public_key),
            credential_current_sign_count=key.sign_count,
        )
    except Exception:
        if key.sign_count and int.from_bytes(auth_data[33:37], "big") <= key.sign_count:
            mfa_service.audit("security_key_counter_refused", user=state.user)
        return False
    if not single_device(result):
        return False
    key.sign_count = result.new_sign_count
    key.last_used_at = timezone.now()
    key.save(update_fields=["sign_count", "last_used_at"])
    return True
