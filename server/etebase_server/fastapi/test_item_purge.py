"""Older revisions of a deleted item go only 30 days after the deletion, only for the owner, and only
once the deletion itself is empty. The item's row and its current revision always stay."""

import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path
from queue import Queue
from threading import Event
from types import SimpleNamespace

import pytest
from django.core.files.base import ContentFile
from django.db import connection
from django.db.migrations.executor import MigrationExecutor
from fastapi import BackgroundTasks

from etebase_server.django import models
from etebase_server.fastapi import hosted, hosted_uploads, test_hosted_plan, test_list_limits
from etebase_server.fastapi.conftest import decode_response, msgpack_post
from etebase_server.fastapi.routers import collection as routes
from etebase_server.fastapi.test_list_limits import (
    COLLECTION_PREFIX,
    _add_collection,
    _add_item,
    _add_member,
    _token,
    _uid,
)
from etebase_server.fastapi.test_stoken_commit_order import WAIT, _item, _write
from etebase_server.fastapi.utils import Context

pytestmark = pytest.mark.django_db(transaction=True)
client = test_list_limits.client
account = test_hosted_plan.account
START = datetime(2026, 1, 1, tzinfo=timezone.utc)
DAYS_30 = timedelta(days=30)
PAST_RETENTION = DAYS_30 + timedelta(microseconds=1)


class Book:
    """One collection used through its routes, with a clock the test controls."""

    def __init__(self, client, owner, root):
        self.client, self.owner, self.root = client, owner, Path(root)
        self.now = START
        self.col = _add_collection(owner)
        self.headers = {"Accept": "application/msgpack", "Authorization": f"Token {_token(owner)}"}

    def write(self, uid, content=None, *, chunk=None, deleted=False, etag=None, status=200):
        """Store one revision. `chunk` alone refers to a chunk the server already has."""
        chunks = [] if chunk is None else [(chunk, content)]
        data = {**test_hosted_plan.item(uid, chunks=chunks, deleted=deleted), "etag": etag}
        route = "batch" if etag is None else "transaction"
        response = test_hosted_plan.batch(self.client, self.headers, self.col.uid, [data], route)
        assert response.status_code == status, response.content
        return data["content"]["uid"]

    def deleted(self, content=b"secret"):
        """An item with one live revision, then a deletion that still holds its content."""
        uid, chunk = _uid("item"), _uid("chunk")
        self.write(uid, content, chunk=chunk)
        return uid, chunk, self.write(uid, chunk=chunk, deleted=True)

    def emptied(self):
        """A deletion that is past the retention time and has been emptied by its owner."""
        uid, chunk, etag = self.deleted()
        self.now += PAST_RETENTION
        return uid, chunk, self.write(uid, deleted=True, etag=etag)

    def purge(self, *items, iterator=None, headers=None, status=200, col=None):
        body = {"items": [{"uid": uid, "etag": etag} for uid, etag in items]}
        if iterator is not None:
            body["iterator"] = iterator
        path = f"{COLLECTION_PREFIX}/{(col or self.col).uid}/item/purge/"
        response = msgpack_post(self.client, path, body, headers=headers or self.headers)
        assert response.status_code == status, response.content
        return decode_response(response)

    def listed(self):
        return [(entry["uid"], entry["etag"]) for entry in self.purge()["data"]]

    def get(self, path, **params):
        response = self.client.get(f"{COLLECTION_PREFIX}/{self.col.uid}/{path}", params=params, headers=self.headers)
        assert response.status_code == 200, response.content
        return decode_response(response)

    def revisions(self, uid):
        rows = models.CollectionItemRevision.objects.filter(item__uid=uid).order_by("id")
        return list(rows.values_list("uid", flat=True))

    def deleted_at(self, uid):
        return models.CollectionItemRevision.objects.get(item__uid=uid, current=True).deleted_at

    def stored(self):
        """Everything a purge could touch."""
        return (
            list(models.CollectionItemRevision.objects.order_by("id").values()),
            list(models.RevisionChunkRelation.objects.order_by("id").values()),
            list(models.CollectionItemChunk.objects.order_by("id").values()),
            sorted(path for path in self.root.rglob("*") if path.is_file()),
        )


def _use_clock(monkeypatch, book):
    monkeypatch.setattr(routes, "timezone", SimpleNamespace(now=lambda: book.now))
    return book


@pytest.fixture
def book(client, user_factory, settings, tmp_path, monkeypatch):
    settings.MEDIA_ROOT = str(tmp_path)
    return _use_clock(monkeypatch, Book(client, user_factory("purge-owner", "purge-owner@example.com"), tmp_path))


