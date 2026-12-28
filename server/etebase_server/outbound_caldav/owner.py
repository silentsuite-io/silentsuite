import asyncio
import json
import re
from typing import Literal

from django.conf import settings
from fastapi import APIRouter, BackgroundTasks, Depends, Header, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse, Response
from fastapi.routing import APIRoute
from pydantic import ValidationError as InputError
from starlette.concurrency import run_in_threadpool
from starlette.requests import ClientDisconnect

from etebase_server.fastapi import hosted
from etebase_server.fastapi.dependencies import authenticate_token
from etebase_server.fastapi.mfa_service import client_ip
from etebase_server.fastapi.request_limits import bounded_request
from etebase_server.fastapi.utils import PERMISSIONS_READ, PERMISSIONS_READWRITE
from etebase_server.hosted_caldav import access
from etebase_server.hosted_caldav.models import Source

from . import config, control, grants_v2, pairing, schema
from .models import GrantSource
from .schema import BusyAdd, BusyPublication, Commit, CreateGrant, FullPublication, Reject, Unavailable
from .service import ShareError, clean_database, grant_reference, invalid, missing, uid

TOKEN = re.compile(r"Token [A-Za-z0-9]{40}")
NO_STORE = {"Cache-Control": "no-store"}


def error_response(status, code, retry=None):
    headers = NO_STORE if retry is None else {**NO_STORE, "Retry-After": str(retry)}
    return JSONResponse({"code": code}, status_code=status, headers=headers)


class OwnerRoute(APIRoute):
    def get_route_handler(self):
        handler = super().get_route_handler()
        enabled = config.pairing_web_origin if "pairings" in self.path.split("/") else config.enabled_origin

        async def route(request):
            try:
                if not enabled():
                    raise missing()
                return await handler(request)
            except ShareError as error:
                return error_response(error.status, error.code, error.retry)
            except (InputError, RequestValidationError, ValueError, RecursionError, ClientDisconnect):
                return error_response(400, "invalid_request")
            except HTTPException as error:
                status = error.status_code
                code = {401: "unauthorized", 403: "forbidden", 404: "not_found", 409: "conflict"}.get(
                    status, "request_failed"
                )
                return error_response(status, code)

        return route


router = APIRouter(route_class=OwnerRoute)


@clean_database
def owner_user(authorization: list[str] | None = Header(default=None)):
    if not authorization or len(authorization) != 1 or not TOKEN.fullmatch(authorization[0]):
        raise ShareError(401, "unauthorized")
    user, _ = authenticate_token(authorization[0])
    return user


# Run explicit Token validation before any configured native API permission
# dependency, and share the cached FastAPI result in the handler.
READ = [Depends(owner_user), *PERMISSIONS_READ]


@clean_database
def publishing_owner(owner=Depends(owner_user)):
    if hosted.plan(owner.pk) == "free":
        raise ShareError(403, "hosted_limit")
    return owner


WRITE = [Depends(publishing_owner), *PERMISSIONS_READWRITE]


def too_large(_limit):
    return ShareError(413, "capacity")


def invalid_length(_limit):
    return invalid()


def unique_object(pairs):
    value = {}
    for key, entry in pairs:
        if key in value:
            raise invalid()
        value[key] = entry
    return value


def invalid_constant(_value):
    raise invalid()


async def read_body(request, limit=config.MAX_BODY):
    if request.headers.getlist("content-type") != ["application/json"]:
        raise invalid()
    reader = bounded_request(request, limit, too_large, invalid_length)
    try:
        return await asyncio.wait_for(reader.body(), timeout=3)
    except TimeoutError:
        raise ShareError(408, "request_timeout") from None


def load_body(raw):
    return json.loads(raw.decode("utf-8"), object_pairs_hook=unique_object, parse_constant=invalid_constant)


@clean_database
def dispatch(operation, *args, **kwargs):
    return operation(*args, **kwargs)


def refresh_v2(owner_id, *, creation=None, grant_id=None):
    # This unlocked preflight decides only whether to contact Billing. The
    # operation must still resolve the authoritative scope and lease under lock.
    if settings.ETEBASE_SIGNUP_MODE != "hosted-pass" or not config.v2_enabled():
        return
    if creation is not None:
        hosted = [uid(row.uid) for row in creation.sources if row.origin == "hosted"]
        if not hosted:
            return
        native = [row.uid for row in creation.sources if row.origin == "native"]
        if (Source.objects.filter(owner_id=owner_id, pk__in=hosted).count() != len(hosted)
                or grants_v2._native(owner_id).filter(uid__in=native).count() != len(native)):
            raise missing()
    elif not GrantSource.objects.filter(
        grant_id=grant_id, grant__owner_id=owner_id, grant__contract_version=2, hosted_source__owner_id=owner_id,
    ).exists():
        return
    access.refresh(owner_id)


