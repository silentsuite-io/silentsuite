"""Optional hosted access. No collection names, types or user credentials leave sync."""

import json
import os
import re
from concurrent.futures import Future
from contextlib import contextmanager, nullcontext, suppress
from contextvars import ContextVar
from http.client import HTTPConnection, HTTPException, HTTPSConnection
from threading import Lock
from time import monotonic
from urllib.parse import urlsplit

from django.db.models import Count, F, Q, Sum
from django.db.models.functions import Length

from etebase_server.django import models

from .exceptions import HttpError, PermissionDenied

LIMIT = 50 * 1024 * 1024


def enabled():
    return "ETEBASE_HOSTED_PLAN_URL" in os.environ or "ETEBASE_HOSTED_PLAN_TOKEN" in os.environ


def unavailable():
    return HttpError("hosted_unavailable", "Could not verify hosted access.", status_code=503)


class Undecided(HttpError):
    """Billing answered, but this account has no plan decision now. Unhandled, it is an outage like any other."""

    def __init__(self):
        super().__init__("hosted_unavailable", "Could not verify hosted access.", status_code=503)


_pending = {}
_guard = Lock()
_request = ContextVar("hosted_request", default=None)


class PlanScope:
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http" or not enabled():
            return await self.app(scope, receive, send)
        token = _request.set({})
        try:
            return await self.app(scope, receive, send)
        finally:
            _request.reset(token)


def plan(principal):
    if not enabled():
        return "legacy"
    cache = _request.get()
    if cache is not None and principal in cache:
        result, checked = cache[principal]
        if monotonic() - checked < 5:
            return result
    marker = models.HostedAccount.objects.filter(pk=principal).values_list("legacy", flat=True).first()
    if marker is None:
        raise unavailable()
    result = "legacy" if marker else _coalesced(principal)
    if cache is not None:
        cache[principal] = (result, monotonic())
    return result


def owner_plan(principal):
    """The plan behind someone else's share. Without a decision the share is paused, as for a Free owner."""
    try:
        return plan(principal)
    except Undecided:
        return "free"


def _coalesced(principal):
    # Share only an in-flight call. Never carry a grant into the next request.
    with _guard:
        future = _pending.get(principal)
        if future is None:
            if len(_pending) >= 4:
                raise unavailable()
            _pending[principal] = current = Future()
    if future is not None:
        try:
            return future.result(timeout=5)
        except TimeoutError:
            raise unavailable() from None
    try:
        current.set_result(_lookup(principal))
    except Exception as error:
        current.set_exception(error)
    finally:
        with _guard:
            del _pending[principal]
    return current.result()


def require_active(*principals):
    if enabled() and models.HostedAccount.objects.filter(pk__in=principals, user__is_active=True).count() != len(set(principals)):
        raise unavailable()


def require_not_erasing(*principals):
    # Share cleanup remains available for accounts suspended for other reasons.
    if enabled() and models.DeletionOperation.objects.filter(principal__in=principals).exclude(state="pending").exists():
        raise unavailable()


def locked(principal, expected):
    if not enabled():
        return None
    marker = models.HostedAccount.objects.select_for_update(of=("self",)).filter(pk=principal, user__is_active=True).first()
    cache = _request.get()
    if marker is None or marker.legacy != (expected == "legacy"):
        raise unavailable()
    if cache is not None and principal in cache and monotonic() - cache[principal][1] >= 5:
        raise unavailable()
    return marker


def plan_peer():
    """Use only the configured hosted peer, including for worker notifications."""
    token = os.environ.get("ETEBASE_HOSTED_PLAN_TOKEN", "")
    url = urlsplit(os.environ.get("ETEBASE_HOSTED_PLAN_URL", ""))
    if (
        url.scheme not in ("http", "https") or not url.hostname or url.username is not None
        or url.query or url.fragment or url.path != "/internal/hosted-access"
        or not re.fullmatch("[0-9a-f]{64}", token)
    ):
        raise unavailable()
    # A fixed private network peer. Never follow redirects or use ambient proxy credentials.
    connection = (HTTPSConnection if url.scheme == "https" else HTTPConnection)(url.hostname, url.port, timeout=5)
    return connection, url.path, token


