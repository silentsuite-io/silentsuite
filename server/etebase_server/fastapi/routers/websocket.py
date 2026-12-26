import asyncio
import logging
import re
import typing as t

import nacl.encoding
import nacl.utils
from asgiref.sync import sync_to_async
from django.db.models import Q
from django.utils import timezone
from fastapi import APIRouter, Depends, WebSocket, WebSocketDisconnect, status
from fastapi.concurrency import run_in_threadpool
from redis import asyncio as aioredis
from redis.exceptions import ConnectionError

from etebase_server.django import app_settings, models
from etebase_server.django.token_auth.models import AuthToken
from etebase_server.django.utils import CallbackContext, get_user_queryset
from etebase_server.myauth.models import UserType, get_typed_user_model

from .. import hosted
from ..db_hack import django_db_cleanup_decorator
from ..dependencies import AuthData, build_item_queryset
from ..exceptions import CustomHttpException, HttpError, NotSupported
from ..msgpack import MsgpackRoute, msgpack_decode, msgpack_encode
from ..redis import redisw
from ..utils import BaseModel, permission_responses

logger = logging.getLogger(__name__)
User = get_typed_user_model()
websocket_router = APIRouter(route_class=MsgpackRoute, responses=permission_responses)


TICKET_VALIDITY_SECONDS = 10
# The URL-safe base64 form of the 32 random bytes `get_ticket` issues.
TICKET_PATTERN = re.compile(r"[A-Za-z0-9_-]{43}=")
HINT_PROTOCOL = "silentsuite.hints.v1"


class TicketRequest(BaseModel):
    collection: str


class TicketOut(BaseModel):
    ticket: str


class TicketInner(BaseModel):
    user: int
    req: TicketRequest
    token_id: t.Optional[int] = None
    token_generation: int = 0


async def get_ticket(
    ticket_request: TicketRequest,
    auth_data: AuthData,
):
    """Get an authentication ticket that can be used with the websocket endpoint for authentication"""
    if not redisw.is_active:
        raise NotSupported(detail="This end-point requires Redis to be configured")

    uid = nacl.encoding.URLSafeBase64Encoder.encode(nacl.utils.random(32))
    ticket_model = TicketInner(
        user=auth_data.user.id,
        req=ticket_request,
        token_id=auth_data.token.pk,
        token_generation=auth_data.token.generation,
    )
    ticket_raw = msgpack_encode(ticket_model.dict())
    # `ex` is in seconds.
    await redisw.redis.set(uid, ticket_raw, ex=TICKET_VALIDITY_SECONDS)
    return TicketOut(ticket=uid)


async def load_websocket_ticket(websocket: WebSocket, ticket: str) -> t.Optional[TicketInner]:
    # Without Redis no ticket can exist; refuse like an unknown ticket instead
    # of failing with a server error.
    if not redisw.is_active:
        await websocket.close(code=status.WS_1008_POLICY_VIOLATION)
        return None
    # Only a value in the issued ticket format is looked up or deleted in Redis.
    if not TICKET_PATTERN.fullmatch(ticket):
        await websocket.close(code=status.WS_1008_POLICY_VIOLATION)
        return None
    # Read and delete in one MULTI/EXEC transaction so a ticket can be redeemed
    # only once. GETDEL would need Redis 6.2+; a transaction works on any version.
    async with redisw.redis.pipeline(transaction=True) as pipe:
        content, _ = await pipe.get(ticket).delete(ticket).execute()
    if content is None:
        await websocket.close(code=status.WS_1008_POLICY_VIOLATION)
        return None
    return TicketInner(**msgpack_decode(content))


@django_db_cleanup_decorator
def get_websocket_user(websocket: WebSocket, ticket_model: t.Optional[TicketInner] = Depends(load_websocket_ticket)):
    if ticket_model is None:
        return None
    user_queryset = get_user_queryset(User.objects.all(), CallbackContext(websocket.path_params))
    return user_queryset.filter(id=ticket_model.user).first()