@clean_database
def dispatch_body(operation, schema, raw, owner_id, *ids, **features):
    v2 = operation in (grants_v2.create, grants_v2.approve, grants_v2.publish, grants_v2.confirm)
    if ids and not grant_reference(ids[0], owner_id=owner_id, version=2 if v2 else 1):
        raise missing()
    value = load_body(raw)
    if schema is None:
        schema = FullPublication if isinstance(value, dict) and "full" in value else BusyPublication
    body = schema.model_validate(value)
    if v2:
        if ids:
            refresh_v2(owner_id, grant_id=ids[0])
        else:
            refresh_v2(owner_id, creation=body)
    return operation(owner_id, *ids, body, **features)


def response(data, status=200):
    result = JSONResponse(data, status_code=status, headers=NO_STORE)
    if len(result.body) > config.MAX_BODY:
        raise ShareError(413, "capacity")
    return result


def grant_features(request: Request, kinds: Literal["1"] | None = None, availability: Literal["1"] | None = None):
    if availability and not kinds:
        raise invalid()
    if any(len(request.query_params.getlist(key)) > 1 for key in ("kinds", "availability")):
        raise invalid()
    return {"kinds": kinds == "1", "availability": availability == "1"}


@router.get("/capability", dependencies=READ)
def capability(request: Request, features=Depends(grant_features)):
    result = {"enabled": True}
    for key in ("calendarNames", "calendarColors"):
        if request.query_params.getlist(key) == ["1"]:
            result[key] = True
    if features["kinds"]:
        if features["availability"]:
            result["availabilityOnly"] = True
            if request.query_params.getlist("grantsV2") == ["1"]:
                result["grantsV2" if config.v2_enabled() else "manageGrantsV2"] = True
        result["kinds"] = list(config.ITEM_BYTES)
        if config.pairing_web_origin():
            result["agentPairing"] = True
    return response(result)


@router.get("/sources", dependencies=READ)
def sources(owner=Depends(owner_user)):
    return response(dispatch(control.sources, owner.pk))


@router.get("/grants", dependencies=READ)
def list_grants(owner=Depends(owner_user), features=Depends(grant_features)):
    return response(dispatch(control.list_grants, owner.pk, **features))


@router.post("/grants", dependencies=WRITE)
async def create_grant(request: Request, owner=Depends(owner_user), features=Depends(grant_features)):
    raw = await read_body(request, 8192)
    return response(
        await run_in_threadpool(dispatch_body, control.create, CreateGrant, raw, owner.pk, **features), status=201
    )


@router.delete("/grants/{grant_id}", dependencies=READ)
def revoke_grant(grant_id: str, owner=Depends(owner_user), features=Depends(grant_features)):
    dispatch(control.revoke, owner.pk, uid(grant_id), kinds=features["kinds"])
    return Response(status_code=204, headers=NO_STORE)


@router.get("/grants/{grant_id}/state", dependencies=READ)
def state(grant_id: str, owner=Depends(owner_user), features=Depends(grant_features)):
    return response(dispatch(control.state, owner.pk, uid(grant_id), **features))


@router.post("/grants/{grant_id}/publish", dependencies=WRITE)
async def publish(request: Request, grant_id: str, owner=Depends(owner_user), features=Depends(grant_features)):
    raw = await read_body(request)
    return response(
        await run_in_threadpool(dispatch_body, control.publish, None, raw, owner.pk, uid(grant_id), **features)
    )


@router.post("/grants/{grant_id}/busy-add", dependencies=WRITE)
async def busy_add(request: Request, grant_id: str, owner=Depends(owner_user), features=Depends(grant_features)):
    raw = await read_body(request)
    return response(
        await run_in_threadpool(dispatch_body, control.busy_add, BusyAdd, raw, owner.pk, uid(grant_id), **features)
    )


@router.post("/grants/{grant_id}/unavailable", dependencies=READ)
async def unavailable(request: Request, grant_id: str, owner=Depends(owner_user), features=Depends(grant_features)):
    raw = await read_body(request, 4096)
    return response(
        await run_in_threadpool(
            dispatch_body, control.unavailable, Unavailable, raw, owner.pk, uid(grant_id), **features
        )
    )


@router.post("/grants/{grant_id}/work/{intent_id}/reject", dependencies=READ)
async def reject(
    request: Request, grant_id: str, intent_id: str, owner=Depends(owner_user), features=Depends(grant_features),
):
    raw = await read_body(request, 4096)
    return response(
        await run_in_threadpool(
            dispatch_body, control.reject, Reject, raw, owner.pk, uid(grant_id), uid(intent_id), **features
        )
    )


@router.post("/grants/{grant_id}/work/{intent_id}/commit", dependencies=WRITE)
async def commit(
    request: Request, grant_id: str, intent_id: str, tasks: BackgroundTasks,
    owner=Depends(owner_user), features=Depends(grant_features),
):
    raw = await read_body(request)
    result, notification = await run_in_threadpool(
        dispatch_body, control.commit, Commit, raw, owner.pk, uid(grant_id), uid(intent_id), **features
    )
    if notification:
        tasks.add_task(control.notify, notification)
    return response(result)


def agent_request(request):
    if request.scope["query_string"] or "authorization" in request.headers or "cookie" in request.headers:
        raise invalid()


