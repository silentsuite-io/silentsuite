import os
import typing as t
from datetime import timedelta
from functools import cached_property

from asgiref.sync import sync_to_async
from django.conf import settings
from django.core import exceptions as django_exceptions
from django.core.files.base import ContentFile
from django.db import IntegrityError, connection, transaction
from django.db.models import Exists, OuterRef, Prefetch as OrmPrefetch, Q, QuerySet, prefetch_related_objects
from django.utils import timezone
from fastapi import APIRouter, BackgroundTasks, Depends, Header, Path, Request, status

from etebase_server.django import models
from etebase_server.myauth.models import UserType

from .. import hosted
from ..db_hack import django_db_cleanup_decorator
from ..dependencies import (
    AuthData,
    current_revision_prefetch,
    get_auth_data,
    get_collection,
    get_collection_queryset,
    get_item_queryset,
)
from ..exceptions import HttpError, PermissionDenied, ValidationError, transform_validation_error
from ..hosted_uploads import discard
from ..msgpack import MsgpackRequest, MsgpackResponse, MsgpackRoute
from ..redis import redisw
from ..sendfile import sendfile
from ..stoken_handler import filter_by_stoken, filter_by_stoken_and_limit, get_queryset_stoken, get_stoken_obj
from ..utils import (
    PERMISSIONS_READ,
    PERMISSIONS_READWRITE,
    BaseModel,
    Context,
    Prefetch,
    PrefetchQuery,
    clamp_list_limit,
    get_object_or_404,
    is_collection_admin,
    msgpack_encode,
    permission_responses,
)
from .authentication import get_authenticated_user
from .websocket import TicketOut, TicketRequest, get_ticket

collection_router = APIRouter(route_class=MsgpackRoute, responses=permission_responses)
item_router = APIRouter(route_class=MsgpackRoute, responses=permission_responses)
CollectionQuerySet = QuerySet[models.Collection]
CollectionItemQuerySet = QuerySet[models.CollectionItem]


class ListMulti(BaseModel):
    collectionTypes: t.List[bytes]


ChunkType = t.Tuple[str, t.Optional[bytes]]


class InlineLimitReached(HttpError):
    # Nonpaged reads must fail explicitly instead of returning partial content.
    def __init__(self):
        super().__init__("response_too_large", "Request fewer items or use medium prefetch.", status_code=413)


class CollectionItemRevisionInOut(BaseModel):
    uid: str
    meta: bytes
    deleted: bool
    chunks: t.List[ChunkType]

    class Config:
        from_attributes = True

    @classmethod
    def from_orm_context(
        cls: t.Type["CollectionItemRevisionInOut"], obj: models.CollectionItemRevision, context: Context
    ) -> "CollectionItemRevisionInOut":
        chunks: t.List[ChunkType] = []
        # A self-hosted server can accept a single item larger than the normal
        # page budget. Give it a page of its own, still bounded by the write limit.
        remaining = context.inline_chunk_bytes_left
        first = context.first_revision
        if first:
            remaining = max(remaining, settings.ETEBASE_MAX_REQUEST_BYTES)
            context.first_revision = False
        for chunk_relation in obj.chunks_relation.all():
            chunk_obj = chunk_relation.chunk
            content = None
            if context.prefetch == "auto":
                seen = context.prefetched_chunks.get(chunk_obj.pk)
                # SDKs deduplicate data chunks, then append one mapping header.
                # Allow its possible duplicate only in the first revision seen.
                uncharged = seen is None or seen == (obj.pk, False)
                if seen is None:
                    context.prefetched_chunks[chunk_obj.pk] = (obj.pk, False)
                elif uncharged:
                    context.prefetched_chunks[chunk_obj.pk] = (obj.pk, True)

                if uncharged or context.repeated_chunk_bytes_left > 0:
                    try:
                        with open(chunk_obj.chunkFile.path, "rb") as f:
                            size = os.fstat(f.fileno()).st_size
                            if size > remaining:
                                raise InlineLimitReached()
                            if uncharged or size <= context.repeated_chunk_bytes_left:
                                content = f.read(size + 1)
                                if len(content) > remaining:
                                    raise InlineLimitReached()
                                if not uncharged and len(content) > context.repeated_chunk_bytes_left:
                                    content = None
                    except InlineLimitReached:
                        # Only an oversized first entry may advance with missing bodies.
                        # Later entries get a fresh budget on the next page.
                        if not first or context.inline_mode == "batch":
                            raise
                        if context.inline_mode == "single" and uncharged:
                            raise
                        content = None
                    except FileNotFoundError:
                        # A restored database can be older than its files. A deletion must not block the
                        # whole listing then. If it was replaced during this read, fail so a retry gets the new one.
                        if not (
                            obj.deleted
                            and models.CollectionItemRevision.objects.filter(pk=obj.pk, current=True).exists()
                        ):
                            raise
                        chunks.append((chunk_obj.uid, None))
                        continue
                if content is None:
                    context.chunk_budget_omitted = True
                    if not uncharged:
                        context.repeated_chunk_bytes_left = 0
                else:
                    remaining -= len(content)
                    context.inline_chunk_bytes_left = max(0, context.inline_chunk_bytes_left - len(content))
                    if not uncharged:
                        context.repeated_chunk_bytes_left -= len(content)
            chunks.append((chunk_obj.uid, content))
        return cls(uid=obj.uid, meta=bytes(obj.meta), deleted=obj.deleted, chunks=chunks)