@django_db_cleanup_decorator
def websocket_can_read(websocket: WebSocket, ticket: TicketInner) -> bool:
    if ticket.token_id is None:
        return False
    users = get_user_queryset(User.objects.all(), CallbackContext(websocket.path_params))
    user = users.filter(id=ticket.user).first()
    if user is None or not user.is_active:
        return False
    if not AuthToken.objects.filter(pk=ticket.token_id, user=user, generation=ticket.token_generation).filter(
        Q(expiry__isnull=True) | Q(expiry__gte=timezone.now())
    ).exists():
        return False
    scoped = models.Collection.objects.filter(members__user=user, uid=ticket.req.collection)
    try:
        return hosted.accessible(scoped, user.pk).exists()
    except HttpError:
        return False


@django_db_cleanup_decorator
def websocket_permissions_allow(ticket: TicketInner, permissions: t.List[t.Callable[..., t.Any]]) -> bool:
    user = User.objects.filter(id=ticket.user).first()
    if user is None:
        return False
    try:
        for permission in permissions:
            permission(user=user)
    except CustomHttpException:
        return False
    return True


async def verify_websocket_access(websocket: WebSocket, ticket: TicketInner) -> bool:
    # Permissions are FastAPI dependencies. Only those marked as needing just the user can run here.
    permissions = [p for p in app_settings.API_PERMISSIONS_READ if getattr(p, "recheck_on_websocket", False)]
    # A permission may wait for another server. Use the thread pool, like HTTP requests do:
    # sync_to_async runs the checks of all websockets on one shared thread.
    try:
        allowed = not permissions or await run_in_threadpool(websocket_permissions_allow, ticket, permissions)
    except Exception:
        # For example, the directory is down. Clients do not reconnect after a policy violation, so
        # use the code that lets them ask for a new ticket once the check works again.
        logger.warning("Could not check the read permissions of an open websocket", exc_info=True)
        await websocket.close(code=status.WS_1012_SERVICE_RESTART)
        return False
    if allowed and await sync_to_async(websocket_can_read)(websocket, ticket):
        return True
    await websocket.close(code=status.WS_1008_POLICY_VIOLATION)
    return False


@sync_to_async
@django_db_cleanup_decorator
def get_websocket_collection(websocket: WebSocket, ticket: TicketInner, user: UserType):
    if not websocket_can_read(websocket, ticket):
        return None
    return models.Collection.objects.filter(members__user=user, uid=ticket.req.collection).first()


@sync_to_async
@django_db_cleanup_decorator
def read_item_page(
    websocket: WebSocket,
    ticket: TicketInner,
    collection: models.Collection,
    user: UserType,
    stoken: t.Optional[str],
):
    from .collection import item_list_common

    if not websocket_can_read(websocket, ticket):
        return None
    return item_list_common(build_item_queryset(collection), user, stoken, limit=50, prefetch="auto")


@websocket_router.websocket("/{ticket}/")
async def websocket_endpoint(
    websocket: WebSocket,
    stoken: t.Optional[str] = None,
    user: t.Optional[UserType] = Depends(get_websocket_user),
    ticket_model: TicketInner = Depends(load_websocket_ticket),
):
    if user is None:
        if ticket_model is not None:
            await websocket.close(code=status.WS_1008_POLICY_VIOLATION)
        return
    if not user.is_active:
        await websocket.close(code=status.WS_1008_POLICY_VIOLATION)
        return
    await websocket.accept()
    await redis_connector(websocket, ticket_model, user, stoken)


async def send_item_updates(
    websocket: WebSocket,
    collection: models.Collection,
    user: UserType,
    stoken: t.Optional[str],
    ticket_model: TicketInner,
) -> bool:
    from .collection import InlineLimitReached

    done = False
    while not done:
        try:
            response = await read_item_page(websocket, ticket_model, collection, user, stoken)
        except InlineLimitReached:
            await websocket.close(code=status.WS_1009_MESSAGE_TOO_BIG)
            return False
        if response is None:
            await websocket.close(code=status.WS_1008_POLICY_VIOLATION)
            return False
        done = response.done
        # Continue the next page after this one, or the first page repeats forever.
        stoken = response.stoken
        if len(response.data) > 0:
            if not await verify_websocket_access(websocket, ticket_model):
                return False
            await websocket.send_bytes(msgpack_encode(response.dict()))
    return True


