"""The backup file holds exactly what the account can sync, as stored, from one moment."""

import hashlib
import os
import struct
import tracemalloc
from concurrent.futures import ThreadPoolExecutor
from io import BytesIO
from pathlib import Path

import pytest
from django.core.files.base import ContentFile
from django.db import connection

from etebase_server.django import models
from etebase_server.fastapi import conftest, hosted, test_list_limits
from etebase_server.fastapi.conftest import decode_response
from etebase_server.fastapi.test_list_limits import (
    COLLECTION_PREFIX,
    _add_collection,
    _add_item,
    _add_member,
    _add_revision,
    _token,
    _uid,
)
from etebase_server.fastapi.utils import msgpack_decode

from . import snapshot

pytestmark = pytest.mark.django_db(transaction=True)
client = test_list_limits.client
user_factory = conftest.user_factory
user_salt = conftest.user_salt
signing_key = conftest.signing_key
login_pubkey = conftest.login_pubkey
encryption_pubkey = conftest.encryption_pubkey

MIB = 1024 * 1024


@pytest.fixture(autouse=True)
def media(settings, tmp_path):
    settings.MEDIA_ROOT = str(tmp_path)


@pytest.fixture
def alice(user_factory):
    user = user_factory("alice-login", "alice@example.com")
    models.UserInfo.objects.filter(pk=user.pk).update(encryptedContent=b"alice wrapped key")
    return user


@pytest.fixture
def bob(user_factory):
    return user_factory("bob-login", "bob@example.com")


def add_chunk(item, data):
    chunk = models.CollectionItemChunk(uid=_uid("chunk"), collection=item.collection)
    chunk.chunkFile.save("IGNORED", ContentFile(data))
    link_chunk(item, chunk)
    return chunk


def add_sparse_chunk(item, size):
    chunk = add_chunk(item, b"")
    os.truncate(chunk.chunkFile.path, size)
    return chunk


def link_chunk(item, chunk):
    models.RevisionChunkRelation.objects.create(chunk=chunk, revision=item.revisions.get(current=True))


def add_item(collection, *contents):
    item = _add_item(collection, _uid("item"))
    for data in contents:
        add_chunk(item, data)
    return item


def replace_revision(item, deleted=False):
    item.revisions.filter(current=True).update(current=None)
    revision = _add_revision(item)
    models.CollectionItemRevision.objects.filter(pk=revision.pk).update(deleted=deleted)


def raw_backup(user, stream=None, max_bytes=1024 * MIB):
    stream = stream or BytesIO()
    size, sha256, counts = snapshot.write_backup(user, stream, max_bytes)
    data = stream.getvalue()
    assert (size, sha256) == (len(data), hashlib.sha256(data).hexdigest())
    return data, counts


def parse(data):
    """Reads the file from its bytes alone and checks its own checksum."""
    assert data[:10] == b"SSBACKUP1\n"
    records, position = [], 10
    while position < len(data):
        start = position
        [length] = struct.unpack_from(">I", data, start)
        position = start + 4 + length
        assert position <= len(data)
        records.append(msgpack_decode(data[start + 4 : position]))
    assert records[-1]["sha256"] == hashlib.sha256(data[:start]).digest()
    return records


def backup(user):
    data, counts = raw_backup(user)
    header, *body, end = parse(data)
    assert (header["t"], end["t"]) == ("header", "end")
    collections = [record for record in body if record["t"] == "col"]
    items = [record for record in body if record["t"] == "item"]
    assert len(collections) + len(items) == len(body)
    chunks = [chunk for record in collections for chunk in record["item"]["content"]["chunks"]]
    chunks += [chunk for record in items for chunk in record["content"]["chunks"]]
    assert counts == {
        "collections": len(collections),
        "items": len(items),
        "damaged": sum(content is None for _, content in chunks),
    }
    assert counts.items() <= end.items()
    return collections, items


def uids(records):
    return [record["item"]["uid"] if record["t"] == "col" else record["uid"] for record in records]