class CollectionItemCommon(BaseModel):
    uid: str
    version: int
    encryptionKey: t.Optional[bytes] = None
    content: CollectionItemRevisionInOut


class CollectionItemOut(CollectionItemCommon):
    class Config:
        from_attributes = True

    @classmethod
    def from_orm_context(
        cls: t.Type["CollectionItemOut"], obj: models.CollectionItem, context: Context
    ) -> "CollectionItemOut":
        return cls(
            uid=obj.uid,
            version=obj.version,
            encryptionKey=obj.encryptionKey,
            content=CollectionItemRevisionInOut.from_orm_context(obj.content, context),
        )


class CollectionItemIn(CollectionItemCommon):
    etag: t.Optional[str] = None


class CollectionCommon(BaseModel):
    # FIXME: remove optional once we finish collection-type-migration
    collectionType: t.Optional[bytes] = None
    collectionKey: bytes


class CollectionOut(CollectionCommon):
    accessLevel: models.AccessLevels
    stoken: str
    item: CollectionItemOut

    @classmethod
    def from_orm_context(
        cls: t.Type["CollectionOut"],
        obj: models.Collection,
        context: Context,
        member: t.Optional[models.CollectionMember] = None,
    ) -> "CollectionOut":
        if member is None:
            member = obj.members.get(user=context.user)
        collection_type = member.collectionType
        assert obj.main_item is not None
        ret = cls(
            collectionType=collection_type and bytes(collection_type.uid),
            collectionKey=bytes(member.encryptionKey),
            accessLevel=member.accessLevel,
            stoken=obj.stoken,
            item=CollectionItemOut.from_orm_context(obj.main_item, context),
        )
        return ret


class CollectionIn(CollectionCommon):
    item: CollectionItemIn


class RemovedMembershipOut(BaseModel):
    uid: str


class CollectionListResponse(BaseModel):
    data: t.List[CollectionOut]
    stoken: t.Optional[str] = None
    done: bool

    removedMemberships: t.Optional[t.List[RemovedMembershipOut]] = None


class CollectionItemListResponse(BaseModel):
    data: t.List[CollectionItemOut]
    stoken: t.Optional[str] = None
    done: bool


class CollectionItemRevisionListResponse(BaseModel):
    data: t.List[CollectionItemRevisionInOut]
    iterator: t.Optional[str] = None
    done: bool


class CollectionItemBulkGetIn(BaseModel):
    uid: str
    etag: t.Optional[str] = None


class ItemDepIn(BaseModel):
    uid: str
    etag: str

    def validate_db(self, collection: models.Collection):
        try:
            item = collection.items.get(uid=self.uid)
        except models.CollectionItem.DoesNotExist:
            raise ValidationError(
                "wrong_etag",
                "Dependency item not found in this collection.",
                status_code=status.HTTP_409_CONFLICT,
                field=self.uid,
            )
        etag = self.etag
        if item.etag != etag:
            raise ValidationError(
                "wrong_etag",
                "Wrong etag. Expected {} got {}".format(item.etag, etag),
                status_code=status.HTTP_409_CONFLICT,
                field=self.uid,
            )


# Most items or deps one batch or transaction request may carry. Every item is
# written while the collection row is locked, so this bounds how long one
# request holds that lock. Shipped clients send at most 50 per request.
MAX_BULK_ITEMS = 200

# How long after the server received a deletion the item's older revisions can be purged.
DELETED_ITEM_RETENTION = timedelta(days=30)
PURGE_PAGE_SIZE = 50


class ItemBatchIn(BaseModel):
    items: t.List[CollectionItemIn]
    deps: t.Optional[t.List[ItemDepIn]] = None

    def validate_db(self, collection: models.Collection):
        if self.deps is not None:
            errors: t.List[HttpError] = []
            for dep in self.deps:
                try:
                    dep.validate_db(collection)
                except ValidationError as e:
                    errors.append(e)
            if len(errors) > 0:
                raise ValidationError(
                    code="dep_failed",
                    detail="Dependencies failed to validate",
                    errors=errors,
                    status_code=status.HTTP_409_CONFLICT,
                )


class ItemPurgeIn(BaseModel):
    client: t.Optional[str] = None
    items: t.List[ItemDepIn]
    iterator: t.Optional[str] = None


class ItemPurgeResponse(BaseModel):
    data: t.List[ItemDepIn]
    iterator: t.Optional[str] = None
    done: bool


