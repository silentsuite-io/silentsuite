"""Reserve hosted storage under the sync lock. Write and reclaim files outside it."""

import os
import secrets
from contextlib import contextmanager
from datetime import timedelta
from pathlib import Path

from django.core.files.base import ContentFile
from django.db import connection, transaction
from django.db.models import Sum
from django.utils import timezone

from etebase_server.django import models

from . import hosted

# Bound outstanding work independently of the live allowance and individual HTTP body limit.
GLOBAL_BYTES = 1024 * 1024 * 1024
GLOBAL_CHUNKS = 4096
# Room for two default 64 MiB request bodies and multiple 200-item batches
# without letting one owner exhaust the pool with either large or tiny files.
OWNER_BYTES = 128 * 1024 * 1024
OWNER_CHUNKS = 1024
storage = models.CollectionItemChunk._meta.get_field("chunkFile").storage


def discard(name):
    if not models.CollectionItemChunk.objects.filter(chunkFile=name).exists():
        storage.delete(name)


def expire():
    now = timezone.now()
    # Only pending rows and never-linked standalone uploads qualify. Retained
    # historical revisions still own their data, even when no longer current.
    with models.stoken_write_transaction():
        pending = list(models.HostedUpload.objects.filter(expires__lte=now, owner__is_active=True).values_list("name", flat=True)[:500])
        expired = models.CollectionItemChunk.objects.filter(staged_until__lte=now, collection__owner__is_active=True, revisions_relation__isnull=True)
        files = list(expired.values_list("chunkFile", flat=True)[:500])
        if pending:
            models.HostedUpload.objects.filter(name__in=pending).delete()
        if files:
            expired.filter(chunkFile__in=files).delete()
        for path in pending + files:
            transaction.on_commit(lambda name=path: discard(name), robust=True)


def reserve(owner_id, payloads, free):
    expire()
    with models.stoken_write_transaction():
        hosted.require_active(owner_id)
        existing = models.HostedUpload.objects.all()
        staged = models.CollectionItemChunk.objects.filter(staged_until__isnull=False)
        incoming = sum(len(content) for content in payloads.values())
        owner_bytes = hosted.LIMIT if free else OWNER_BYTES
        # Count all outstanding work, even after a plan change. Free requests
        # cannot consume the last quarter of either shared resource.
        shared_bytes = GLOBAL_BYTES * 3 // 4 if free else GLOBAL_BYTES
        shared_chunks = GLOBAL_CHUNKS * 3 // 4 if free else GLOBAL_CHUNKS
        for size_limit, chunk_limit, reserved, waiting, error in (
            (owner_bytes, OWNER_CHUNKS, existing.filter(owner_id=owner_id),
             staged.filter(collection__owner_id=owner_id), hosted.limited),
            (shared_bytes, shared_chunks, existing, staged, hosted.unavailable),
        ):
            size = reserved.aggregate(total=Sum("size"))["total"] or 0
            size += waiting.aggregate(total=Sum("byte_size"))["total"] or 0
            if incoming + size > size_limit or reserved.count() + waiting.count() + len(payloads) > chunk_limit:
                raise error()
        expires = timezone.now() + timedelta(minutes=10)
        names = {uid: f"user_{owner_id}/uploads/{secrets.token_hex(32)}" for uid in payloads}
        models.HostedUpload.objects.bulk_create([
            models.HostedUpload(name=name, owner_id=owner_id, size=len(payloads[uid]), expires=expires)
            for uid, name in names.items()
        ])
    return names


def claim(owner_id, names):
    if names:
        claimed, _ = models.HostedUpload.objects.filter(
            name__in=names.values(), expires__gt=timezone.now(), owner_id=owner_id
        ).delete()
        if claimed != len(names):
            raise hosted.unavailable()


@contextmanager
def prepare(owner_id, payloads, *, free=False):
    if not payloads:
        yield {}
        return
    with upload_guard(owner_id, shared=True), media_guard(owner_id, shared=True), _prepare(owner_id, payloads, free) as names:
        yield names


@contextmanager
def _prepare(owner_id, payloads, free):
    names = reserve(owner_id, payloads, free)
    rows = models.HostedUpload.objects.filter(name__in=names.values())
    try:
        for uid, name in names.items():
            saved = storage.save(name, ContentFile(payloads[uid]))
            if saved != name:
                storage.delete(saved)
                raise hosted.unavailable()
            if storage.size(name) != len(payloads[uid]):
                raise hosted.unavailable()
        yield names
    finally:
        # Recheck committed references even after an uncertain database commit.
        retained = set(models.CollectionItemChunk.objects.filter(chunkFile__in=names.values()).values_list("chunkFile", flat=True))
        for name in set(names.values()) - retained:
            storage.delete(name)
        rows.delete()


@contextmanager
def upload_guard(owner_id, *, shared):
    """Cover storage I/O outside transactions. A dead worker releases its PostgreSQL session lock."""
    if connection.vendor != "postgresql":
        yield
        return
    suffix = "_shared" if shared else ""
    key = [0x45524153, owner_id]
    with connection.cursor() as cursor:
        cursor.execute(f"SELECT pg_try_advisory_lock{suffix}(%s, %s)", key)
        if not cursor.fetchone()[0]:
            raise hosted.unavailable()
    try:
        yield
    finally:
        with connection.cursor() as cursor:
            cursor.execute(f"SELECT pg_advisory_unlock{suffix}(%s, %s)", key)


@contextmanager
def media_guard(owner_id, *, shared):
    """A PostgreSQL disconnect can release the advisory lock during storage.save."""
    if connection.vendor != "postgresql":
        yield
        return
    import fcntl

    directory = Path(storage.path(f"user_{owner_id}"))
    if shared:
        hosted.require_active(owner_id)
        directory.mkdir(parents=True, exist_ok=True)
    try:
        fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    except FileNotFoundError:
        if shared:
            raise hosted.unavailable() from None
        yield
        return
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_NB | (fcntl.LOCK_SH if shared else fcntl.LOCK_EX))
        except BlockingIOError:
            raise hosted.unavailable() from None
        yield
    finally:
        os.close(fd)