def test_layout_and_the_sync_api_shape(client, alice, user_salt):
    first, second = _add_collection(alice), _add_collection(alice)
    add_chunk(first.main_item, b"collection content")
    # Created against uid order, to show that the file is ordered by uid.
    models.CollectionItem.objects.filter(pk=add_item(first, b"one", b"two").pk).update(uid="z" * 30)
    models.CollectionItem.objects.filter(pk=add_item(first).pk).update(uid="a" * 30, encryptionKey=b"item key")
    add_item(second, b"three")

    header, *body, end = parse(raw_backup(alice)[0])

    assert header == {
        "t": "header",
        "format": 1,
        "account": {"version": 1, "salt": user_salt, "encryptedContent": b"alice wrapped key"},
        "kdf": {"alg": "argon2id13", "ops": 4, "mem": 268435456, "saltBytes": 16},
    }
    headers = {"Accept": "application/msgpack", "Authorization": f"Token {_token(alice)}"}

    def listed(path):
        response = client.get(f"{COLLECTION_PREFIX}/{path}", headers=headers)
        assert response.status_code == 200, response.content
        return decode_response(response)["data"]

    expected = []
    for collection in sorted(listed(""), key=lambda entry: entry["item"]["uid"]):
        del collection["stoken"]
        uid = collection["item"]["uid"]
        expected.append({"t": "col", **collection})
        items = sorted(listed(f"{uid}/item/"), key=lambda entry: entry["uid"])
        expected += [{"t": "item", "col": uid, **item} for item in items]
    assert body == expected
    assert [record["t"] for record in body] == ["col", "item", "item", "col", "item"]
    assert [content for _, content in body[2]["content"]["chunks"]] == [b"one", b"two"]
    assert {key: end[key] for key in end if key != "sha256"} == {
        "t": "end", "collections": 2, "items": 3, "damaged": 0,
    }


def test_an_account_without_collections_still_gets_a_file(alice):
    assert backup(alice) == ([], [])


def test_unchanged_data_gives_identical_bytes(alice):
    collection = _add_collection(alice)
    item = add_item(collection, b"one")
    before, _ = raw_backup(alice)
    assert raw_backup(alice)[0] == before
    replace_revision(item)
    assert raw_backup(alice)[0] != before


def test_a_shared_collection_uses_the_members_own_key_and_nothing_else_of_the_sharer(alice, bob):
    shared, private = _add_collection(bob), _add_collection(bob)
    item = add_item(shared, b"shared content")
    add_item(private, b"private content")
    shared.members.update(encryptionKey=b"bob's key for the shared one")
    private.members.update(encryptionKey=b"bob's key for the private one")
    models.UserInfo.objects.filter(pk=bob.pk).update(encryptedContent=b"bob wrapped key", salt=b"bob salt")
    member = _add_member(shared, alice, models.AccessLevels.READ_ONLY)
    models.CollectionMember.objects.filter(pk=member.pk).update(encryptionKey=b"alice's key")

    [collection], [entry] = backup(alice)

    assert collection["item"]["uid"] == entry["col"] == shared.uid
    assert collection["collectionKey"] == b"alice's key"
    assert collection["collectionType"] == bytes(member.collectionType.uid)
    assert collection["accessLevel"] == models.AccessLevels.READ_ONLY
    assert entry["uid"] == item.uid
    assert entry["content"]["chunks"][0][1] == b"shared content"

    data, _ = raw_backup(alice)
    for secret in (b"bob", b"private content", private.uid.encode(), b"alice-login", b"alice@example.com"):
        assert secret not in data
    assert bytes(models.UserInfo.objects.get(pk=alice.pk).loginPubkey) not in data


def test_membership_that_ended_and_pending_invitations_are_left_out(alice, bob):
    left, invited = _add_collection(bob), _add_collection(bob)
    _add_member(left, alice, models.AccessLevels.READ_WRITE).revoke()
    models.CollectionInvitation.objects.create(
        uid=_uid("invite"), user=alice, fromMember=invited.members.get(), signedEncryptionKey=b"invitation key"
    )
    assert backup(alice) == ([], [])


def test_deleted_and_old_data_is_left_out(alice):
    kept, deleted_collection = _add_collection(alice), _add_collection(alice)
    add_item(deleted_collection, b"in a deleted collection")
    replace_revision(deleted_collection.main_item, deleted=True)
    # Its older revision is still a live one.
    replace_revision(add_item(kept, b"deleted item"), deleted=True)
    edited = add_item(kept, b"old text")
    replace_revision(edited)
    add_chunk(edited, b"new text")
    restored = add_item(kept)
    replace_revision(restored, deleted=True)
    replace_revision(restored)

    collections, items = backup(alice)

    assert uids(collections) == [kept.uid]
    assert uids(items) == [edited.uid, restored.uid]
    assert [content for _, content in items[0]["content"]["chunks"]] == [b"new text"]
    data, _ = raw_backup(alice)
    for gone in (b"in a deleted collection", b"deleted item", b"old text"):
        assert gone not in data


