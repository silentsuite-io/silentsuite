"""Bound stored-file repetition across every response, without truncating normal history."""

import asyncio
import builtins
import itertools
from types import SimpleNamespace

import pytest
from django.core.files.base import ContentFile
from fastapi import FastAPI
from fastapi.testclient import TestClient

from etebase_server.django import models
from etebase_server.django.token_auth.models import AuthToken
from etebase_server.fastapi.exceptions import CustomHttpException
from etebase_server.fastapi.msgpack import MsgpackResponse
from etebase_server.fastapi.routers import collection as routes
from etebase_server.fastapi.utils import Context, msgpack_decode

pytestmark = pytest.mark.django_db(transaction=True)
API = "/api/v1/collection"
BODY = b"01234567"
_ids = itertools.count()


def uid():
    return f"synthetic-chunk-limit-{next(_ids):020d}"


def revision(item, chunk, copies=1, current=True):
    rev = models.CollectionItemRevision.objects.create(
        uid=uid(), item=item, stoken=models.Stoken.objects.create(), meta=b"synthetic-meta", current=current
    )
    for _ in range(copies):
        models.RevisionChunkRelation.objects.create(chunk=chunk, revision=rev)
    return rev


def collection(owner):
    col = models.Collection.objects.create(uid=uid(), owner=owner)
    item = models.CollectionItem.objects.create(uid=col.uid, collection=col, version=1)
    col.main_item = item
    col.save(update_fields=["main_item"])
    kind = models.CollectionType.objects.create(owner=owner, uid=uid().encode())
    models.CollectionMember.objects.create(
        user=owner, collection=col, collectionType=kind, encryptionKey=b"synthetic-key",
        accessLevel=models.AccessLevels.ADMIN, stoken=models.Stoken.objects.create(),
    )
    return col, item


@pytest.fixture
def stored(user_factory, settings, tmp_path, monkeypatch):
    from etebase_server.fastapi import utils

    settings.MEDIA_ROOT = str(tmp_path)
    settings.SENDFILE_ROOT = str(tmp_path)
    monkeypatch.setattr(utils, "MAX_REPEATED_CHUNK_BYTES", len(BODY))
    user = user_factory(username="test_user_chunk_budget")
    col, item = collection(user)
    chunk = models.CollectionItemChunk(uid=uid(), collection=col)
    chunk.chunkFile.save("IGNORED", ContentFile(BODY))
    chunk.save()
    rev = revision(item, chunk, copies=6)
    return SimpleNamespace(user=user, col=col, item=item, chunk=chunk, rev=rev, token=AuthToken.objects.create(user=user))


@pytest.fixture
def client():
    app = FastAPI()
    app.include_router(routes.collection_router, prefix=API)
    app.include_router(routes.item_router, prefix=API + "/{collection_uid}")

    @app.exception_handler(CustomHttpException)
    async def handler(_request, exc):
        return MsgpackResponse(status_code=exc.status_code, content=exc.as_dict)

    return TestClient(app)


def headers(stored):
    return {"Authorization": f"Token {stored.token.key}", "Accept": "application/msgpack"}


def bodies(rev):
    return [entry[1] for entry in rev["chunks"]]


def test_single_revision_and_download(client, stored):
    path = f"{API}/{stored.col.uid}/item/{stored.item.uid}/"
    reply = client.get(path, headers=headers(stored))
    assert reply.status_code == 200
    assert bodies(msgpack_decode(reply.content)["content"]) == [BODY, BODY, BODY, None, None, None]
    download = client.get(path + f"chunk/{stored.chunk.uid}/download/", headers=headers(stored))
    assert download.status_code == 200
    assert download.content == BODY