def test_clock_starts_at_the_first_deletion_and_a_live_revision_clears_it(book):
    uid, chunk = _uid("item"), _uid("chunk")
    book.write(uid, b"secret", chunk=chunk)
    assert book.deleted_at(uid) is None
    for deletion_chunk in (chunk, chunk, None):  # Deleted, deleted again, emptied.
        book.write(uid, chunk=deletion_chunk, deleted=True)
        assert book.deleted_at(uid) == START
        book.now += timedelta(days=20)
    book.write(uid, chunk=chunk)
    assert book.deleted_at(uid) is None
    book.write(uid, deleted=True)
    assert book.deleted_at(uid) == book.now
    arrives_deleted = _uid("item")
    book.write(arrives_deleted, deleted=True)
    assert book.deleted_at(arrives_deleted) == book.now


def test_thirty_days_are_exact(book):
    uid, _, etag = book.deleted()
    etag = book.write(uid, deleted=True, etag=etag)
    book.now = START + DAYS_30 - timedelta(seconds=1)
    before = book.stored()
    assert book.purge((uid, etag))["data"] == []
    assert book.stored() == before
    book.now = START + DAYS_30
    assert book.purge((uid, etag))["data"] == []
    assert book.stored() == before
    book.now += timedelta(microseconds=1)
    assert book.listed() == [(uid, etag)]
    assert book.purge((uid, etag))["data"] == []
    assert book.revisions(uid) == [etag]


def test_deletion_without_a_time_gets_the_full_retention_from_the_first_request(book):
    uid, _, etag = book.deleted()
    etag = book.write(uid, deleted=True, etag=etag)
    models.CollectionItemRevision.objects.filter(uid=etag).update(deleted_at=None)
    book.now += timedelta(days=100)
    first_request = book.now
    assert book.purge((uid, etag))["data"] == []
    assert book.deleted_at(uid) == first_request
    assert len(book.revisions(uid)) == 3
    book.now += DAYS_30 - timedelta(seconds=1)
    assert book.listed() == []
    book.now += timedelta(seconds=1)
    assert book.listed() == []
    book.now += timedelta(microseconds=1)
    assert book.listed() == [(uid, etag)]


@pytest.mark.parametrize("deleted", [True, False])
def test_revision_from_an_older_server_restarts_the_clock(book, deleted):
    uid, _, _ = book.deleted()
    item = models.CollectionItem.objects.get(uid=uid)
    item.revisions.filter(current=True).update(current=None)
    # The older version does not know the column, so it stays NULL.
    models.CollectionItemRevision.objects.create(
        uid=_uid("rev"), stoken=models.Stoken.objects.create(), item=item, meta=b"{}", current=True, deleted=deleted
    )
    book.now += timedelta(days=100)
    assert book.listed() == []
    etag = book.write(uid, deleted=True)
    assert book.deleted_at(uid) == book.now
    assert book.purge((uid, etag))["data"] == []
    assert len(book.revisions(uid)) == 4


def test_purge_removes_only_the_emptied_items_older_content(book):
    neighbour, neighbour_chunk, neighbour_etag = book.deleted(b"neighbour")
    uid, chunk, etag = book.deleted()
    # Another item's old revision still refers to one of this item's chunks.
    shared, borrower = _uid("chunk"), _uid("item")
    book.write(uid, b"shared", chunk=shared)
    book.write(borrower, chunk=shared)
    book.write(borrower)
    book.write(uid, deleted=True)
    book.now += PAST_RETENTION
    listed = book.listed()
    assert [entry[0] for entry in listed] == [neighbour, uid]
    etag = book.write(uid, deleted=True, etag=dict(listed)[uid])
    path = Path(models.CollectionItemChunk.objects.get(uid=chunk).chunkFile.path)
    assert path.read_bytes() == b"secret"
    stokens = models.Stoken.objects.count()

    assert book.purge((uid, etag)) == {
        "data": [{"uid": neighbour, "etag": neighbour_etag}], "iterator": neighbour, "done": True,
    }
    assert book.revisions(uid) == [etag]
    assert book.deleted_at(uid) == START
    assert not path.exists()
    assert set(book.col.chunks.values_list("uid", flat=True)) == {neighbour_chunk, shared}
    assert {file.read_bytes() for file in book.root.rglob("*") if file.is_file()} == {b"neighbour", b"shared"}
    assert (len(book.revisions(neighbour)), len(book.revisions(borrower))) == (2, 2)
    assert models.Stoken.objects.count() == stokens
    before = book.stored()
    book.purge((uid, etag))
    assert book.stored() == before