async def report_items_changed(col_uid: str, stoken: str, items: t.List[CollectionItemIn]):
    if not redisw.is_active:
        return

    redis = redisw.redis
    content = msgpack_encode(CollectionItemListResponse(data=items, stoken=stoken, done=True).dict())
    await redis.publish(f"col.{col_uid}", content)


def _complete_page(rows, page_token, done, context, serialize):
    data = []
    for row in rows:
        try:
            candidate = serialize(row)
        except InlineLimitReached:
            if not data:
                raise
            break
        if context.chunk_budget_omitted:
            if not data:
                data.append(candidate)
            break
        data.append(candidate)
    if len(data) < len(rows):
        # The annotated token follows the reader's memberships. A collection's
        # own token can include changes visible only to another member.
        return data, get_queryset_stoken(rows[: len(data)]), False
    return data, page_token, done


def collection_list_common(
    queryset: CollectionQuerySet,
    user: UserType,
    stoken: t.Optional[str],
    limit: int,
    prefetch: Prefetch,
) -> CollectionListResponse:
    stoken_obj = get_stoken_obj(stoken)
    removed = []
    if stoken_obj is not None:
        # Keep the existing collection page size. Bound the independent erasure stream too.
        # If it fills first, hold back any newer collection changes for the next page.
        events = models.DeletionRemoval.objects.filter(user=user, stoken_id__gt=stoken_obj.pk)
        # Read removals first. Advancing to an event committed after the
        # collection query could skip an intervening ordinary collection write.
        cap = clamp_list_limit(limit)
        quiet_end = events.order_by("-stoken_id").values_list("stoken_id", flat=True).first()
    result, new_stoken_obj, done = filter_by_stoken_and_limit(
        stoken,
        clamp_list_limit(limit),
        queryset.filter(items__revisions__current=True),
        models.Collection.stoken_annotation,
    )
    if stoken_obj is not None:
        # A removal and then a later collection write may have committed between
        # reads. Re-read through the actual cursor before advancing past either.
        end = max(new_stoken_obj.pk, quiet_end) if done and quiet_end else new_stoken_obj.pk
        page = list(events.filter(stoken_id__lte=end).select_related("stoken").order_by("stoken_id")[:cap + 1])
        if len(page) > cap:
            page.pop()
            new_stoken_obj = page[-1].stoken
            result = [item for item in result if item.max_stoken <= new_stoken_obj.pk]
            done = False
        elif page and page[-1].stoken_id > new_stoken_obj.pk:
            new_stoken_obj = page[-1].stoken

    context = Context(user, prefetch, inline_mode="page")
    prefetch_related_objects(
        result,
        OrmPrefetch(
            "members",
            queryset=models.CollectionMember.objects.filter(user=user).select_related("collectionType"),
            to_attr="request_memberships",
        ),
        current_revision_prefetch("main_item__revisions"),
    )
    data, new_stoken_obj, done = _complete_page(
        result, new_stoken_obj, done, context,
        lambda item: CollectionOut.from_orm_context(item, context, item.request_memberships[0]),
    )
    new_stoken = new_stoken_obj and new_stoken_obj.uid

    ret = CollectionListResponse(data=data, stoken=new_stoken, done=done)

    if stoken_obj is not None:
        # Inline budgets can shorten the page again after we merge the two streams.
        existing = models.CollectionMemberRemoved.objects.filter(user=user, stoken_id__gt=stoken_obj.pk)
        if not done:
            existing = existing.filter(stoken_id__lte=new_stoken_obj.pk)
        removed.extend(existing.values_list("collection__uid", flat=True))
        # A rejoin between the two reads supersedes its earlier removal.
        visible = {collection.item.uid for collection in data}
        removed.extend(event.uid for event in page if event.stoken_id <= new_stoken_obj.pk and event.uid not in visible)

    if removed:
        ret.removedMemberships = [RemovedMembershipOut(uid=x) for x in removed]

    return ret


# permissions


@django_db_cleanup_decorator
def verify_collection_admin(
    collection: models.Collection = Depends(get_collection), user: UserType = Depends(get_authenticated_user)
):
    if not is_collection_admin(collection, user):
        raise PermissionDenied("admin_access_required", "Only collection admins can perform this operation.")


@django_db_cleanup_decorator
def has_write_access(
    collection: models.Collection = Depends(get_collection), user: UserType = Depends(get_authenticated_user)
):
    member = get_object_or_404(collection.members, user=user)
    if member.accessLevel == models.AccessLevels.READ_ONLY:
        raise PermissionDenied("no_write_access", "You need write access to write to this collection")


# paths


@collection_router.post(
    "/list_multi/",
    response_model=CollectionListResponse,
    response_model_exclude_unset=True,
    dependencies=PERMISSIONS_READ,
)
def list_multi(
    data: ListMulti,
    stoken: t.Optional[str] = None,
    limit: int = 50,
    queryset: CollectionQuerySet = Depends(get_collection_queryset),
    user: UserType = Depends(get_authenticated_user),
    prefetch: Prefetch = PrefetchQuery,
):
    # FIXME: Remove the isnull part once we attach collection types to all objects ("collection-type-migration")
    # Repeat the user here: chained filter() calls join members again, so the type could match any member's row.
    queryset = queryset.filter(
        Q(members__collectionType__uid__in=data.collectionTypes) | Q(members__collectionType__isnull=True),
        members__user=user,
    )

    return MsgpackResponse(collection_list_common(queryset, user, stoken, limit, prefetch))