def test_hosted_access_limits_what_is_included(alice, bob, user_factory, monkeypatch):
    carol = user_factory("carol-login", "carol@example.com")
    own, chosen, other, from_free = (_add_collection(user) for user in (alice, bob, bob, carol))
    for collection in (chosen, other, from_free):
        _add_member(collection, alice, models.AccessLevels.READ_WRITE)
    plans = {alice.pk: "premium", bob.pk: "premium", carol.pk: "free"}
    for pk in plans:
        models.HostedAccount.objects.create(user_id=pk, legacy=False)

    def lookup(pk):
        assert not connection.in_atomic_block, "plans must not be looked up inside the snapshot"
        return plans[pk]

    monkeypatch.setattr(hosted, "enabled", lambda: True)
    monkeypatch.setattr(hosted, "_lookup", lookup)

    assert uids(backup(alice)[0]) == [own.uid, chosen.uid, other.uid]
    plans[alice.pk] = "free"
    assert uids(backup(alice)[0]) == [own.uid]
    chosen.members.filter(user=alice).update(preferred=True)
    assert uids(backup(alice)[0]) == [own.uid, chosen.uid]

    original_choice = hosted.incoming_choice

    def snapshot_choice(pk):
        assert connection.in_atomic_block
        return original_choice(pk)

    monkeypatch.setattr(hosted, "incoming_choice", snapshot_choice)
    chosen.members.filter(user=alice).update(preferred=False)
    other.members.filter(user=alice).update(preferred=True)
    assert uids(backup(alice)[0]) == [own.uid, other.uid]


def test_backup_leaves_out_the_share_of_an_undecided_owner(alice, bob, monkeypatch):
    own = _add_collection(alice)
    _add_member(_add_collection(bob), alice, models.AccessLevels.READ_WRITE)
    failure = hosted.Undecided

    def lookup(pk):
        if pk == bob.pk:
            raise failure()
        return "premium"

    monkeypatch.setattr(hosted, "enabled", lambda: True)
    monkeypatch.setattr(hosted, "plan", lookup)
    assert uids(backup(alice)[0]) == [own.uid]
    failure = hosted.unavailable
    with pytest.raises(hosted.HttpError) as error:
        backup(alice)
    assert error.value.status_code == 503


def test_inactive_share_owner_needs_no_plan_for_backup(alice, bob, monkeypatch):
    own = _add_collection(alice)
    _add_member(_add_collection(bob), alice, models.AccessLevels.READ_WRITE)
    bob.is_active = False
    bob.save(update_fields=["is_active"])

    def lookup(pk):
        if pk == bob.pk:
            raise hosted.unavailable()
        return "premium"

    monkeypatch.setattr(hosted, "enabled", lambda: True)
    monkeypatch.setattr(hosted, "plan", lookup)
    assert uids(backup(alice)[0]) == [own.uid]


def test_new_share_owner_after_plan_lookup_requires_a_fresh_snapshot(alice, bob, user_factory, monkeypatch):
    carol = user_factory("carol-login", "carol@example.com")
    _add_member(_add_collection(bob), alice, models.AccessLevels.READ_WRITE)
    new_share = _add_collection(carol)

    def lookup(pk):
        assert not connection.in_atomic_block
        if pk == bob.pk:
            _add_member(new_share, alice, models.AccessLevels.READ_WRITE)
        return "premium"

    monkeypatch.setattr(hosted, "enabled", lambda: True)
    monkeypatch.setattr(hosted, "plan", lookup)
    with pytest.raises(hosted.HttpError) as error:
        backup(alice)
    assert error.value.status_code == 503


def test_a_missing_chunk_file_is_reported_and_the_rest_is_kept(alice):
    collection = _add_collection(alice)
    gone = add_chunk(collection.main_item, b"gone")
    broken = add_item(collection, b"one", b"two")
    lost = broken.collection.chunks.order_by("id").last()
    add_item(collection, b"three")
    for chunk in (gone, lost):
        Path(chunk.chunkFile.path).unlink()

    [entry], items = backup(alice)

    assert entry["item"]["content"]["chunks"] == [[gone.uid, None]]
    assert [[content for _, content in item["content"]["chunks"]] for item in items] == [[b"one", None], [b"three"]]
    assert items[0]["content"]["chunks"][1][0] == lost.uid
    assert raw_backup(alice)[1]["damaged"] == 2


def test_repeated_chunks_are_written_each_time_up_to_the_record_limit(alice, monkeypatch):
    collection = _add_collection(alice)
    item = add_item(collection, b"12345")
    for _ in range(2):
        link_chunk(item, collection.chunks.get())
    add_item(collection, b"next item")

    def contents():
        return [[content for _, content in item["content"]["chunks"]] for item in backup(alice)[1]]

    assert contents() == [[b"12345"] * 3, [b"next item"]]
    monkeypatch.setattr(snapshot, "MAX_ITEM_CHUNK_BYTES", 10)
    assert contents() == [[b"12345", b"12345", None], [b"next item"]]


