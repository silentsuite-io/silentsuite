"""Writes one account's encrypted data as a backup file. The server never decrypts any of it.

A file is the magic line and then records: a 4-byte big-endian length and that many bytes of msgpack.

    header   the format version and what a client needs, with the password, to unlock the account key
    col      one collection, in the shape the sync API returns, followed by its items:
    item     one item, in the shape the sync API returns, plus the uid of its collection
    end      the counts, and the SHA-256 of every byte before this record

There is no time, user name or server version inside, so unchanged data gives identical bytes.
"""

import hashlib
import os
import struct
import typing as t

from django.db import connection, transaction

from etebase_server.django import models
from etebase_server.fastapi import hosted
from etebase_server.fastapi.dependencies import build_item_queryset, current_revision_prefetch
from etebase_server.fastapi.routers.collection import CollectionItemOut, CollectionOut
from etebase_server.fastapi.utils import Context, msgpack_encode
from etebase_server.myauth.models import UserType

MAGIC = b"SSBACKUP1\n"
# For readers of the format only. Clients use these fixed values.
KDF = {"alg": "argon2id13", "ops": 4, "mem": 268435456, "saltBytes": 16}
# Rows loaded at once. Chunk files are read one item at a time.
PAGE_SIZE = 50
# Readers refuse a record above 512 MiB, and an item may refer to one stored chunk any number of times.
# The rest of the record (meta and chunk uids) had to fit in one upload request, 64 MiB by default.
MAX_ITEM_CHUNK_BYTES = 440 * 1024 * 1024


class _Records:
    def __init__(self, stream: t.BinaryIO):
        self.stream = stream
        self.sha256 = hashlib.sha256()
        self.size = 0

    def write(self, data: bytes):
        self.stream.write(data)
        self.sha256.update(data)
        self.size += len(data)

    def add(self, record: t.Dict[str, t.Any]):
        body = msgpack_encode(record)
        self.write(struct.pack(">I", len(body)))
        self.write(body)


def _read_chunks(item: models.CollectionItem) -> t.List[t.Tuple[str, t.Optional[bytes]]]:
    """The item's chunks in order. One that is missing, or no longer fits in the record, has no content."""
    chunks: t.List[t.Tuple[str, t.Optional[bytes]]] = []
    room = MAX_ITEM_CHUNK_BYTES
    for relation in item.content.chunks_relation.all():
        content = None
        try:
            with open(relation.chunk.chunkFile.path, "rb") as f:
                if os.fstat(f.fileno()).st_size <= room:
                    content = f.read()
                    room -= len(content)
        except FileNotFoundError:
            pass
        chunks.append((relation.chunk.uid, content))
    return chunks


def _plain_key(item: models.CollectionItem):
    # psycopg2 returns a memoryview, which the serializer's bytes field refuses.
    if item.encryptionKey is not None:
        item.encryptionKey = bytes(item.encryptionKey)


def write_backup(user: UserType, stream: t.BinaryIO) -> t.Tuple[int, str, t.Dict[str, int]]:
    """Write the backup and return the file's size, its hex SHA-256 and the counts of its end record.

    Must not be called inside a transaction. `damaged` counts the chunks written without content.
    """
    # On a hosted server this asks for plans over the network, so it comes before the transaction.
    accessible = hosted.accessible(models.Collection.objects.filter(members__user=user), user.pk)
    # "medium" leaves chunk contents out: the sync API's own reading fails on a missing file and
    # omits repeated chunks above a budget.
    context = Context(user, "medium")
    counts = {"collections": 0, "items": 0, "damaged": 0}
    out = _Records(stream)

    def with_chunks(fields: t.Dict[str, t.Any], item: models.CollectionItem) -> t.Dict[str, t.Any]:
        fields["content"]["chunks"] = chunks = _read_chunks(item)
        counts["damaged"] += sum(content is None for _, content in chunks)
        return fields

    with transaction.atomic(durable=True):
        if connection.vendor == "postgresql":
            with connection.cursor() as cursor:
                cursor.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")

        info = models.UserInfo.objects.get(owner=user)
        out.write(MAGIC)
        out.add(
            {
                "t": "header",
                "format": 1,
                "account": {
                    "version": info.version,
                    "salt": bytes(info.salt),
                    "encryptedContent": bytes(info.encryptedContent),
                },
                "kdf": KDF,
            }
        )
        collections = (
            accessible.filter(main_item__revisions__current=True, main_item__revisions__deleted=False)
            .select_related("main_item")
            .prefetch_related(current_revision_prefetch("main_item__revisions"))
            .order_by("uid")
        )
        for collection in collections.iterator(chunk_size=PAGE_SIZE):
            _plain_key(collection.main_item)
            fields = CollectionOut.from_orm_context(collection, context).model_dump(exclude={"stoken"})
            with_chunks(fields["item"], collection.main_item)
            out.add({"t": "col", **fields})
            counts["collections"] += 1

            items = (
                build_item_queryset(collection)
                # Both conditions in one call, or an old revision could satisfy the second.
                .filter(revisions__current=True, revisions__deleted=False)
                .exclude(pk=collection.main_item_id)
                .order_by("uid")
            )
            for item in items.iterator(chunk_size=PAGE_SIZE):
                _plain_key(item)
                fields = CollectionItemOut.from_orm_context(item, context).model_dump()
                out.add({"t": "item", "col": collection.uid, **with_chunks(fields, item)})
                counts["items"] += 1

    out.add({"t": "end", **counts, "sha256": out.sha256.digest()})
    return out.size, out.sha256.hexdigest(), counts
