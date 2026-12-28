"""The settings API of automatic backups. It stores a sealed login and never contacts the user's cloud."""

import hashlib
import hmac
import logging
import re
import typing as t

import msgpack
from django.conf import settings
from django.db import transaction
from django.utils.functional import cached_property
from fastapi import APIRouter, Depends, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import Response
from pydantic import ConfigDict, Field, ValidationError
from starlette.exceptions import HTTPException

from etebase_server.django.models import UserInfo
from etebase_server.fastapi import mfa_service
from etebase_server.fastapi.dependencies import get_authenticated_user
from etebase_server.fastapi.exceptions import HttpError, MfaStepUpRequired
from etebase_server.fastapi.msgpack import AuthMsgpackRoute, MsgpackResponse
from etebase_server.fastapi.routers.authentication import (
    Authentication,
    LoginResponse,
    MfaStepUpFields,
    validate_login_request,
)
from etebase_server.fastapi.utils import BaseModel, msgpack_decode
from etebase_server.myauth.models import UserType

from . import control
from .webdav import CloudError, WebDav

NO_STORE = {"Cache-Control": "no-store"}
ACTION = "cloudBackupConnect"
logger = logging.getLogger("etebase_server.cloud_backup")


def _unavailable():
    return HttpError("unavailable", "Automatic backups are not available.", 404)


class BackupRoute(AuthMsgpackRoute):
    """Errors with a fixed text. Rejected input and exception texts can hold the login to the user's cloud."""

    def get_route_handler(self) -> t.Callable:
        handler = super().get_route_handler()

        async def private(request: Request):
            try:
                if not control.available():
                    raise _unavailable()
                response = await handler(request)
            except RequestValidationError:
                content = {"code": "invalid_request", "detail": "Invalid request."}
                return MsgpackResponse(content, status_code=422, headers=NO_STORE)
            except HTTPException as error:
                error.headers = {**(error.headers or {}), **NO_STORE}
                raise
            except Exception:
                logger.error("cloud_backup=api_error")
                content = {"code": "temporarily_unavailable", "detail": "Try again later."}
                return MsgpackResponse(content, status_code=503, headers=NO_STORE)
            response.headers.update(NO_STORE)
            return response

        return private


router = APIRouter(route_class=BackupRoute)


def backup_user(user: UserType = Depends(get_authenticated_user)) -> UserType:
    if not control.offered(user):
        raise _unavailable()
    return user


class WebDavTarget(BaseModel):
    # Nothing is filled in or converted: the client signed exactly these values.
    model_config = ConfigDict(extra="forbid", strict=True)

    kind: t.Literal["webdav"]
    url: str
    username: str
    password: str
    nextcloud: bool


class GoogleTarget(BaseModel):
    """What Google gave the browser. The worker exchanges it for the permission, which this server never sees."""

    model_config = ConfigDict(extra="forbid", strict=True)

    kind: t.Literal["gdrive"]
    code: str
    codeVerifier: str


class ConnectResponse(LoginResponse, MfaStepUpFields):
    target: bytes


Interval = t.Literal[control.INTERVALS]
Keep = t.Annotated[int, Field(ge=1, le=control.MAX_KEEP)]


class Connect(Authentication):
    target: t.Dict[str, t.Any]
    intervalDays: Interval = control.DEFAULT_INTERVAL_DAYS
    keep: Keep = control.DEFAULT_KEEP

    @cached_property
    def response_data(self) -> ConnectResponse:
        try:
            return ConnectResponse(**msgpack_decode(self.response))
        except (msgpack.UnpackException, ValueError, TypeError):
            raise HttpError("invalid_response", "Invalid authentication response.") from None


class Change(BaseModel):
    model_config = ConfigDict(extra="forbid")

    intervalDays: t.Optional[Interval] = None
    keep: t.Optional[Keep] = None