@pytest.mark.parametrize("case", ["etag", "live", "content", "main", "unknown"])
def test_items_that_no_longer_match_are_left_alone(book, case):
    if case == "content":
        uid, _, etag = book.deleted()
        book.now += PAST_RETENTION
    else:
        uid, _, etag = book.emptied()
    if case == "etag":
        etag = book.revisions(uid)[0]
    elif case == "live":
        etag = book.write(uid)
    elif case == "main":
        uid, etag = book.col.uid, book.col.etag
    elif case == "unknown":
        uid = _uid("item")
    before = book.stored()
    book.purge((uid, etag))
    assert book.stored() == before


def test_only_the_owner_can_purge(book, user_factory):
    uid, _, etag = book.emptied()
    models.CollectionItemRevision.objects.filter(uid=etag).update(deleted_at=None)
    before = book.stored()
    users = [user_factory("purge-stranger", "stranger@example.com")]
    for level in models.AccessLevels:
        member = user_factory(f"purge-member-{level}", f"member-{level}@example.com")
        _add_member(book.col, member, level)
        users.append(member)
    for user in users:
        headers = {"Accept": "application/msgpack", "Authorization": f"Token {_token(user)}"}
        assert book.purge((uid, etag), headers=headers, status=404)["code"] == "does_not_exist"
    assert book.stored() == before


def test_deleted_collection_and_off_switch_refuse(book, settings):
    uid, _, etag = book.emptied()
    settings.ETEBASE_ITEM_PURGE_ENABLED = False
    before = book.stored()
    book.purge((uid, etag), status=404)
    assert book.stored() == before
    settings.ETEBASE_ITEM_PURGE_ENABLED = True
    book.write(book.col.uid, deleted=True)
    book.now += PAST_RETENTION
    before = book.stored()
    book.purge((uid, etag), status=404)
    assert book.stored() == before


def test_request_size_is_bounded(book, monkeypatch):
    monkeypatch.setattr(routes, "MAX_BULK_ITEMS", 2)
    items = [(_uid("item"), _uid("rev")) for _ in range(3)]
    assert book.purge(*items, status=400)["code"] == "too_many_items"
    assert book.purge(*items[:2]) == {"data": [], "iterator": None, "done": True}
    path = f"{COLLECTION_PREFIX}/{book.col.uid}/item/purge/"
    assert msgpack_post(book.client, path, {}, headers=book.headers).status_code == 422


def test_pages_move_past_items_that_stay(book, monkeypatch):
    monkeypatch.setattr(routes, "PURGE_PAGE_SIZE", 2)
    expected = [book.deleted()[0] for _ in range(5)]
    book.now += PAST_RETENTION
    seen, iterator, done = [], None, False
    while not done:
        page = book.purge(iterator=iterator)
        assert 0 < len(page["data"]) <= 2
        seen += [entry["uid"] for entry in page["data"]]
        iterator, done = page["iterator"], page["done"]
    assert seen == expected


def test_failed_request_changes_nothing(book):
    uid, _, etag = book.emptied()
    before = book.stored()
    book.purge((uid, etag), iterator=_uid("item"), status=404)
    assert book.stored() == before


def test_failed_file_deletion_does_not_fail_the_request(book, monkeypatch):
    uid, _, etag = book.emptied()

    def fail(name):
        raise OSError("synthetic storage failure")

    monkeypatch.setattr(hosted_uploads.storage, "delete", fail)
    book.purge((uid, etag))
    assert book.revisions(uid) == [etag]
    assert not book.col.chunks.exists()


def test_devices_with_an_older_cursor_still_learn_about_the_deletion(book):
    uid, chunk = _uid("item"), _uid("chunk")
    live = book.write(uid, b"secret", chunk=chunk)
    synced = book.get("item/")["stoken"]
    etag = book.write(uid, chunk=chunk, deleted=True)
    book.now += PAST_RETENTION
    etag = book.write(uid, deleted=True, etag=etag)
    current = book.get("item/")["stoken"]
    book.purge((uid, etag))

    page = book.get("item/", stoken=synced)
    assert [(entry["uid"], entry["content"]["uid"], entry["content"]["deleted"]) for entry in page["data"]] == [
        (uid, etag, True)
    ]
    assert page["stoken"] == current
    assert book.get("item/", stoken=current)["data"] == []
    path = f"{COLLECTION_PREFIX}/{book.col.uid}/item"
    response = msgpack_post(book.client, f"{path}/fetch_updates/", [{"uid": uid, "etag": live}], headers=book.headers)
    assert [entry["content"]["uid"] for entry in decode_response(response)["data"]] == [etag]
    response = book.client.get(f"{COLLECTION_PREFIX}/", headers=book.headers)
    assert [entry["stoken"] for entry in decode_response(response)["data"]] == [current]

    assert [revision["uid"] for revision in book.get(f"item/{uid}/revision/")["data"]] == [etag]
    # A history page that was open during the purge ends with the ordinary "not found".
    response = book.client.get(f"{path}/{uid}/revision/", params={"iterator": live}, headers=book.headers)
    assert response.status_code == 404