def _lookup(principal):
    try:
        connection, path, token = plan_peer()
        try:
            connection.request(
                "POST", path, json.dumps({"principal": str(principal)}),
                {"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
            )
            response = connection.getresponse()
            if response.status == 200:
                match = re.fullmatch(rb'\s*\{\s*"plan"\s*:\s*"(free|premium)"\s*}\s*', response.read(129))
                if match and len(match[0]) <= 128:
                    return match[1].decode()
            # Billing marks the one 503 that is no outage. A proxy or an older Billing never sends this body.
            elif response.status == 503 and response.read(129) == b'{"allowed":false,"undecided":true}':
                raise Undecided()
        finally:
            connection.close()
    except (HTTPException, OSError, ValueError):
        pass
    raise unavailable()


def limited():
    return PermissionDenied("hosted_limit", "This action exceeds your hosted plan.")


def require_sharing(*principals):
    plans = {pk: plan(pk) for pk in dict.fromkeys(principals)}
    if "free" in plans.values():
        raise limited()
    return plans


@contextmanager
def sharing_write(*principals, item=None, collection=None):
    from .hosted_uploads import claim, prepare

    plans = require_sharing(*principals)
    uploads = nullcontext()
    if enabled() and item is not None:
        payloads = chunk_payloads([item], collection)
        uploads = prepare(principals[0], payloads)
    with uploads as names, models.stoken_write_transaction():
        for pk in sorted(plans):
            locked(pk, plans[pk])
        if names:
            claim(principals[0], names)
        yield names


def live(owner_id):
    return models.Collection.objects.filter(
        owner_id=owner_id, main_item__revisions__current=True, main_item__revisions__deleted=False
    )


def selections(user_id):
    # The server can compare opaque identifiers only. Never infer which type is a notebook or calendar.
    rows = models.CollectionMember.objects.filter(
        user_id=user_id, collection__owner__is_active=True, collection__main_item__revisions__current=True, collection__main_item__revisions__deleted=False
    ).order_by("collection__uid").values_list(
        "collection__uid", "collection__owner_id", "collectionType_id", "preferred", "paused"
    )
    owned, incoming, groups = [], [], {}
    for uid, owner_id, kind, preferred, paused in rows:
        if owner_id == user_id:
            owned.append(uid)
            if kind is None:
                continue
        else:
            incoming.append(uid)
            kind = None
        if not paused:
            groups.setdefault(kind, []).append((uid, preferred))
    editable = []
    for group in groups.values():
        choices = [uid for uid, preferred in group if preferred or len(group) == 1]
        if len(choices) == 1:
            editable.extend(choices)
    return owned, incoming, editable


def incoming_choice(user_id):
    _, incoming, chosen = selections(user_id)
    return set(incoming).intersection(chosen)


def incoming_owners(queryset, user_id):
    return set(queryset.exclude(owner_id=user_id).values_list("owner_id", flat=True))


def accessible(queryset, user_id, *, plans=None):
    if not enabled():
        return queryset
    queryset = queryset.filter(owner__is_active=True)
    # Pausing a share must never create a removal tombstone. Owners keep export access.
    owners = incoming_owners(queryset, user_id)
    if not owners:
        return queryset.filter(owner_id=user_id)
    # A backup cannot fetch another plan inside its database snapshot. Retry if a new owner appeared.
    if plans is not None and not (owners | {user_id}).issubset(plans):
        raise unavailable()
    # One owner without a decision pauses only their share. An outage still fails the list.
    owner_lookup, lookup = (owner_plan, plan) if plans is None else (plans.__getitem__, plans.__getitem__)
    allowed = Q(owner_id__in=[pk for pk in owners if owner_lookup(pk) != "free"])
    if lookup(user_id) == "free":
        allowed &= Q(uid__in=incoming_choice(user_id))
    return queryset.filter(Q(owner_id=user_id) | allowed)


def usage(owner_id):
    revisions = models.CollectionItemRevision.objects.filter(
        item__collection__in=live(owner_id), current=True, deleted=False
    )
    meta = revisions.aggregate(total=Sum(Length("meta")))["total"] or 0
    links = models.RevisionChunkRelation.objects.filter(revision__in=revisions)
    chunks = models.CollectionItemChunk.objects.filter(pk__in=links.values("chunk_id"))
    sizes = chunks.aggregate(total=Sum("byte_size"), chunks=Count("pk"), known=Count("byte_size"))
    # Run backfill_chunk_sizes before activation. Never stat historical files under the sync lock.
    if sizes["known"] != sizes["chunks"]:
        raise unavailable()
    return meta + (sizes["total"] or 0)


def claim_slot(user_id, uid):
    active = models.CollectionMember.objects.filter(user_id=user_id, collection__in=live(user_id))
    current = active.filter(collection__uid=uid).first()
    if current is None or current.collectionType_id is None:
        raise limited()
    others = active.filter(collectionType_id=current.collectionType_id).exclude(pk=current.pk)
    if others.filter(paused=False).exists() or others.count() > 1:
        raise limited()
    current.paused = False
    current.preferred = True
    current.save(update_fields=["paused", "preferred"])


def chunk_payloads(items, collection):
    payloads = {}
    for item in items:
        for key, content in item.content.chunks:
            if content is not None and payloads.setdefault(key, content) != content:
                raise HttpError("invalid_chunk", "Conflicting contents for one chunk.")
    if collection and payloads:
        for key in collection.chunks.filter(uid__in=payloads).values_list("uid", flat=True):
            del payloads[key]
    return payloads


@contextmanager
def write(user_id, uid, *, items=(), creating=False, upload=None):
    from .hosted_uploads import claim, discard, prepare

    if not enabled():
        # The names of the chunk files this write stores.
        saved = []
        try:
            with models.stoken_write_transaction():
                yield saved
        except Exception:
            # The rows are rolled back, the files are not. discard() keeps a file that a row still uses.
            # A leftover file is harmless, so a failed cleanup must not hide the original error.
            with suppress(Exception):
                for name in saved:
                    discard(name)
            raise
        return

    collection = None if creating else models.Collection.objects.filter(uid=uid, members__user_id=user_id).first()
    if not creating and collection is None:
        raise PermissionDenied()
    owner_id = user_id if creating else collection.owner_id
    # Deletion of an existing owned item needs no grant. No newly supplied file
    # bytes or implicit creation of new tombstones are admitted by this path.
    deleting = (
        collection is not None and owner_id == user_id and items and all(
            item.content.deleted and not any(content is not None for _, content in item.content.chunks)
            for item in items
        )
    )
    plans = {} if deleting else {user_id: plan(user_id)}
    if user_id != owner_id:
        plans[owner_id] = owner_plan(owner_id)
    if user_id != owner_id and plans[owner_id] == "free":
        raise limited()
    free = plans.get(user_id) == "free"
    payloads = {}
    if upload is not None:
        payloads[upload[0]] = upload[1]
    else:
        payloads = chunk_payloads(items, collection)

    with prepare(owner_id, payloads, free=free) as names:
        with models.stoken_write_transaction():
            for pk in sorted(plans):
                locked(pk, plans[pk])
            if deleting:
                require_active(owner_id)
            claim(owner_id, names)
            if collection:
                member = collection.members.filter(user_id=user_id, collection__owner_id=owner_id).first()
                if member is None or member.accessLevel == models.AccessLevels.READ_ONLY:
                    raise PermissionDenied("no_write_access", "Write access required.")
                if deleting:
                    keys = {item.uid for item in items}
                    if collection.items.filter(uid__in=keys).count() != len(keys):
                        raise limited()
            was_live = collection and live(owner_id).filter(pk=collection.pk).exists()
            if free and not creating:
                if was_live or upload or owner_id != user_id:
                    if uid not in selections(user_id)[2]:
                        raise limited()
                elif not any(item.uid == uid and not item.content.deleted for item in items):
                    raise limited()
            count = free and user_id == owner_id and not upload
            before = usage(user_id) if count else 0
            yield names
            if not upload and (creating or any(item.uid == uid for item in items)):
                is_live = live(owner_id).filter(uid=uid).exists()
                if count and not was_live:
                    claim_slot(user_id, uid)
                if bool(was_live) != is_live:
                    members = models.CollectionMember.objects.filter(collection__uid=uid)
                    if not is_live:
                        members.update(preferred=False, paused=True)
                    models.HostedAccount.objects.filter(pk__in=members.values("user_id")).update(revision=F("revision") + 1)
            if count and usage(user_id) > max(before, LIMIT):
                raise limited()
