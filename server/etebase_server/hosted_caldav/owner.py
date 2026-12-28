"""Authenticated control plane. Provider requests run only in the isolated worker."""
from math import ceil
from urllib.parse import urlsplit

from django.contrib.auth import get_user_model
from django.db import transaction
from django.utils import timezone
from fastapi import APIRouter, Depends, Header, HTTPException, Request
from fastapi.responses import JSONResponse
from starlette.concurrency import run_in_threadpool
from starlette.datastructures import Headers, MutableHeaders

from etebase_server.fastapi.dependencies import authenticate_token
from etebase_server.fastapi.utils import PERMISSIONS_READ, PERMISSIONS_READWRITE
from etebase_server.outbound_caldav.owner import TOKEN, load_body, read_body
from etebase_server.outbound_caldav.service import ShareError, clean_database

from . import config, control, schema
from .models import RequestBudget
from .transport import ProviderError, absolute

ERRORS = {
    400: "invalid_request", 401: "unauthorized", 403: "forbidden", 404: "not_found",
    409: "conflict", 413: "capacity", 429: "rate_limited", 503: "unavailable",
}
READ = {"sources", "changes", "discovery", "operation-status"}
ROOT = {"sources", "discover", "discovery", "connect"}


def error(status, retry=60):
    if status not in ERRORS:
        status = 400 if status < 500 else 503
    if status == 429:
        # The browser may not be able to read Retry-After across origins.
        return JSONResponse({"code": ERRORS[status], "retryAfter": retry}, status_code=429,
                            headers={"Retry-After": str(retry)})
    return JSONResponse({"code": ERRORS[status]}, status_code=status)


class HostedBoundary:
    def __init__(self, app, prefix):
        self.app = app
        self.prefix = prefix

    async def __call__(self, scope, receive, send):
        path = scope.get("path", "")
        if scope["type"] != "http" or not (path == self.prefix or path.startswith(self.prefix + "/")):
            return await self.app(scope, receive, send)
        started = False

        async def private(message):
            nonlocal started
            if message["type"] == "http.response.start":
                headers = MutableHeaders(scope=message)
                headers["Cache-Control"] = "no-store"
                headers["Vary"] = "*"
                started = True
            await send(message)

        api, allowed = config.origins()
        headers = Headers(scope=scope)
        origin = headers.getlist("origin")
        native = (not origin and headers.getlist("x-silentsuite-native") == ["1"]
                  and path.rsplit("/", 1)[-1] in {"sources", "changes", "operations", "operation-status"})
        if (not api or scope.get("scheme") != "https" or scope.get("query_string") or path.endswith("/")
                or headers.getlist("host") != [urlsplit(api).netloc] or "cookie" in headers
                or scope["method"] not in ("OPTIONS", "POST")
                or not (native or (len(origin) == 1 and origin[0] in allowed))):
            return await error(404)(scope, receive, private)
        try:
            await self.app(scope, receive, private)
        except Exception:
            # Driver and validation exceptions can carry entire provider profiles.
            if not started:
                await error(503)(scope, receive, private)


@clean_database
def authenticated(authorization: list[str] | None = Header(default=None)):
    if not authorization or len(authorization) != 1 or not TOKEN.fullmatch(authorization[0]):
        raise HTTPException(401)
    return authenticate_token(authorization[0])


@transaction.atomic
def take_budget(user, discover):
    # Persist across workers and consumed discoveries. Bound each list to its rolling window.
    owner = get_user_model().objects.select_for_update().get(pk=user.pk, is_active=True)
    budget, _ = RequestBudget.objects.get_or_create(owner=owner)
    now = timezone.now().timestamp()
    budget.requests = [t for t in budget.requests if t > now - 60]
    budget.discoveries = [t for t in budget.discoveries if t > now - 3600]
    if len(budget.requests) >= 120:
        return max(1, ceil(min(budget.requests) + 60 - now))
    budget.requests.append(now)
    retry = None
    if discover:
        if len(budget.discoveries) >= 5:
            retry = max(1, ceil(min(budget.discoveries) + 3600 - now))
        else:
            budget.discoveries.append(now)
    budget.save()
    return retry


@clean_database
def handle(action, session, raw, source_id):
    user, token = session
    # Invalid syntax never reaches a provider. Still count it against the API
    # limit. Every request that can reach DNS consumes a discovery attempt.
    valid = False
    try:
        body = load_body(raw)
        if isinstance(body, dict):
            if action == "discover":
                absolute(schema.Discover.model_validate(body).endpoint)
            valid = True
    except (ValueError, RecursionError, ProviderError, ShareError):
        pass
    retry = take_budget(user, valid and action == "discover")
    if retry:
        return error(429, retry)
    if not valid:
        raise HTTPException(400)
    result = control.dispatch(action, user, token, body, source_id)
    response = JSONResponse(result, status_code=202 if action in ("discover", "operations") else 200)
    if len(response.body) > 2 * 1024 * 1024:
        raise HTTPException(413)
    return response


router = APIRouter()


def register(action):
    async def endpoint(request: Request, session=Depends(authenticated)):
        try:
            source = request.path_params.get("source_id")
            raw = await read_body(request, 128 * 1024 if action == "operations" else 16 * 1024)
            return await run_in_threadpool(handle, action, session, raw, source)
        except HTTPException as exc:
            return error(exc.status_code)
        except ShareError as exc:
            return error(exc.status)
        except (ValueError, RecursionError):
            return error(400)

    path = "/" + action if action in ROOT else "/sources/{source_id:uuid}/" + action
    permissions = PERMISSIONS_READ if action in READ else PERMISSIONS_READWRITE
    router.add_api_route(path, endpoint, methods=["POST"], name="hosted_" + action,
                         dependencies=[Depends(authenticated), *permissions])


for name in schema.REQUESTS:
    register(name)