def test_same_content_can_be_uploaded_again_after_a_purge(book):
    uid, chunk, etag = book.emptied()
    book.purge((uid, etag))
    book.write(uid, b"secret", chunk=chunk)
    assert book.get(f"item/{uid}/")["content"]["chunks"] == [[chunk, b"secret"]]


def test_hosted_purge_scope_is_checked_on_listing_and_confirmation(client, account, settings, monkeypatch, tmp_path):
    owner, _, plans = account
    plans[owner.pk] = "premium"
    book = _use_clock(monkeypatch, Book(client, owner, tmp_path))
    uid, _, etag = book.emptied()
    path = f"{COLLECTION_PREFIX}/{book.col.uid}/item/purge/"
    headers = {**book.headers, "Origin": "https://app.silentsuite.io"}
    body = {"items": [], "client": "web-v1"}
    before = book.stored()
    for scope in ("", "invalid", "0"):
        settings.ETEBASE_HOSTED_ITEM_PURGE_SCOPE = scope
        assert msgpack_post(client, path, body, headers=headers).status_code == 404
    settings.ETEBASE_HOSTED_ITEM_PURGE_SCOPE = str(owner.pk)
    assert msgpack_post(client, path, body, headers=book.headers).status_code == 404
    other = {**headers, "Origin": "https://example.org"}
    assert msgpack_post(client, path, body, headers=other).status_code == 404
    assert msgpack_post(client, path, {"items": []}, headers=headers).status_code == 404
    assert msgpack_post(client, path, body, headers=headers).status_code == 200
    body["items"] = [{"uid": uid, "etag": etag}]
    settings.ETEBASE_ITEM_PURGE_ENABLED = False
    assert msgpack_post(client, path, body, headers=headers).status_code == 404
    assert book.stored() == before
    settings.ETEBASE_ITEM_PURGE_ENABLED = True
    settings.ETEBASE_HOSTED_ITEM_PURGE_SCOPE = "all"
    assert msgpack_post(client, path, body, headers=headers).status_code == 200
    assert book.revisions(uid) == [etag]


def test_hosted_upload_prepared_before_a_purge_can_be_retried(client, account, monkeypatch, tmp_path, settings):
    settings.ETEBASE_HOSTED_ITEM_PURGE_SCOPE = "all"
    owner, _, plans = account
    plans[owner.pk] = "premium"
    book = _use_clock(monkeypatch, Book(client, owner, tmp_path))
    uid, chunk, etag = book.emptied()
    chunk_payloads = hosted.chunk_payloads

    def purge_after_preparing(items, collection):
        payloads = chunk_payloads(items, collection)
        assert payloads == {}, "the chunk still exists, so nothing is staged"
        purged = routes.ItemPurgeIn(client="web-v1", items=[routes.ItemDepIn(uid=uid, etag=etag)])
        routes.item_purge(purged, book.col.uid, owner, origin="https://app.silentsuite.io")
        return payloads

    with monkeypatch.context() as patch:
        patch.setattr(hosted, "chunk_payloads", purge_after_preparing)
        book.write(uid, b"secret", chunk=chunk, status=503)
    assert book.revisions(uid) == [etag]
    book.write(uid, b"secret", chunk=chunk)
    assert book.get(f"item/{uid}/")["content"]["chunks"] == [[chunk, b"secret"]]