@pytest.mark.parametrize("endpoint", ["get", "list", "updates", "collection", "collections", "multi"])
def test_response_wide_repetition(client, stored, endpoint):
    # The read guard also handles existing relation graphs, independently of
    # whether today's write routes would create a particular graph.
    other = models.CollectionItem.objects.create(uid=uid(), collection=stored.col, version=1)
    revision(other, stored.chunk, copies=2)
    _col2, main2 = collection(stored.user)
    revision(main2, stored.chunk, copies=2)
    path = f"{API}/{stored.col.uid}"
    if endpoint == "get":
        reply = client.get(path + f"/item/{stored.item.uid}/", headers=headers(stored))
    elif endpoint == "list":
        reply = client.get(path + "/item/?withCollection=true", headers=headers(stored))
    elif endpoint == "updates":
        reply = client.post(path + "/item/fetch_updates/",
                            headers={**headers(stored), "Content-Type": "application/msgpack"},
                            content=routes.msgpack_encode([{"uid": item.uid} for item in [stored.item, other]]))
    elif endpoint == "collection":
        reply = client.get(path + "/", headers=headers(stored))
    elif endpoint == "collections":
        reply = client.get(API + "/", headers=headers(stored))
    else:
        reply = client.post(API + "/list_multi/", headers={**headers(stored), "Content-Type": "application/msgpack"},
                            content=routes.msgpack_encode({"collectionTypes": [bytes(m.collectionType.uid)
                                for m in models.CollectionMember.objects.filter(user=stored.user)]}))
    assert reply.status_code == 200
    data = msgpack_decode(reply.content)
    entries = data["data"] if "data" in data else [data]
    contents = [entry.get("item", entry)["content"] for entry in entries]
    actual = [body for content in contents for body in bodies(content)]
    assert sum(len(body) for body in actual if body is not None) <= 3 * len(BODY)
    assert None in actual


def test_second_reference_in_another_item_is_charged(stored):
    models.RevisionChunkRelation.objects.filter(revision=stored.rev).delete()
    models.RevisionChunkRelation.objects.create(chunk=stored.chunk, revision=stored.rev)
    other = models.CollectionItem.objects.create(uid=uid(), collection=stored.col, version=1)
    rev2 = revision(other, stored.chunk, copies=3)
    context = Context(stored.user, "auto")
    first = routes.CollectionItemRevisionInOut.from_orm_context(stored.rev, context)
    second = routes.CollectionItemRevisionInOut.from_orm_context(rev2, context)
    assert [chunk[1] for chunk in first.chunks] == [BODY]
    assert [chunk[1] for chunk in second.chunks] == [BODY, None, None]
    assert context.repeated_chunk_bytes_left == 0


def test_normal_content_header_duplicate_and_fresh_context(stored):
    models.RevisionChunkRelation.objects.filter(revision=stored.rev).delete()
    for _ in range(2):
        models.RevisionChunkRelation.objects.create(chunk=stored.chunk, revision=stored.rev)
    for _ in range(2):
        context = Context(stored.user, "auto", repeated_chunk_bytes_left=0)
        data = routes.CollectionItemRevisionInOut.from_orm_context(stored.rev, context)
        assert [body for _, body in data.chunks] == [BODY, BODY]
        assert not context.chunk_budget_omitted


def test_distinct_chunk_primary_keys_do_not_collide(stored):
    other_col, item = collection(stored.user)
    chunk = models.CollectionItemChunk(uid=stored.chunk.uid, collection=other_col)
    chunk.chunkFile.save("IGNORED", ContentFile(BODY))
    chunk.save()
    other_rev = revision(item, chunk)
    context = Context(stored.user, "auto", repeated_chunk_bytes_left=0)
    routes.CollectionItemRevisionInOut.from_orm_context(stored.rev, context)
    data = routes.CollectionItemRevisionInOut.from_orm_context(other_rev, context)
    assert data.chunks == [(chunk.uid, BODY)]


@pytest.mark.parametrize("budget,expected", [(0, 2), (7, 2), (8, 3)])
def test_boundary_and_bounded_reads(stored, monkeypatch, budget, expected):
    reads = []
    opened = []

    class TrackedFile:
        def __enter__(self):
            self.file = builtins.open(stored.chunk.chunkFile.path, "rb")
            opened.append(True)
            return self

        def __exit__(self, *args):
            self.file.close()

        def fileno(self):
            return self.file.fileno()

        def read(self, size=-1):
            reads.append(size)
            return self.file.read(size)

    monkeypatch.setattr(routes, "open", lambda *_args: TrackedFile(), raising=False)
    data = routes.CollectionItemRevisionInOut.from_orm_context(
        stored.rev, Context(stored.user, "auto", repeated_chunk_bytes_left=budget)
    )
    assert sum(body is not None for _, body in data.chunks) == expected
    assert reads[:2] == [len(BODY) + 1] * 2
    assert reads[2:] == ([9] if budget == 8 else [])
    assert len(opened) == (2 if budget == 0 else 3)