def proof_message(target: t.Union[WebDavTarget, GoogleTarget]) -> bytes:
    """Canonical request bytes, matching packages/core's cloudBackupTargetDigest before hashing."""
    if isinstance(target, GoogleTarget):
        fields = (target.kind, target.code, target.codeVerifier)
    else:
        fields = (target.kind, target.url, target.username, target.password, "1" if target.nextcloud else "0")
    message = bytearray()
    for field in fields:
        encoded = field.encode()
        message.extend(len(encoded).to_bytes(4, "big"))
        message.extend(encoded)
    return bytes(message)


def proof_digest(target: t.Union[WebDavTarget, GoogleTarget]) -> bytes:
    # The login key signs a commitment to the entire request destination. This transient
    # value must never be stored as a password verifier or used as the folder identifier.
    return hashlib.sha256(proof_message(target)).digest()


def _address(target: t.Union[WebDavTarget, GoogleTarget]):
    """Refuse what cannot work. Returns the folder's address, which Google Drive does not have."""
    if isinstance(target, GoogleTarget):
        # The limits are Google's for codes, with room to spare, and those of RFC 7636 for the verifier.
        if not (re.fullmatch(r"[\x21-\x7e]{1,512}", target.code)
                and re.fullmatch(r"[A-Za-z0-9._~-]{43,128}", target.codeVerifier)):
            raise CloudError("invalid")
        return None
    return WebDav(
        target.url, target.username, target.password, nextcloud=target.nextcloud,
        allow_private=settings.ETEBASE_CLOUD_BACKUP_ALLOW_PRIVATE,
    ).address


@router.get("/")
def status(user: UserType = Depends(backup_user)):
    return MsgpackResponse(control.view(user))


@router.put("/")
def connect(data: Connect, request: Request, user: UserType = Depends(backup_user)):
    """Connect a folder. This hands the account's wrapped key to that folder, so like a password change it needs
    the password and the second factor. A stolen session must not be enough."""
    kind = data.target.get("kind")
    if kind != "webdav" and not (kind == "gdrive" and control.google()):
        raise HttpError("unsupported_kind", "This kind of cloud is not supported.")
    try:
        target = (WebDavTarget if kind == "webdav" else GoogleTarget)(**data.target)
    except ValidationError:
        raise HttpError("invalid_request", "Invalid request.") from None
    proof = data.response_data

    # From here in the same order as change_password, which explains it.
    host = request.headers.get("Host")
    validate_login_request(proof, data, user, ACTION, host)
    if not hmac.compare_digest(proof.target, proof_digest(target)):
        raise HttpError("wrong_target", "The signature is for another folder.")
    # Refuse what cannot work before a one-time code is used up.
    try:
        address = _address(target)
    except CloudError as error:
        raise HttpError(error.code, "This address or login cannot be used.") from None
    if not control.allowed(user):
        raise HttpError("plan", "Your plan does not include automatic backups.", 403)
    factor_consumed = mfa_service.is_mfa_enabled(user)
    if factor_consumed:
        mfa_service.consume_step_up_factor(
            user, proof.mfaMethod, proof.mfaCode, scope="mfa_cloud_backup", request=request
        )
    with transaction.atomic():
        user.userinfo = UserInfo.objects.select_for_update().get(owner=user)
        validate_login_request(proof, data, user, ACTION, host)
        if not factor_consumed and mfa_service.is_mfa_enabled(user):
            raise MfaStepUpRequired(mfa_service.active_methods(user))
        control.connect(user, target.model_dump(), address, data.intervalDays, data.keep)
    return Response(status_code=204)


@router.patch("/")
def change(data: Change, user: UserType = Depends(backup_user)):
    control.change(user, data.intervalDays, data.keep)
    return Response(status_code=204)


@router.post("/run/")
def run(user: UserType = Depends(backup_user)):
    control.request_run(user)
    return Response(status_code=204)


@router.delete("/")
def disconnect(user: UserType = Depends(backup_user)):
    control.disconnect(user)
    return Response(status_code=204)