def test_missing_file_is_tolerated_only_for_a_current_deletion(book):
    uid, chunk, etag = book.deleted()
    row = models.CollectionItemRevision.objects.get(uid=etag)
    Path(models.CollectionItemChunk.objects.get(uid=chunk).chunkFile.path).unlink()

    [entry] = book.get("item/")["data"]
    assert entry["content"]["deleted"] and entry["content"]["chunks"] == [[chunk, None]]
    with pytest.raises(FileNotFoundError):  # The older live revision.
        book.get(f"item/{uid}/revision/")
    # The deletion was replaced after this read loaded it.
    book.write(uid, deleted=True, etag=etag)
    with pytest.raises(FileNotFoundError):
        routes.CollectionItemRevisionInOut.from_orm_context(row, Context(book.owner, "auto"))
    book.write(uid, chunk=chunk)
    with pytest.raises(FileNotFoundError):  # A current live revision.
        book.get("item/")


def _waits_for(first_pid, second_pid, second):
    deadline = time.monotonic() + WAIT
    with connection.cursor() as cursor:
        while time.monotonic() < deadline:
            if second.done():
                second.result()
                return False
            cursor.execute("SELECT %s = ANY(pg_blocking_pids(%s))", [first_pid, second_pid])
            if cursor.fetchone()[0]:
                return True
            time.sleep(0.01)
    pytest.fail("the second writer neither finished nor waited for the first one")


@pytest.mark.postgres_only
@pytest.mark.parametrize("purge_first", [True, False])
@pytest.mark.parametrize("change", ["live", "delete", "chunk", "purge"])
def test_purge_and_other_writes_take_turns(book, change, purge_first):
    uid, chunk, etag = book.emptied()
    kept = book.revisions(uid)
    # Before the purge the server still has this chunk and refuses a second upload of it.
    uploaded = chunk if purge_first else _uid("chunk")
    written = _uid("rev")

    def purge():
        request = routes.ItemPurgeIn(items=[routes.ItemDepIn(uid=uid, etag=etag)])
        routes.item_purge(request, book.col.uid, book.owner)

    def other():
        if change == "purge":
            purge()
        elif change == "chunk":
            # The plain function: its wrappers would close the connection that _write watches.
            routes.chunk_save.func.__wrapped__(uploaded, book.col, ContentFile(b"secret"), book.owner)
        else:
            item = _item(uid, written)
            item.content.deleted = change == "delete"
            item.content.chunks = [(chunk, b"secret")] if change == "live" else []
            batch = routes.ItemBatchIn(items=[item])
            routes.item_bulk_common(batch, book.owner, None, book.col.uid, False, BackgroundTasks())

    calls = [purge, other] if purge_first else [other, purge]
    first_ready, second_ready, release = Queue(), Queue(), Event()
    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(_write, calls[0], first_ready, release=release)
        try:
            first_pid = first_ready.get(timeout=WAIT)
            second = pool.submit(_write, calls[1], second_ready)
            waited = _waits_for(first_pid, second_ready.get(timeout=WAIT), second)
        finally:
            release.set()
        first.result(timeout=WAIT)
        second.result(timeout=WAIT)
    assert waited, "the second writer must wait for the first one's transaction"

    expected = [etag] if purge_first or change in ("chunk", "purge") else kept
    if change in ("live", "delete"):
        expected = [*expected, written]
    assert book.revisions(uid) == expected
    assert book.deleted_at(uid) == (None if change == "live" else START)
    if change == "live":
        assert book.get(f"item/{uid}/")["content"]["chunks"] == [[chunk, b"secret"]]
    if change == "chunk":
        [row] = book.col.chunks.all()
        assert row.uid == uploaded and Path(row.chunkFile.path).read_bytes() == b"secret"


@pytest.mark.parametrize("database", ["sqlite", pytest.param("postgresql", marks=pytest.mark.postgres_only)])
def test_upgrade_with_existing_rows_and_an_older_image_afterwards(user_factory, database):
    assert connection.vendor == database
    item = _add_item(_add_collection(user_factory()), _uid("item"))
    revisions = models.CollectionItemRevision.objects.filter(item=item)
    revisions.update(deleted=True)
    before = revisions.get().uid
    executor = MigrationExecutor(connection)
    latest = executor.loader.graph.leaf_nodes()
    previous = ("django_etebase", "0049_calendar_wake")
    targets = [node for node in latest if node[0] != previous[0]] + [previous]
    old = executor.loader.project_state(targets).apps
    try:
        executor.migrate(targets)
    finally:
        MigrationExecutor(connection).migrate(latest)
    assert (revisions.get().uid, revisions.get().deleted_at) == (before, None)

    revisions.update(current=None)
    old.get_model("django_etebase", "CollectionItemRevision").objects.create(
        uid=_uid("rev"), item_id=item.pk, stoken_id=models.Stoken.objects.create().pk, meta=b"{}", deleted=True
    )
    assert revisions.get(current=True).deleted_at is None