@collection_router.get("/", response_model=CollectionListResponse, dependencies=PERMISSIONS_READ)
def collection_list(
    stoken: t.Optional[str] = None,
    limit: int = 50,
    prefetch: Prefetch = PrefetchQuery,
    user: UserType = Depends(get_authenticated_user),
    queryset: CollectionQuerySet = Depends(get_collection_queryset),
):
    return MsgpackResponse(collection_list_common(queryset, user, stoken, limit, prefetch))


class _BatchChunks:
    """Load once under the collection lock, only if a revision reaches chunk processing."""

    def __init__(self, collection: models.Collection, items: t.List[CollectionItemIn]):
        self.collection = collection
        self.items = items

    @cached_property
    def by_uid(self) -> t.Optional[t.Dict[str, models.CollectionItemChunk]]:
        # Bound both the extra memory and SQL parameters. Unusual identifiers must
        # still reach the database in item order, and only for non-replayed items.
        if sum(len(item.content.chunks) for item in self.items) > MAX_BULK_ITEMS:
            return None
        max_length = models.CollectionItemChunk._meta.get_field("uid").max_length
        uids = set()
        for item in self.items:
            for uid, _ in item.content.chunks:
                if len(uid) > max_length or not uid.isascii() or "\x00" in uid:
                    return None
                uids.add(uid)
        return {chunk.uid: chunk for chunk in self.collection.chunks.filter(uid__in=uids)}


def process_revisions_for_item(
    item: models.CollectionItem,
    revision_data: CollectionItemRevisionInOut,
    files=None,
    *,
    batch_chunks: t.Optional[_BatchChunks] = None,
):
    chunks_objs = []

    deleted_at = None
    if revision_data.deleted:
        # Deleting again, or emptying a deletion, keeps the time of the first one.
        previous = item.revisions.order_by("-id").values_list("deleted_at", flat=True).first()
        deleted_at = previous or timezone.now()
    revision = models.CollectionItemRevision(
        **revision_data.dict(exclude={"chunks"}), item=item, deleted_at=deleted_at
    )
    revision.validate_unique()  # Verify there aren't any validation issues

    existing = batch_chunks.by_uid if batch_chunks and revision_data.chunks else None
    for chunk in revision_data.chunks:
        uid = chunk[0]
        # Chunk uids are only unique per collection, so never match another collection's chunk.
        chunk_obj = existing.get(uid) if existing is not None else item.collection.chunks.filter(uid=uid).first()
        content = chunk[1] if len(chunk) > 1 else None
        # If the chunk already exists in this collection we assume it's fine. Otherwise, we upload it.
        if chunk_obj is None:
            if content is not None:
                chunk_obj = models.CollectionItemChunk(uid=uid, collection=item.collection)
                chunk_obj.byte_size = len(content)
                if files is None or isinstance(files, list):
                    chunk_obj.chunkFile.save("IGNORED", ContentFile(content), save=False)
                    if files is not None:
                        files.append(chunk_obj.chunkFile.name)
                elif uid in files:
                    chunk_obj.chunkFile = files[uid]
                else:
                    raise hosted.unavailable()
                chunk_obj.save()
                if existing is not None:
                    existing[uid] = chunk_obj
            else:
                raise ValidationError(
                    "chunk_no_content", "Tried to create a new chunk without content", field=item.uid
                )

        if chunk_obj.staged_until is not None:
            chunk_obj.staged_until = None
            chunk_obj.save(update_fields=["staged_until"])
        chunks_objs.append(chunk_obj)

    stoken = models.Stoken.objects.create()
    revision.stoken = stoken
    revision.save()

    for chunk2 in chunks_objs:
        models.RevisionChunkRelation.objects.create(chunk=chunk2, revision=revision)
    return revision


def check_chunk_count(items: t.Sequence[CollectionItemIn]):
    # Keep the default allowance for existing references. Larger uploads need one
    # reference per 16 KiB SDK chunk plus a tail and mapping header per item.
    full_chunks = settings.ETEBASE_MAX_REQUEST_BYTES // (16 * 1024)
    limit = max(4608, full_chunks + 2 * MAX_BULK_ITEMS)
    if sum(len(item.content.chunks) for item in items) > limit:
        raise HttpError("too_many_chunks", "Request has too many chunks.", status_code=status.HTTP_400_BAD_REQUEST)