def test_medium_never_opens_files(stored, monkeypatch):
    def forbidden(*_args):
        raise AssertionError("medium prefetch read a file")

    monkeypatch.setattr(routes, "open", forbidden, raising=False)
    context = Context(stored.user, "medium")
    data = routes.CollectionItemRevisionInOut.from_orm_context(stored.rev, context)
    assert all(body is None for _, body in data.chunks)
    assert not context.chunk_budget_omitted


def test_history_pages_keep_complete_normal_revisions(client, stored):
    models.RevisionChunkRelation.objects.filter(revision=stored.rev).delete()
    stored.rev.current = None
    stored.rev.save(update_fields=["current"])
    models.RevisionChunkRelation.objects.create(chunk=stored.chunk, revision=stored.rev)
    revisions = [stored.rev] + [revision(stored.item, stored.chunk, current=None) for _ in range(3)]
    revisions[-1].current = True
    revisions[-1].save(update_fields=["current"])
    path = f"{API}/{stored.col.uid}/item/{stored.item.uid}/revision/"
    seen, iterator, page_sizes = [], None, []
    for _ in range(5):
        params = {"iterator": iterator} if iterator else {}
        reply = client.get(path, headers=headers(stored), params=params)
        assert reply.status_code == 200
        page = msgpack_decode(reply.content)
        page_sizes.append(len(page["data"]))
        for rev in page["data"]:
            assert bodies(rev) == [BODY]
            seen.append(rev["uid"])
        if page["done"]:
            break
        assert page["iterator"] != iterator
        iterator = page["iterator"]
    else:
        pytest.fail("history never finished")
    assert seen == [rev.uid for rev in reversed(revisions)]
    assert page_sizes == [2, 2]


def test_history_first_revision_exhausts_budget_but_makes_progress(client, stored):
    # Older normal revision follows the current anomalous revision.
    older = revision(stored.item, stored.chunk, current=None)
    stored.rev.current = None
    stored.rev.save(update_fields=["current"])
    latest = revision(stored.item, stored.chunk, copies=6)
    path = f"{API}/{stored.col.uid}/item/{stored.item.uid}/revision/"
    first = msgpack_decode(client.get(path, headers=headers(stored)).content)
    assert [rev["uid"] for rev in first["data"]] == [latest.uid]
    assert None in bodies(first["data"][0])
    assert not first["done"]
    assert first["iterator"] == latest.uid
    second = msgpack_decode(client.get(path, headers=headers(stored), params={"iterator": first["iterator"]}).content)
    assert second["data"][0]["uid"] == older.uid
    assert bodies(second["data"][0]) == [BODY]


def test_catch_up_frame_shares_budget(stored):
    from etebase_server.fastapi.routers.websocket import TicketInner, TicketRequest, send_item_updates

    other = models.CollectionItem.objects.create(uid=uid(), collection=stored.col, version=1)
    revision(other, stored.chunk, copies=6)
    frames = []

    class Socket:
        path_params = {}

        async def send_bytes(self, data):
            frames.append(msgpack_decode(data))

    ticket = TicketInner(user=stored.user.pk, req=TicketRequest(collection=stored.col.uid), token_id=stored.token.pk)
    asyncio.run(send_item_updates(Socket(), stored.col, stored.user, None, ticket))
    assert [frame["done"] for frame in frames] == [False, True]
    for frame, expected in zip(frames, [stored.item, other]):
        [entry] = frame["data"]
        assert entry["uid"] == expected.uid
        assert bodies(entry["content"]) == [BODY, BODY, BODY, None, None, None]


def test_first_item_can_exceed_page_budget(client, stored, monkeypatch):
    from etebase_server.fastapi import utils

    monkeypatch.setattr(utils, "MAX_INLINE_CHUNK_BYTES", len(BODY), raising=False)
    models.RevisionChunkRelation.objects.filter(revision=stored.rev).delete()
    models.RevisionChunkRelation.objects.create(chunk=stored.chunk, revision=stored.rev)
    other = models.CollectionItemChunk(uid=uid(), collection=stored.col)
    other.chunkFile.save("IGNORED", ContentFile(BODY))
    models.RevisionChunkRelation.objects.create(chunk=other, revision=stored.rev)
    path = f"{API}/{stored.col.uid}/item/{stored.item.uid}/"
    reply = client.get(path, headers=headers(stored))
    assert reply.status_code == 200
    chunks = msgpack_decode(reply.content)["content"]["chunks"]
    assert [tuple(entry) for entry in chunks] == [(stored.chunk.uid, BODY), (other.uid, BODY)]
    assert client.get(path + f"chunk/{other.uid}/download/", headers=headers(stored)).content == BODY
    history = msgpack_decode(client.get(path + "revision/", headers=headers(stored)).content)
    assert bodies(history["data"][0]) == [BODY, BODY]