def pairing_owner(request: Request, owner=Depends(owner_user)):
    if request.scope["query_string"] != b"kinds=1":
        raise invalid()
    return owner


@clean_database
def agent_action(raw, address, *, poll=False):
    value = load_body(raw)
    if poll:
        body = schema.PairPoll.model_validate(value)
        pairing.admit(pairing.POLL, address)
        return pairing.poll(body, config.enabled_origin())
    body = schema.PairStart.model_validate(value)
    pairing.admit(pairing.START, address)
    return response(pairing.start(body, config.pairing_web_origin()), status=201)


@router.post("/pairings")
async def start_pairing(request: Request):
    agent_request(request)
    return await run_in_threadpool(agent_action, await read_body(request, 4096), client_ip(request))


@router.post("/pairings/poll")
async def poll_pairing(request: Request):
    agent_request(request)
    return await run_in_threadpool(agent_action, await read_body(request, 4096), client_ip(request), poll=True)


@clean_database
def owner_action(operation, model, raw, address, owner):
    body = model.model_validate(load_body(raw))
    if operation != pairing.finish:
        pairing.admit(pairing.REVIEW, address, owner)
    return operation(owner, body)


async def decision(request, owner, operation, model):
    raw = await read_body(request, 8192 if model is schema.PairPrepare else 4096)
    return await run_in_threadpool(owner_action, operation, model, raw, client_ip(request), owner)


@router.post("/pairings/lookup", dependencies=READ)
async def lookup_pairing(request: Request, owner=Depends(pairing_owner)):
    return response(await decision(request, owner, pairing.lookup, schema.PairLookup))


@router.post("/pairings/deny", dependencies=[Depends(owner_user), *PERMISSIONS_READWRITE])
async def deny_pairing(request: Request, owner=Depends(pairing_owner)):
    await decision(request, owner, pairing.deny, schema.PairDecision)
    return Response(status_code=204, headers=NO_STORE)


@router.post("/pairings/prepare", dependencies=WRITE)
async def prepare_pairing(request: Request, owner=Depends(pairing_owner)):
    return response(await decision(request, owner, pairing.prepare, schema.PairPrepare), status=201)


@router.post("/pairings/finish", dependencies=WRITE)
async def finish_pairing(request: Request, owner=Depends(pairing_owner)):
    await decision(request, owner, pairing.finish, schema.PairFinish)
    return Response(status_code=204, headers=NO_STORE)


@router.get("/pairings", dependencies=READ)
def list_pairings(owner=Depends(pairing_owner)):
    return response(dispatch(pairing.waiting, owner.pk))


@router.get("/grants-v2", dependencies=READ)
def list_v2(owner=Depends(owner_user)):
    return response(dispatch(grants_v2.list_grants, owner.pk))


@router.post("/grants-v2", dependencies=WRITE)
async def create_v2(request: Request, owner=Depends(owner_user)):
    raw = await read_body(request, 8192)
    return response(await run_in_threadpool(dispatch_body, grants_v2.create, schema.CreateV2, raw, owner.pk), 201)


@router.get("/grants-v2/{grant_id}/state", dependencies=READ)
@clean_database
def state_v2(grant_id: str, owner=Depends(owner_user)):
    grant_id = uid(grant_id)
    refresh_v2(owner.pk, grant_id=grant_id)
    return response(grants_v2.state(owner.pk, grant_id))


@router.post("/grants-v2/{grant_id}/activate", dependencies=WRITE)
@router.post("/grants-v2/{grant_id}/reconfirm", dependencies=WRITE)
async def approve_v2(request: Request, grant_id: str, owner=Depends(owner_user)):
    raw = await read_body(request, 8192)
    return response(await run_in_threadpool(
        dispatch_body, grants_v2.approve, schema.ApprovalV2, raw, owner.pk, uid(grant_id),
        reconfirm=request.url.path.endswith("/reconfirm"),
    ))


@router.post("/grants-v2/{grant_id}/publish", dependencies=WRITE)
async def publish_v2(request: Request, grant_id: str, owner=Depends(owner_user)):
    raw = await read_body(request)
    return response(await run_in_threadpool(
        dispatch_body, grants_v2.publish, schema.PublishV2, raw, owner.pk, uid(grant_id)
    ))


@router.post("/grants-v2/{grant_id}/work/{work_id}/confirm", dependencies=WRITE)
async def confirm_v2(request: Request, grant_id: str, work_id: str, owner=Depends(owner_user)):
    raw = await read_body(request)
    return response(await run_in_threadpool(
        dispatch_body, grants_v2.confirm, schema.ConfirmV2, raw, owner.pk, uid(grant_id), uid(work_id)
    ))


@router.delete("/grants-v2/{grant_id}", dependencies=[Depends(owner_user), *PERMISSIONS_READWRITE])
def revoke_v2(request: Request, grant_id: str, owner=Depends(owner_user)):
    discard = request.query_params.getlist("discard")
    if discard not in ([], ["1"]):
        raise invalid()
    dispatch(grants_v2.revoke, owner.pk, uid(grant_id), discard=bool(discard))
    return Response(status_code=204, headers=NO_STORE)