def _create(data: CollectionIn, user: UserType):
    check_chunk_count([data.item])
    with hosted.write(user.pk, data.item.uid, creating=True, items=[data.item]) as files:
        if data.item.etag is not None:
            raise ValidationError("bad_etag", "etag is not null")
        instance = models.Collection(uid=data.item.uid, owner=user)
        try:
            instance.validate_unique()
        except django_exceptions.ValidationError:
            raise ValidationError(
                "unique_uid", "Collection with this uid already exists", status_code=status.HTTP_409_CONFLICT
            )
        instance.save()

        main_item = models.CollectionItem.objects.create(
            uid=data.item.uid, version=data.item.version, collection=instance
        )

        instance.main_item = main_item
        instance.save()

        try:
            process_revisions_for_item(main_item, data.item.content, files)
        except django_exceptions.ValidationError as e:
            transform_validation_error("content", e)

        try:
            collection_type_obj, _ = models.CollectionType.objects.get_or_create(uid=data.collectionType, owner=user)
        except IntegrityError:
            raise ValidationError("bad_collection_type", "collectionType is null")

        models.DeletionRemoval.objects.filter(user=user, uid=instance.uid).delete()
        models.CollectionMember(
            collection=instance,
            stoken=models.Stoken.objects.create(),
            user=user,
            accessLevel=models.AccessLevels.ADMIN,
            encryptionKey=data.collectionKey,
            collectionType=collection_type_obj,
        ).save()


@collection_router.post("/", status_code=status.HTTP_201_CREATED, dependencies=PERMISSIONS_READWRITE)
def create(data: CollectionIn, user: UserType = Depends(get_authenticated_user)):
    _create(data, user)


@collection_router.get("/{collection_uid}/", response_model=CollectionOut, dependencies=PERMISSIONS_READ)
def collection_get(
    obj: models.Collection = Depends(get_collection),
    user: UserType = Depends(get_authenticated_user),
    prefetch: Prefetch = PrefetchQuery,
):
    return MsgpackResponse(CollectionOut.from_orm_context(obj, Context(user, prefetch)))


def item_create(
    item_model: CollectionItemIn,
    collection: models.Collection,
    validate_etag: bool,
    files=None,
    *,
    batch_chunks: t.Optional[_BatchChunks] = None,
):
    """Function that's called when this serializer creates an item"""
    etag = item_model.etag
    revision_data = item_model.content
    uid = item_model.uid

    Model = models.CollectionItem  # noqa: N806

    with transaction.atomic():
        instance, created = Model.objects.get_or_create(
            uid=uid, collection=collection, defaults=item_model.dict(exclude={"uid", "etag", "content"})
        )
        cur_etag = instance.etag if not created else None

        # If we are trying to update an up to date item, abort early and consider it a success
        if cur_etag == revision_data.uid:
            return instance

        if validate_etag and cur_etag != etag:
            raise ValidationError(
                "wrong_etag",
                "Wrong etag. Expected {} got {}".format(cur_etag, etag),
                status_code=status.HTTP_409_CONFLICT,
                field=uid,
            )

        if not created:
            # We don't have to use select_for_update here because the unique constraint on current guards against
            # the race condition. But it's a good idea because it'll lock and wait rather than fail.
            current_revision = instance.revisions.filter(current=True).select_for_update()[0]
            assert current_revision is not None
            current_revision.current = None
            current_revision.save()

        try:
            process_revisions_for_item(instance, revision_data, files, batch_chunks=batch_chunks)
        except django_exceptions.ValidationError as e:
            transform_validation_error("content", e)

    return instance


@item_router.get("/item/{item_uid}/", response_model=CollectionItemOut, dependencies=PERMISSIONS_READ)
def item_get(
    item_uid: str,
    queryset: CollectionItemQuerySet = Depends(get_item_queryset),
    user: UserType = Depends(get_authenticated_user),
    prefetch: Prefetch = PrefetchQuery,
):
    obj = get_object_or_404(queryset, uid=item_uid)
    return MsgpackResponse(CollectionItemOut.from_orm_context(obj, Context(user, prefetch)))


def item_list_common(
    queryset: CollectionItemQuerySet,
    user: UserType,
    stoken: t.Optional[str],
    limit: int,
    prefetch: Prefetch,
) -> CollectionItemListResponse:
    result, new_stoken_obj, done = filter_by_stoken_and_limit(
        stoken,
        clamp_list_limit(limit),
        queryset.filter(revisions__current=True),
        models.CollectionItem.stoken_annotation,
    )
    context = Context(user, prefetch, inline_mode="page")
    data, new_stoken_obj, done = _complete_page(
        result, new_stoken_obj, done, context, lambda item: CollectionItemOut.from_orm_context(item, context)
    )
    new_stoken = new_stoken_obj and new_stoken_obj.uid
    return CollectionItemListResponse(data=data, stoken=new_stoken, done=done)


@item_router.get("/item/", response_model=CollectionItemListResponse, dependencies=PERMISSIONS_READ)
def item_list(
    queryset: CollectionItemQuerySet = Depends(get_item_queryset),
    stoken: t.Optional[str] = None,
    limit: int = 50,
    prefetch: Prefetch = PrefetchQuery,
    withCollection: bool = False,
    user: UserType = Depends(get_authenticated_user),
):
    if not withCollection:
        queryset = queryset.filter(parent__isnull=True)

    response = item_list_common(queryset, user, stoken, limit, prefetch)
    return MsgpackResponse(response)