def distinct_pair(stored, monkeypatch, *, collections=False):
    from etebase_server.fastapi import utils

    monkeypatch.setattr(utils, "MAX_INLINE_CHUNK_BYTES", len(BODY))
    models.RevisionChunkRelation.objects.filter(revision=stored.rev).delete()
    models.RevisionChunkRelation.objects.create(chunk=stored.chunk, revision=stored.rev)
    if collections:
        col, other = collection(stored.user)
    else:
        col = stored.col
        other = models.CollectionItem.objects.create(uid=uid(), collection=col, version=1)
    chunk = models.CollectionItemChunk(uid=uid(), collection=col)
    chunk.chunkFile.save("IGNORED", ContentFile(BODY))
    revision(other, chunk)
    return other


@pytest.mark.parametrize("collections", [False, True])
def test_distinct_files_resume_after_last_complete_entry(client, stored, monkeypatch, collections):
    other = distinct_pair(stored, monkeypatch, collections=collections)
    path = API + "/" if collections else f"{API}/{stored.col.uid}/item/?withCollection=true"
    first = msgpack_decode(client.get(path, headers=headers(stored)).content)
    assert not first["done"]
    assert first["stoken"] == stored.rev.stoken.uid
    second = msgpack_decode(client.get(path, params={"stoken": first["stoken"], "withCollection": True},
                                       headers=headers(stored)).content)
    assert second["done"]
    for page, expected in [(first, stored.item), (second, other)]:
        [entry] = page["data"]
        item = entry["item"] if collections else entry
        assert item["uid"] == expected.uid
        assert bodies(item["content"]) == [BODY]


def test_fetch_updates_rejects_partial_answer(client, stored, monkeypatch):
    other = distinct_pair(stored, monkeypatch)
    path = f"{API}/{stored.col.uid}/item/fetch_updates/"
    reply = client.post(path, headers={**headers(stored), "Content-Type": "application/msgpack"},
                        content=routes.msgpack_encode([{"uid": stored.item.uid}, {"uid": other.uid}]))
    assert reply.status_code == 413
    assert msgpack_decode(reply.content)["code"] == "response_too_large"


def test_missing_deleted_file_does_not_consume_budget(stored):
    from pathlib import Path

    stored.rev.deleted = True
    stored.rev.save(update_fields=["deleted"])
    Path(stored.chunk.chunkFile.path).unlink()
    context = Context(stored.user, "auto")
    result = routes.CollectionItemRevisionInOut.from_orm_context(stored.rev, context)
    assert all(content is None for _, content in result.chunks)
    assert not context.chunk_budget_omitted
    assert context.repeated_chunk_bytes_left == len(BODY)


def test_websocket_catch_up_continues_after_byte_cut(stored, monkeypatch):
    from etebase_server.fastapi.routers.websocket import TicketInner, TicketRequest, send_item_updates

    other = distinct_pair(stored, monkeypatch)
    frames = []

    class Socket:
        path_params = {}

        async def send_bytes(self, data):
            frames.append(msgpack_decode(data))

    ticket = TicketInner(user=stored.user.pk, req=TicketRequest(collection=stored.col.uid), token_id=stored.token.pk)
    asyncio.run(send_item_updates(Socket(), stored.col, stored.user, None, ticket))
    assert [frame["done"] for frame in frames] == [False, True]
    items = [item for frame in frames for item in frame["data"]]
    assert [item["uid"] for item in items] == [stored.item.uid, other.uid]
    assert [bodies(item["content"]) for item in items] == [[BODY], [BODY]]


def test_collection_byte_cut_defers_later_removals(client, stored, monkeypatch):
    start = stored.col.members.get().stoken.uid
    removed = models.Collection.objects.create(uid=uid(), owner=stored.user)
    models.CollectionMemberRemoved.objects.create(
        collection=removed, user=stored.user, stoken=models.Stoken.objects.create()
    )
    distinct_pair(stored, monkeypatch, collections=True)

    def page(cursor):
        return msgpack_decode(client.get(API + "/", params={"stoken": cursor}, headers=headers(stored)).content)

    first = page(start)
    assert not first["done"]
    assert not first.get("removedMemberships")
    second = page(first["stoken"])
    assert second["done"]
    assert second["removedMemberships"] == [{"uid": removed.uid}]


