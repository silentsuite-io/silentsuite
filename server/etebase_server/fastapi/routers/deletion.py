"""Two-party hosted erasure. Only Billing can commit an existing signed reservation."""

import hmac
import os
import secrets
from datetime import timedelta
from typing import Literal
from uuid import UUID

import msgpack
from django.db import IntegrityError, transaction
from django.db.models import Q
from django.utils import timezone
from fastapi import APIRouter, Depends, Header, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import Field

from etebase_server.django import app_settings, models
from etebase_server.django.token_auth.models import AuthToken
from etebase_server.myauth.models import get_typed_user_model

from .. import hosted, mfa_service
from ..db_hack import django_db_cleanup_decorator
from ..dependencies import AuthData, get_auth_data
from ..exceptions import (
    CustomHttpException,
    MfaInvalidCode,
    MfaNotEnabled,
    MfaStepUpRequired,
    MfaTooManyAttempts,
    MfaUnavailable,
)
from ..request_limits import BoundedBodyRoute
from ..utils import BaseModel, canonical_login_email, claim_names, msgpack_decode
from .authentication import Authentication, MfaStepUpFields, validate_login_request
from .billing_link import destination_taken, raw_request_body, require_machine_key, step_up_error

router = APIRouter(route_class=BoundedBodyRoute)
User = get_typed_user_model()
Operation = models.DeletionOperation
TTL = timedelta(minutes=10)


class Binding(BaseModel):
    operationId: UUID
    billingId: UUID
    epoch: int = Field(strict=True, ge=0)
    id: int = Field(strict=True, gt=0)
    loginVersion: int | None = Field(default=None, strict=True, ge=0)
    username: str | None = None
    deletionProof: str | None = Field(default=None, min_length=43, max_length=43)


class SignedDeletion(MfaStepUpFields):
    username: str
    challenge: bytes
    host: str
    action: Literal["deleteAccount"]
    operationId: UUID


def admission():
    if not hosted.enabled() or os.environ.get("ETEBASE_HOSTED_ERASURE") != "1" or app_settings.CHUNK_PATH_FUNC:
        raise HTTPException(503, "Unavailable")


def require(ok):
    if not ok:
        raise HTTPException(409, "Invalid deletion request")


def snapshot(principal):
    require(models.HostedAccount.objects.select_for_update().filter(pk=principal).first())
    info = models.UserInfo.objects.select_for_update().filter(pk=principal).first()
    require(info)
    user = User.objects.filter(pk=principal, is_active=True).first()
    require(user and canonical_login_email(user.username) == user.username and not destination_taken(user.username, user))
    user.userinfo = info
    changes = models.LoginEmailChange
    require(not changes.objects.filter(user=user).filter(
        Q(status__in=changes.OPEN_STATUSES, expires_at__gt=timezone.now())
        | Q(status=changes.COMMITTED, acknowledged_at=None)
    ).exists())
    # Exclude counters changed by a successful step-up, include the factor generation itself.
    factor = models.MfaState.objects.select_for_update().filter(user=user).values_list(
        "totp_enabled_at", "totp_secret", "enrollment_token_hash", "registration_challenge"
    ).first()
    keys = models.MfaSecurityKey.objects.filter(user=user).order_by("pk").values_list("pk", flat=True)
    codes = models.MfaRecoveryCode.objects.filter(user=user).order_by("pk").values_list("batch_id", flat=True)
    material = (user.username, info.login_version, bytes(info.loginPubkey), bytes(info.salt), bytes(info.encryptedContent),
                tuple(bytes(v) if isinstance(v, memoryview) else v for v in factor) if factor else None,
                list(keys), list(codes))
    return user, models.sha256_hex(repr(material))


def fresh(row):
    require(row.state == "pending" and row.created_at > timezone.now() - TTL)
    user, fingerprint = snapshot(row.principal)
    require(fingerprint == row.fingerprint and row.created_at > timezone.now() - TTL)
    return user


@router.post("/authorize/")
@django_db_cleanup_decorator
def authorize(request: Request, body: bytes = Depends(raw_request_body), auth: AuthData = Depends(get_auth_data)):
    admission()
    if mfa_service.login_rate_limit(request, "delete", f"user:{auth.user.pk}"):
        raise HTTPException(429, "Too many attempts")
    try:
        data = Authentication(**msgpack_decode(body))
        signed = SignedDeletion(**msgpack_decode(data.response))
    except (msgpack.UnpackException, KeyError, ValueError, TypeError, CustomHttpException):
        raise HTTPException(401, "Invalid signature") from None
    try:
        with transaction.atomic():
            row = Operation.objects.select_for_update().filter(pk=signed.operationId, principal=auth.user.pk).first()
            require(row and not row.challenge_hash)
            user = fresh(row)
            require(signed.username == user.username and AuthToken.objects.filter(
                pk=auth.token.pk, key=auth.token.key, user=user, generation=auth.token.generation
            ).filter(Q(expiry=None) | Q(expiry__gt=timezone.now())).exists())
            try:
                validate_login_request(signed, data, user, "deleteAccount", request.headers.get("host", ""))
            except (CustomHttpException, ValueError, TypeError):
                raise HTTPException(401, "Invalid signature") from None
            if mfa_service.is_mfa_enabled(user):
                try:
                    mfa_service.consume_step_up_factor(
                        user, signed.mfaMethod, signed.mfaCode, scope="mfa_deletion", request=request
                    )
                except (MfaStepUpRequired, MfaInvalidCode, MfaTooManyAttempts, MfaUnavailable, MfaNotEnabled) as exc:
                    # Return inside atomic so failed attempts and lockout counters commit.
                    return step_up_error(exc)
            proof = secrets.token_urlsafe(32)
            row.challenge_hash = models.sha256_hex(signed.challenge)
            row.proof_hash = models.sha256_hex(proof)
            row.save(update_fields=["challenge_hash", "proof_hash"])
    except IntegrityError:
        raise HTTPException(409, "Challenge already used") from None
    return JSONResponse({"deletionProof": proof}, headers={"Cache-Control": "no-store"})