@item_router.post("/item/subscription-ticket/", response_model=TicketOut, dependencies=PERMISSIONS_READ)
async def item_list_subscription_ticket(
    collection_uid: str = Path(...),
    auth_data: AuthData = Depends(get_auth_data),
):
    """Get an authentication ticket that can be used with the websocket endpoint"""
    # Reuse the scoped lookup without a second authentication dependency (and
    # token renewal). Keep all ORM work on the synchronous thread.
    collection = await sync_to_async(get_collection)(collection_uid, auth_data.user)
    return MsgpackResponse(await get_ticket(TicketRequest(collection=collection.uid), auth_data))


def item_bulk_common(
    data: ItemBatchIn,
    user: UserType,
    stoken: t.Optional[str],
    uid: str,
    validate_etag: bool,
    background_tasks: BackgroundTasks,
):
    if len(data.items) > MAX_BULK_ITEMS or len(data.deps or ()) > MAX_BULK_ITEMS:
        raise HttpError("too_many_items", "Request has too many items.", status_code=status.HTTP_400_BAD_REQUEST)

    check_chunk_count(data.items)
    queryset = models.Collection.objects.filter(members__user=user)
    with hosted.write(user.pk, uid, items=data.items) as files:
        collection_object = get_object_or_404(queryset.select_for_update(), uid=uid)
        has_write_access(collection_object, user)

        if stoken and stoken != collection_object.stoken:
            raise HttpError("stale_stoken", "Stoken is too old", status_code=status.HTTP_409_CONFLICT)

        # A deleted revision of the main item deletes the whole collection for
        # every member, so only an admin may send one.
        deletes_collection = any(item.uid == collection_object.uid and item.content.deleted for item in data.items)
        if deletes_collection and not is_collection_admin(collection_object, user):
            raise PermissionDenied("admin_access_required", "Only collection admins can delete the collection.")

        data.validate_db(collection_object)

        # Nobody would see an entry added to a deleted collection, yet its client would count it as saved.
        # Checked after the dependencies, whose conflict tells current clients to read the collection again.
        main_uid = collection_object.uid
        if any(item.uid != main_uid and not item.content.deleted for item in data.items) and not any(
            item.uid == main_uid and not item.content.deleted for item in data.items
        ):
            if models.CollectionItemRevision.objects.filter(
                item__parent=collection_object, current=True, deleted=True
            ).exists():
                raise HttpError("does_not_exist", "The collection is deleted.", status_code=status.HTTP_404_NOT_FOUND)

        errors: t.List[HttpError] = []
        batch_chunks = None
        if len(data.items) > 1 and connection.vendor in ("postgresql", "sqlite"):
            batch_chunks = _BatchChunks(collection_object, data.items)
        for item in data.items:
            try:
                item_create(item, collection_object, validate_etag, files, batch_chunks=batch_chunks)
            except ValidationError as e:
                # The item savepoint may have rolled back newly cached chunks.
                batch_chunks = None
                errors.append(e)

        if len(errors) > 0:
            raise ValidationError(
                code="item_failed",
                detail="Items failed to validate",
                errors=errors,
                status_code=status.HTTP_409_CONFLICT,
            )

    background_tasks.add_task(report_items_changed, collection_object.uid, collection_object.stoken, data.items)


@item_router.get(
    "/item/{item_uid}/revision/", response_model=CollectionItemRevisionListResponse, dependencies=PERMISSIONS_READ
)
def item_revisions(
    item_uid: str,
    limit: int = 50,
    iterator: t.Optional[str] = None,
    prefetch: Prefetch = PrefetchQuery,
    user: UserType = Depends(get_authenticated_user),
    items: CollectionItemQuerySet = Depends(get_item_queryset),
):
    item = get_object_or_404(items, uid=item_uid)
    limit = clamp_list_limit(limit)

    queryset = item.revisions.order_by("-id")

    if iterator is not None:
        iterator_obj = get_object_or_404(queryset, uid=iterator)
        queryset = queryset.filter(id__lt=iterator_obj.id)

    result = list(queryset[: limit + 1])
    if len(result) < limit + 1:
        done = True
    else:
        done = False
        result = result[:-1]

    context = Context(user, prefetch, inline_mode="page")
    ret_data = []
    for revision in result:
        try:
            candidate = CollectionItemRevisionInOut.from_orm_context(revision, context)
        except InlineLimitReached:
            if not ret_data:
                raise
            done = False
            break
        if context.chunk_budget_omitted:
            # Keep normal history bodies complete, retrying this candidate on
            # the next page. One anomalous revision must still make progress.
            if not ret_data:
                ret_data.append(candidate)
            done = done and len(ret_data) == len(result)
            break
        ret_data.append(candidate)
    iterator = ret_data[-1].uid if ret_data else None

    return MsgpackResponse(
        CollectionItemRevisionListResponse(
            data=ret_data,
            iterator=iterator,
            done=done,
        )
    )