async def close_pubsub(pubsub: aioredis.client.PubSub):
    """Close a websocket's pub/sub connection. This drops the socket, which ends
    its subscription on the Redis server, and returns the connection to the pool.
    A failure here is logged, never raised, so it cannot replace an error that
    ended the websocket."""
    try:
        await pubsub.aclose()
    except Exception:
        logger.warning("Could not close the websocket Redis subscription", exc_info=True)


@websocket_router.websocket("/hints/v1/")
async def hint_endpoint(websocket: WebSocket):
    # Two path segments cannot match a legacy /{ticket}/ socket. Keep the
    # credential out of URLs and echo only the public protocol name.
    offers = websocket.scope.get("subprotocols", [])
    if len(offers) != 2 or offers[0] != HINT_PROTOCOL or websocket.query_params:
        await websocket.close(code=status.WS_1008_POLICY_VIOLATION)
        return
    # The 32-byte ticket's trailing '=' is not a valid subprotocol character.
    match = re.fullmatch(r"ticket\.([A-Za-z0-9_-]{43})", offers[1])
    if not match:
        await websocket.close(code=status.WS_1008_POLICY_VIOLATION)
        return
    try:
        ticket = await load_websocket_ticket(websocket, match[1] + "=")
        if ticket is None or not await verify_websocket_access(websocket, ticket):
            return
        await websocket.accept(subprotocol=HINT_PROTOCOL)
        await redis_connector(websocket, ticket, None, None, hints_only=True)
    except ConnectionError:
        await websocket.close(code=status.WS_1012_SERVICE_RESTART)


async def redis_connector(
    websocket: WebSocket,
    ticket_model: TicketInner,
    user: t.Optional[UserType],
    stoken: t.Optional[str],
    *,
    hints_only: bool = False,
):
    async def producer_handler(r: aioredis.Redis, ws: WebSocket):
        pubsub = r.pubsub()
        channel_name = f"col.{ticket_model.req.collection}"
        try:
            if hints_only and not await verify_websocket_access(ws, ticket_model):
                return
            await pubsub.subscribe(channel_name)

            if hints_only:
                if not await verify_websocket_access(ws, ticket_model):
                    return
            else:
                assert user is not None
                collection = await get_websocket_collection(websocket, ticket_model, user)
                if collection is None:
                    await websocket.close(code=status.WS_1008_POLICY_VIOLATION)
                    return
                if not await send_item_updates(websocket, collection, user, stoken, ticket_model):
                    return

            async def handle_message():
                # Redis does not replay writes missed before SUBSCRIBE took effect. Wake the
                # normal reader on the acknowledgement, including after a Redis reconnect.
                msg = await pubsub.get_message(ignore_subscribe_messages=not hints_only, timeout=20)
                if msg is not None and (msg["type"] == "message" or (hints_only and msg["type"] == "subscribe")):
                    if not await verify_websocket_access(ws, ticket_model):
                        return False
                    if hints_only:
                        await ws.send_text("changed")
                    else:
                        await ws.send_bytes(msg["data"])
                return True

            # We wait on the websocket so we fail if web sockets fail or get data
            receive = asyncio.create_task(websocket.receive())
            message: t.Optional[asyncio.Task] = None
            try:
                while True:
                    message = asyncio.create_task(handle_message())
                    done, _ = await asyncio.wait(
                        {receive, message},
                        return_when=asyncio.FIRST_COMPLETED,
                    )
                    if receive in done:
                        if receive.result()["type"] == "websocket.disconnect":
                            return
                        # Web socket should never receive any data
                        await websocket.close(code=status.WS_1008_POLICY_VIOLATION)
                        return
                    # Re-raise errors from reading or forwarding the message.
                    if not message.result():
                        return

            except ConnectionError:
                await websocket.close(code=status.WS_1012_SERVICE_RESTART)
            finally:
                receive.cancel()
                if message is not None:
                    message.cancel()
        except WebSocketDisconnect:
            # The client went away, during catch-up or the live loop.
            pass
        finally:
            await close_pubsub(pubsub)

    redis = redisw.redis
    await producer_handler(redis, websocket)