def equal_budgets(monkeypatch, settings):
    from etebase_server.fastapi import utils

    budget = 3 * len(BODY)
    monkeypatch.setattr(utils, "MAX_INLINE_CHUNK_BYTES", budget)
    monkeypatch.setattr(utils, "MAX_REPEATED_CHUNK_BYTES", budget)
    settings.ETEBASE_MAX_REQUEST_BYTES = budget


@pytest.mark.parametrize("collections", [False, True])
@pytest.mark.parametrize("repeated", [False, True])
def test_oversized_first_entry_has_its_own_page(client, stored, monkeypatch, settings, collections, repeated):
    other = distinct_pair(stored, monkeypatch, collections=collections)
    equal_budgets(monkeypatch, settings)
    for _ in range(3):
        chunk = stored.chunk
        if not repeated:
            chunk = models.CollectionItemChunk(uid=uid(), collection=stored.col)
            chunk.chunkFile.save("IGNORED", ContentFile(BODY))
        models.RevisionChunkRelation.objects.create(chunk=chunk, revision=stored.rev)

    path = API + "/" if collections else f"{API}/{stored.col.uid}/item/"

    def page(**params):
        reply = client.get(path, params={"withCollection": True, **params}, headers=headers(stored))
        assert reply.status_code == 200
        return msgpack_decode(reply.content)

    first = page()
    assert not first["done"]
    assert first["stoken"] == stored.rev.stoken.uid
    [entry] = first["data"]
    content = entry.get("item", entry)["content"]
    assert bodies(content) == [BODY, BODY, BODY, None]
    assert content["chunks"][-1][0] == chunk.uid
    second = page(stoken=first["stoken"])
    assert second["done"]
    [entry] = second["data"]
    item = entry.get("item", entry)
    assert item["uid"] == other.uid
    assert bodies(item["content"]) == [BODY]


def test_equal_budgets_allow_history_and_websocket_to_continue(client, stored, monkeypatch, settings):
    from etebase_server.fastapi.routers.websocket import TicketInner, TicketRequest, send_item_updates

    equal_budgets(monkeypatch, settings)
    models.RevisionChunkRelation.objects.filter(revision=stored.rev).delete()
    models.RevisionChunkRelation.objects.create(chunk=stored.chunk, revision=stored.rev)
    stored.rev.current = None
    stored.rev.save(update_fields=["current"])
    latest = revision(stored.item, stored.chunk, copies=5)
    path = f"{API}/{stored.col.uid}/item/{stored.item.uid}/revision/"
    first = msgpack_decode(client.get(path, headers=headers(stored)).content)
    assert not first["done"] and first["iterator"] == latest.uid
    assert bodies(first["data"][0]) == [BODY] * 3 + [None] * 2
    second = msgpack_decode(client.get(path, params={"iterator": latest.uid}, headers=headers(stored)).content)
    assert second["done"] and second["data"][0]["uid"] == stored.rev.uid
    assert bodies(second["data"][0]) == [BODY]

    other = models.CollectionItem.objects.create(uid=uid(), collection=stored.col, version=1)
    revision(other, stored.chunk)
    frames = []

    class Socket:
        path_params = {}

        async def send_bytes(self, data):
            frames.append(msgpack_decode(data))

    ticket = TicketInner(user=stored.user.pk, req=TicketRequest(collection=stored.col.uid), token_id=stored.token.pk)
    assert asyncio.run(send_item_updates(Socket(), stored.col, stored.user, None, ticket))
    assert [frame["done"] for frame in frames] == [False, True]
    assert frames[0]["stoken"] == latest.stoken.uid
    assert bodies(frames[0]["data"][0]["content"]) == [BODY] * 3 + [None] * 2
    assert frames[1]["data"][0]["uid"] == other.uid
    assert bodies(frames[1]["data"][0]["content"]) == [BODY]


def test_oversized_single_answer_fails_without_a_cursor(client, stored, monkeypatch, settings):
    from etebase_server.fastapi import utils

    monkeypatch.setattr(utils, "MAX_INLINE_CHUNK_BYTES", len(BODY) - 1)
    settings.ETEBASE_MAX_REQUEST_BYTES = len(BODY) - 1
    path = f"{API}/{stored.col.uid}/item/{stored.item.uid}/"
    reply = client.get(path, headers=headers(stored))
    assert reply.status_code == 413
    assert msgpack_decode(reply.content)["code"] == "response_too_large"