@item_router.post("/item/fetch_updates/", response_model=CollectionItemListResponse, dependencies=PERMISSIONS_READ)
def fetch_updates(
    data: t.List[CollectionItemBulkGetIn],
    stoken: t.Optional[str] = None,
    prefetch: Prefetch = PrefetchQuery,
    user: UserType = Depends(get_authenticated_user),
    queryset: CollectionItemQuerySet = Depends(get_item_queryset),
):
    # FIXME: make configurable?
    item_limit = 200

    if len(data) > item_limit:
        raise HttpError("too_many_items", "Request has too many items.", status_code=status.HTTP_400_BAD_REQUEST)

    queryset, stoken_rev = filter_by_stoken(stoken, queryset, models.CollectionItem.stoken_annotation)

    if not data:
        return MsgpackResponse(
            CollectionItemListResponse(data=[], stoken=stoken_rev and stoken_rev.uid, done=True)
        )

    uids, etags = zip(*[(item.uid, item.etag) for item in data])
    revs = models.CollectionItemRevision.objects.filter(uid__in=etags, current=True)
    queryset = queryset.filter(uid__in=uids).exclude(revisions__in=revs)

    new_stoken_obj = get_queryset_stoken(queryset)
    new_stoken = new_stoken_obj and new_stoken_obj.uid
    stoken_rev_uid = stoken_rev and getattr(stoken_rev, "uid", None)
    new_stoken = new_stoken or stoken_rev_uid

    context = Context(user, prefetch, inline_mode="batch")
    return MsgpackResponse(
        CollectionItemListResponse(
            data=[CollectionItemOut.from_orm_context(item, context) for item in queryset],
            stoken=new_stoken,
            done=True,  # we always return all the items, so it's always done
        )
    )


@item_router.post("/item/transaction/", dependencies=[Depends(has_write_access), *PERMISSIONS_READWRITE])
def item_transaction(
    data: ItemBatchIn,
    background_tasks: BackgroundTasks,
    # Path(...) is required for the uid to bind from the router prefix: the
    # route's dependant is built before include_router applies the prefix, so
    # a bare `collection_uid: str` is classified as a query parameter.
    collection_uid: str = Path(...),
    stoken: t.Optional[str] = None,
    user: UserType = Depends(get_authenticated_user),
):
    return MsgpackResponse(
        item_bulk_common(data, user, stoken, collection_uid, validate_etag=True, background_tasks=background_tasks)
    )


@item_router.post("/item/batch/", dependencies=[Depends(has_write_access), *PERMISSIONS_READWRITE])
def item_batch(
    data: ItemBatchIn,
    background_tasks: BackgroundTasks,
    # See item_transaction: Path(...) is required for prefix binding.
    collection_uid: str = Path(...),
    stoken: t.Optional[str] = None,
    user: UserType = Depends(get_authenticated_user),
):
    return MsgpackResponse(
        item_bulk_common(data, user, stoken, collection_uid, validate_etag=False, background_tasks=background_tasks)
    )


def purge_items(expired: QuerySet[models.CollectionItemRevision], items: t.List[ItemDepIn]):
    """Drop the older revisions of expired deletions that have no content left. Caller holds the collection lock."""
    etags = {item.uid: item.etag for item in items}
    emptied = [
        revision
        for revision in expired.filter(item__uid__in=list(etags), chunks_relation__isnull=True).select_related("item")
        if etags[revision.item.uid] == revision.uid
    ]
    if not emptied:
        return

    older = models.CollectionItemRevision.objects.filter(
        item_id__in=[revision.item_id for revision in emptied]
    ).exclude(pk__in=[revision.pk for revision in emptied])
    links = models.RevisionChunkRelation.objects.filter(chunk=OuterRef("pk"))
    chunks = models.CollectionItemChunk.objects.filter(
        Exists(links.filter(revision__in=older)),
        ~Exists(links.exclude(revision__in=older)),
        collection_id=emptied[0].item.collection_id,
    )
    files = list(chunks.values_list("chunkFile", flat=True))
    chunks.delete()
    older.delete()
    for path in files:
        # One attempt only. Storage gives no new file this name while the file exists, but a later retry
        # could hit a new upload that took the free name.
        transaction.on_commit(lambda name=path: discard(name), robust=True)