@pytest.mark.parametrize(
    "sizes,repeats,written",
    [
        ([220 * MIB, 220 * MIB - 1], 0, [True, True]),
        ([220 * MIB, 220 * MIB + 1], 0, [True, False]),
        ([200 * MIB], 3, [True, True, False, False]),
    ],
    ids=["just under", "just over", "one chunk repeated"],
)
def test_no_record_passes_the_format_limit(alice, sizes, repeats, written):
    item = add_item(_add_collection(alice))
    for size in sizes:
        chunk = add_sparse_chunk(item, size)
    for _ in range(repeats):
        link_chunk(item, chunk)

    data, counts = raw_backup(alice)

    [_, _, entry, _] = parse(data)
    assert [content is not None for _, content in entry["content"]["chunks"]] == written
    assert counts["damaged"] == written.count(False)
    # The item's record is shorter than the whole file.
    assert len(data) < snapshot.RECORD_MAX


def test_encoded_record_limit_includes_metadata(monkeypatch):
    stream = BytesIO()
    out = snapshot._Records(stream, 4096)
    record = {"meta": b"a" * 80, "chunks": [b"b" * 440]}
    length = len(snapshot.msgpack_encode(record))
    monkeypatch.setattr(snapshot, "RECORD_MAX", length - 1)
    with pytest.raises(snapshot.TooLarge):
        out.add(record)
    assert not stream.getvalue()
    monkeypatch.setattr(snapshot, "RECORD_MAX", length)
    out.add(record)
    assert len(stream.getvalue()) == length + 4


def test_short_write_cannot_report_success(alice):
    class ShortWrite(BytesIO):
        def write(self, data):
            return super().write(data[:-1])

    with pytest.raises(OSError, match="Incomplete backup write"):
        raw_backup(alice, ShortWrite())


def test_a_file_may_be_exactly_the_allowed_size(alice):
    add_item(_add_collection(alice), b"one")
    data, _ = raw_backup(alice)
    assert raw_backup(alice, max_bytes=len(data))[0] == data
    for max_bytes in (len(data) - 1, len(data) // 2, len(snapshot.MAGIC) - 1, 0):
        stream = BytesIO()
        with pytest.raises(snapshot.TooLarge):
            snapshot.write_backup(alice, stream, max_bytes)
        assert len(stream.getvalue()) <= max_bytes


def test_a_chunk_that_passes_the_allowed_size_is_not_read(alice):
    item = add_item(_add_collection(alice))
    for _ in range(4):
        add_sparse_chunk(item, 8 * MIB)
    tracemalloc.start()
    try:
        with pytest.raises(snapshot.TooLarge):
            snapshot.write_backup(alice, BytesIO(), 20 * MIB)
        _, peak = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()
    assert 16 * MIB < peak < 20 * MIB


@pytest.mark.parametrize("byte_size", [None, 1])
def test_chunk_sizes_come_from_the_files(alice, byte_size):
    chunk = add_chunk(add_item(_add_collection(alice)), b"x" * MIB)
    models.CollectionItemChunk.objects.filter(pk=chunk.pk).update(byte_size=byte_size)
    [item] = backup(alice)[1]
    assert item["content"]["chunks"] == [[chunk.uid, b"x" * MIB]]
    with pytest.raises(snapshot.TooLarge):
        raw_backup(alice, max_bytes=MIB)


def test_memory_follows_the_largest_item_not_the_account(alice):
    collection = _add_collection(alice)
    for _ in range(12):
        add_item(collection, b"a" * 2 * MIB, b"b" * 2 * MIB)

    with open("/dev/null", "wb") as sink:
        tracemalloc.start()
        try:
            size, _, _ = snapshot.write_backup(alice, sink, 1024 * MIB)
            _, peak = tracemalloc.get_traced_memory()
        finally:
            tracemalloc.stop()

    assert size > 48 * MIB
    assert peak < 24 * MIB


@pytest.mark.postgres_only
def test_writes_during_the_backup_are_not_in_it(alice):
    kept, removed = _add_collection(alice), _add_collection(alice)
    edited = add_item(kept, b"before")
    models.CollectionItem.objects.filter(pk__in=[edited.pk, kept.main_item_id]).update(encryptionKey=b"item key")
    add_item(removed, b"still here")
    before, _ = raw_backup(alice)
    [collection, _], [item, _] = backup(alice)
    assert collection["item"]["encryptionKey"] == item["encryptionKey"] == b"item key"

    def change():
        try:
            replace_revision(edited)
            add_chunk(edited, b"after")
            add_item(kept, b"new item")
            replace_revision(removed.main_item, deleted=True)
        finally:
            connection.close()

    class ChangedAfterHeader(BytesIO):
        changed = False

        def write(self, data):
            if b"encryptedContent" in data:
                with ThreadPoolExecutor(max_workers=1) as pool:
                    pool.submit(change).result(timeout=30)
                self.changed = True
            return super().write(data)

    stream = ChangedAfterHeader()
    assert raw_backup(alice, stream)[0] == before
    assert stream.changed

    collections, items = backup(alice)
    assert uids(collections) == [kept.uid]
    assert [item["content"]["chunks"][0][1] for item in items] == [b"after", b"new item"]