def begin(payload, row):
    admission()
    if row:
        user = fresh(row)
        require(user.username == payload.username)
        return row
    user, fingerprint = snapshot(payload.id)
    require(user.username == payload.username)
    pending = Operation.objects.filter(principal=user.pk, state="pending")
    if pending.filter(created_at__gt=timezone.now() - TTL).count() >= 5:
        raise HTTPException(429, "Too many attempts")
    return Operation.objects.create(
        operation_id=payload.operationId, billing_id=payload.billingId, principal=user.pk,
        epoch=payload.epoch, login_version=user.userinfo.login_version, fingerprint=fingerprint,
    )


def transition(action, payload):
    row = Operation.objects.select_for_update().filter(pk=payload.operationId).first()
    if row:
        require((row.billing_id, row.epoch, row.principal) == (payload.billingId, payload.epoch, payload.id))
    if action == "begin":
        row = begin(payload, row)
        return dict(state=row.state, username=payload.username, loginVersion=row.login_version)
    require(payload.loginVersion is not None)
    if not row and action in ("ack", "abort"):
        return dict(state="acknowledged" if action == "ack" else "aborted")
    require(row and row.login_version == payload.loginVersion)
    if action == "abort":
        require(row.state in ("pending", "reserved"))
        if row.state == "reserved":
            holds = models.HeldUsername.objects.filter(operation=row)
            claim_names(holds.values_list("name", flat=True))
            require(User.objects.select_for_update().filter(
                pk=row.principal, is_active=False, username__in=holds.filter(user_id=None).values("name"),
                userinfo__login_version=row.login_version,
            ).exists())
            holds.filter(user_id=None).delete()
            holds.update(operation=None)
        reserved = row.state == "reserved"
        row.delete()
        if reserved:
            require(User.objects.filter(pk=row.principal, is_active=False).update(is_active=True) == 1)
            # A recipient may have listed while the owner's shares were hidden.
            # Publish each restored share on its own cursor, including on first sync.
            shares = models.CollectionMember.objects.filter(collection__owner_id=row.principal).exclude(
                user_id=row.principal
            )
            for member in shares.only("pk").order_by("pk").iterator(chunk_size=250):
                member.stoken = models.Stoken.objects.create()
                member.save(update_fields=["stoken"])
        return dict(state="aborted")
    if action == "ack":
        require(row.state == "erased")
        holds = models.HeldUsername.objects.filter(operation=row)
        claim_names(holds.values_list("name", flat=True))
        holds.delete()
        row.delete()
        return dict(state="acknowledged")
    if action == "reserve":
        admission()
        require(row.proof_hash and payload.deletionProof and hmac.compare_digest(
            row.proof_hash, models.sha256_hex(payload.deletionProof)
        ))
        if row.state == "pending":
            user = fresh(row)
            former = models.HeldUsername.objects.filter(user=user)
            claim_names([user.username, *former.values_list("name", flat=True)])
            require(User.objects.select_for_update().filter(pk=user.pk, username=user.username, is_active=True).exists())
            require(not former.filter(operation__isnull=False).exists())
            former.update(operation=row)
            models.HeldUsername.objects.create(name=user.username, operation=row)
            # Publish the reservation first so the DAV deactivation triggers preserve data.
            row.state = "reserved"
            row.save(update_fields=["state"])
            require(User.objects.filter(pk=user.pk, is_active=True).update(is_active=False) == 1)
    elif action == "accept":
        require(row.state in ("reserved", "accepted", "erasing", "erased"))
        if row.state == "reserved":
            row.state = "accepted"
            row.proof_hash = row.challenge_hash = None
            row.fingerprint = ""
            row.save()
    return dict(state=row.state)


@router.post("/{action}/")
@django_db_cleanup_decorator
def machine(
    action: Literal["begin", "reserve", "status", "accept", "abort", "advance", "ack"],
    payload: Binding,
    x_etebase_billing_key: str | None = Header(default=None),
):
    require_machine_key(x_etebase_billing_key)

    try:
        if action == "advance":
            from ..erasure import advance

            result = advance(payload)
        else:
            context = models.stoken_write_transaction if action in ("reserve", "abort") else transaction.atomic
            with context():
                result = transition(action, payload)
    except IntegrityError:
        raise HTTPException(409, "Conflicting operation") from None
    except (OSError, NotImplementedError):
        raise HTTPException(503, "Storage unavailable") from None
    return {**payload.model_dump(exclude={"username", "deletionProof"}), **result}