@item_router.post("/item/purge/", response_model=ItemPurgeResponse, dependencies=PERMISSIONS_READWRITE)
def item_purge(
    data: ItemPurgeIn,
    # See item_transaction: Path(...) is required for prefix binding.
    collection_uid: str = Path(...),
    user: UserType = Depends(get_authenticated_user),
    origin: t.Optional[str] = Header(default=None),
):
    """Purge the older revisions of the given deletions, then list deletions past the retention time.

    Only for the collection's owner. An item keeps its row and its current revision, so every device
    still learns about the deletion. The caller has to replace a listed deletion with one that has no
    content first. Items that no longer match are skipped.
    """
    # Rollout checks for hosted clients only. Authentication and ownership are enforced separately.
    if not settings.ETEBASE_ITEM_PURGE_ENABLED or (hosted.enabled() and (
        settings.ETEBASE_HOSTED_ITEM_PURGE_SCOPE not in ("all", str(user.pk))
        or origin != "https://app.silentsuite.io"
        or data.client != "web-v1"
    )):
        raise HttpError("does_not_exist", "Purging is turned off.", status_code=status.HTTP_404_NOT_FOUND)
    if len(data.items) > MAX_BULK_ITEMS:
        raise HttpError("too_many_items", "Request has too many items.", status_code=status.HTTP_400_BAD_REQUEST)

    queryset = models.Collection.objects.filter(owner=user, members__user=user)
    with transaction.atomic():
        # Every item write and chunk upload takes this lock.
        collection = get_object_or_404(queryset.select_for_update(), uid=collection_uid)
        hosted.require_active(user.pk)
        if collection.content.deleted:
            raise HttpError("does_not_exist", "The collection is deleted.", status_code=status.HTTP_404_NOT_FOUND)

        now = timezone.now()
        deletions = models.CollectionItemRevision.objects.filter(
            item__collection=collection, current=True, deleted=True
        )
        expired = deletions.filter(deleted_at__lt=now - DELETED_ITEM_RETENTION)
        purge_items(expired, data.items)
        # Deleted before the server kept the time: the retention time starts now.
        deletions.filter(deleted_at__isnull=True).update(deleted_at=now)

        older = models.CollectionItemRevision.objects.filter(item=OuterRef("item")).exclude(pk=OuterRef("pk"))
        links = models.RevisionChunkRelation.objects.filter(revision=OuterRef("pk"))
        pending = expired.filter(Exists(older) | Exists(links)).order_by("item_id")
        if data.iterator is not None:
            pending = pending.filter(item_id__gt=get_object_or_404(collection.items, uid=data.iterator).pk)
        rows = list(pending.values_list("item__uid", "uid")[: PURGE_PAGE_SIZE + 1])

    page = [ItemDepIn(uid=uid, etag=etag) for uid, etag in rows[:PURGE_PAGE_SIZE]]
    return MsgpackResponse(
        ItemPurgeResponse(
            data=page,
            iterator=page[-1].uid if page else None,
            done=len(rows) <= PURGE_PAGE_SIZE,
        )
    )


# Chunks


@sync_to_async
@django_db_cleanup_decorator
def chunk_save(chunk_uid: str, collection: models.Collection, content_file: ContentFile, user: UserType):
    chunk_obj = models.CollectionItemChunk(uid=chunk_uid, collection=collection, byte_size=content_file.size)
    if hosted.enabled():
        with hosted.write(user.pk, collection.uid, upload=(chunk_uid, content_file.read())) as files:
            locked = get_object_or_404(models.Collection.objects.select_for_update(), pk=collection.pk)
            has_write_access(locked, user)
            if locked.chunks.filter(uid=chunk_uid).exists():
                raise IntegrityError
            chunk_obj.staged_until = timezone.now() + timedelta(hours=24)
            chunk_obj.chunkFile = files[chunk_uid]
            chunk_obj.save()
            return chunk_obj

    # Stage outside the lock. A duplicate upload may have a different storage name.
    chunk_obj.chunkFile.save("IGNORED", content_file, save=False)
    staged_name = chunk_obj.chunkFile.name
    try:
        with transaction.atomic():
            locked = get_object_or_404(models.Collection.objects.select_for_update(), pk=collection.pk)
            has_write_access(locked, user)
            chunk_obj.save()
    except Exception:
        chunk_obj.chunkFile.storage.delete(staged_name)
        raise
    return chunk_obj


@item_router.put(
    "/item/{item_uid}/chunk/{chunk_uid}/",
    dependencies=[Depends(has_write_access), *PERMISSIONS_READWRITE],
    status_code=status.HTTP_201_CREATED,
)
async def chunk_update(
    request: Request,
    chunk_uid: str,
    collection: models.Collection = Depends(get_collection),
    user: UserType = Depends(get_authenticated_user),
):
    # IGNORED FOR NOW: col_it = get_object_or_404(col.items, uid=collection_item_uid)
    if isinstance(request, MsgpackRequest):
        body = await request.raw_body()
    else:
        body = await request.body()

    content_file = ContentFile(body)
    try:
        await chunk_save(chunk_uid, collection, content_file, user)
    except IntegrityError:
        raise HttpError("chunk_exists", "Chunk already exists.", status_code=status.HTTP_409_CONFLICT)


@item_router.get(
    "/item/{item_uid}/chunk/{chunk_uid}/download/",
    dependencies=PERMISSIONS_READ,
)
def chunk_download(
    chunk_uid: str,
    collection: models.Collection = Depends(get_collection),
):
    chunk = get_object_or_404(collection.chunks, uid=chunk_uid)

    filename = chunk.chunkFile.path
    return sendfile(filename)
