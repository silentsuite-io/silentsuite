"""One retryable step per Billing call. No remote effects or file operations in a transaction."""

import os
from datetime import timedelta
from math import ceil
from pathlib import Path, PurePosixPath

from django.apps import apps
from django.contrib.admin.models import LogEntry
from django.contrib.auth import SESSION_KEY
from django.contrib.sessions.models import Session
from django.db import transaction
from django.db.models import F, Q
from django.utils import timezone
from fastapi import HTTPException

from etebase_server.django import models as m
from etebase_server.django.token_auth.models import AuthToken
from etebase_server.hosted_caldav import models as cal
from etebase_server.myauth.models import get_typed_user_model
from etebase_server.outbound_caldav import models as dav

from .hosted_uploads import media_guard, storage, upload_guard
from .utils import claim_names

User = get_typed_user_model()
BATCH = 250
STORAGE_GRACE = timedelta(hours=4)


def check(ok):
    if not ok:
        raise HTTPException(409, "Cannot verify erasure target")


def bound(payload):
    row = m.DeletionOperation.objects.filter(
        pk=payload.operationId, billing_id=payload.billingId, principal=payload.id,
        login_version=payload.loginVersion, epoch=payload.epoch, state__in=("accepted", "erasing", "erased"),
    ).first()
    check(row)
    if row.state != "erased":
        check(User.objects.filter(
            pk=row.principal, is_active=False, userinfo__login_version=row.login_version,
            username__in=m.HeldUsername.objects.filter(operation=row, user=None).values("name"),
        ).exists())
    return row


def drop(query, limit=BATCH):
    ids = list(query.order_by("pk").values_list("pk", flat=True)[:limit])
    if ids:
        query.filter(pk__in=ids).delete()
    return bool(ids)


def backups(pk):
    # The backup app can also be installed with only its stateless snapshot utilities.
    if not apps.is_installed("etebase_server.cloud_backup"):
        return False
    app = apps.get_app_config("cloud_backup")
    if not app.models:
        return False
    config = app.get_model("BackupConfig").objects.select_for_update().filter(pk=pk)
    # Lock even a currently idle row before checking the lease. A concurrent
    # claim might otherwise commit between the check and config deletion.
    current = config.first()
    if current and current.lease_until and current.lease_until > timezone.now():
        return True
    if drop(app.get_model("BackupFile").objects.filter(config_id=pk)):
        return True
    config.delete()  # pre_delete preserves the sealed permission until revocation settles.
    app.get_model("BackupUser").objects.filter(pk=pk).delete()
    if "pendingrevoke" not in app.models:
        return False
    pending = app.get_model("PendingRevoke").objects.filter(user_id=pk)
    expired = pending.select_for_update(skip_locked=True).filter(created_at__lte=timezone.now() - timedelta(hours=24))
    ids = list(expired.order_by("pk").values_list("pk", flat=True)[:BATCH])
    pending.filter(pk__in=ids).delete()
    return pending.exists()


def drain(pk):
    with transaction.atomic():
        check(User.objects.select_for_update().filter(pk=pk, is_active=False).exists())
        jobs = cal.Job.objects.filter(Q(source__owner_id=pk) | Q(discovery__owner_id=pk))
        # exists() replaces the selected Job columns with a constant. PostgreSQL
        # needs the Job target for FOR UPDATE OF across the two nullable joins.
        if jobs.select_for_update(of=("self",)).filter(lease_until__gt=timezone.now()).first() is not None:
            return True
        if cal.AccessLease.objects.filter(pk=pk, claim_until__gt=timezone.now()).exists():
            return True
        return backups(pk)


def notify(recipient, uid):
    m.DeletionRemoval.objects.update_or_create(
        user_id=recipient, uid=uid, defaults={"stoken": m.Stoken.objects.create()}
    )
    m.HostedAccount.objects.filter(pk=recipient).update(revision=F("revision") + 1)


def revoke_one(owner_id, departing, collection=None):
    """Drain one inaccessible grant before membership signals can cascade through its history."""
    from etebase_server.outbound_caldav import control, grants_v2, service

    _, grants = service.lock_grants(owner_id)
    for grant in grants:
        if owner_id != departing:
            if grant.contract_version == 2:
                if not grant.grantsource_set.filter(native_source=collection).exists():
                    continue
            elif collection.uid not in [uid for uid, _ in service.source_specs(grant)]:
                continue
            elif grant.mode == "scheduler" and grant.source_id != collection.pk:
                # The access-loss hook clears busy data but preserves the other calendar's bookings.
                continue
        if grant.contract_version == 2:
            # Fence provider mutations before removing the receipts that link them.
            # Keep scope rows until the normal grant pre_delete hook runs.
            pending = cal.Operation.objects.filter(
                source__owner_id=owner_id, phase__in=("queued", "dispatched"),
                pk__in=dav.DavReceipt.objects.filter(grant=grant).values("operation_id"),
            )
            ids = list(pending.order_by("pk").values_list("pk", flat=True)[:BATCH])
            if ids:
                grants_v2.fence_operations(pending.filter(pk__in=ids), timezone.now())
                return True
            holds = dav.Reservation.objects.filter(grant=grant)
            ids = list(holds.order_by("pk").values_list("pk", flat=True)[:BATCH])
            if ids:
                control.stale_covering(grant)
                grants_v2.detach_holds(holds.filter(pk__in=ids))
                return True
        else:
            control.release_bookings(grant)
        for model in (dav.Pairing, dav.Intent, dav.Resource, dav.DavReceipt, dav.Journal, dav.DavMapping):
            if drop(model.objects.filter(grant=grant)):
                return True
        grant.delete()
        return True
    return False


def memberships(pk):
    """Allocate removals in commit order. Keep the global cursor lock out of bulk data deletion."""
    with m.stoken_write_transaction():
        if dav.Grant.objects.filter(owner_id=pk).exists() and revoke_one(pk, pk):
            return True
        invitations = m.CollectionInvitation.objects.filter(
            Q(user_id=pk) | Q(fromMember__user_id=pk) | Q(fromMember__collection__owner_id=pk)
        )
        if drop(invitations):
            return True
        scope = Q(user_id=pk) | Q(collection__owner_id=pk)
        for model in (m.CollectionMemberRemoved, m.CollectionMember):
            rows = list(model.objects.filter(scope).select_related("collection").order_by("pk")[:100])
            if not rows:
                continue
            users = {r.user_id for r in rows} | {r.collection.owner_id for r in rows}
            list(m.HostedAccount.objects.select_for_update().filter(pk__in=users).order_by("pk"))
            list(User.objects.select_for_update().filter(pk__in=users).order_by("pk"))
            if model is m.CollectionMember:
                sharers = set(dav.Grant.objects.filter(owner_id__in=users).values_list("owner_id", flat=True))
                for member in rows:
                    if member.user_id in sharers and revoke_one(member.user_id, pk, member.collection):
                        return True
            list(m.Collection.objects.select_for_update().filter(pk__in=[r.collection_id for r in rows]).order_by("pk"))
            for member in rows:
                if member.user_id != pk:
                    notify(member.user_id, member.collection.uid)
                member.delete()  # pre_delete ends external grants, including secondary sources.
            return True

        # Type UIDs are global. A surviving membership may have reused a type from this account.
        types = list(m.CollectionType.objects.filter(owner_id=pk).order_by("pk")[:100])
        for kind in types:
            successor = m.CollectionMember.objects.filter(collectionType=kind).order_by("user_id").first()
            if successor:
                kind.owner_id = successor.user_id
                kind.save(update_fields=["owner"])
            else:
                kind.delete()
        return bool(types)


def manifest(row, query, field):
    paths = list(query.order_by("pk").values_list("pk", field)[:BATCH])
    if not paths:
        return False
    # Invalidate any previous deadline atomically with every new purge.
    row.files_after = None
    row.save(update_fields=["files_after"])
    m.DeletionFile.objects.bulk_create([m.DeletionFile(operation=row, name=name) for _, name in paths])
    query.filter(pk__in=[pk for pk, _ in paths]).delete()
    return True


def children(pk):
    """Order by dependencies so the final ORM deletion has no unbounded content cascade."""
    yield m.CalendarWakeCollection.objects.filter(Q(registration__user_id=pk) | Q(collection__owner_id=pk))
    yield m.CalendarWakeRegistration.objects.filter(user_id=pk)
    yield cal.Discovery.objects.filter(owner_id=pk)
    yield AuthToken.objects.filter(user_id=pk)
    yield m.BillingLinkProof.objects.filter(user_id=pk)
    yield m.MfaPendingLogin.objects.filter(user_id=pk)
    yield m.MfaRateLimitEvent.objects.filter(user_id=pk)
    yield m.MfaRecoveryCode.objects.filter(user_id=pk)
    yield m.MfaSecurityKey.objects.filter(user_id=pk)
    yield m.LoginEmailChange.objects.filter(user_id=pk)
    yield m.DeletionRemoval.objects.filter(user_id=pk)
    yield m.DeletionOperation.objects.filter(principal=pk, state="pending")
    yield dav.Reservation.objects.filter(owner_id=pk)
    yield cal.Job.objects.filter(Q(source__owner_id=pk) | Q(discovery__owner_id=pk))
    yield cal.Resource.objects.filter(source__owner_id=pk)
    yield cal.Operation.objects.filter(source__owner_id=pk)
    yield cal.Source.objects.filter(owner_id=pk)
    yield m.RevisionChunkRelation.objects.filter(revision__item__collection__owner_id=pk)
    yield m.CollectionItemRevision.objects.filter(item__collection__owner_id=pk)
    yield m.CollectionItem.objects.filter(collection__owner_id=pk)
    yield LogEntry.objects.filter(
        Q(user_id=pk) | Q(content_type__app_label=User._meta.app_label,
                          content_type__model=User._meta.model_name, object_id=str(pk))
    )


def bulk(row):
    pk = row.principal
    with transaction.atomic():
        for query in children(pk):
            if drop(query):
                return True
        if manifest(row, m.CollectionItemChunk.objects.filter(collection__owner_id=pk), "chunkFile"):
            return True
        if manifest(row, m.HostedUpload.objects.filter(owner_id=pk), "name"):
            return True
        if drop(m.Collection.objects.filter(owner_id=pk)):
            return True
        names = m.HeldUsername.objects.filter(operation=row).values("name")
        return drop(m.SignupPass.objects.filter(email__in=names))


def verify_path(name, root):
    path = PurePosixPath(name)
    check(not path.is_absolute() and ".." not in path.parts and str(path) == name and len(path.parts) > 1)
    check(path.parts[0] == root)
    local = Path(storage.path(name))
    check(local.resolve() == local.absolute())
    check(not m.CollectionItemChunk.objects.filter(chunkFile=name).exists())
    check(not m.HostedUpload.objects.filter(name=name).exists())


def files(row):
    root = f"user_{row.principal}"
    work = list(m.DeletionFile.objects.filter(operation=row).order_by("pk")[:BATCH])
    for entry in work:
        verify_path(entry.name, root)
        storage.delete(entry.name)
        check(not storage.exists(entry.name))
    if work:
        m.DeletionFile.objects.filter(pk__in=[entry.pk for entry in work]).delete()
        return True

    # Capture unlinked writes (including process death after save). Never follow links out of the namespace.
    directory = Path(storage.path(root))
    check(directory.resolve() == directory.absolute())

    def fail(error):
        raise error

    remaining = []
    try:
        directory.stat()
    except FileNotFoundError:
        return False
    pruned = 0
    for parent, directories, names in os.walk(directory, topdown=False, onerror=fail):
        check(not any((Path(parent) / child).is_symlink() for child in directories))
        if not names and not remaining:
            # Empty directory names still identify the account and collections.
            Path(parent).rmdir()
            pruned += 1
            if pruned == BATCH:
                return True
        for filename in names:
            relative = (Path(parent) / filename).relative_to(directory.parent).as_posix()
            verify_path(relative, root)
            remaining.append(m.DeletionFile(operation=row, name=relative))
            if len(remaining) == BATCH:
                break
        if len(remaining) == BATCH:
            break
    if remaining:
        m.DeletionFile.objects.bulk_create(remaining)
    return bool(remaining)


def finish(row):
    pk = row.principal
    sessions = []
    for session in Session.objects.iterator(chunk_size=BATCH):
        if session.get_decoded().get(SESSION_KEY) == str(pk):
            sessions.append(session.pk)
            if len(sessions) == BATCH:
                break
    if sessions:
        Session.objects.filter(pk__in=sessions).delete()
        return False
    with transaction.atomic():
        check(m.UserInfo.objects.select_for_update().filter(pk=pk, login_version=row.login_version).exists())
        names = m.HeldUsername.objects.filter(operation=row).values_list("name", flat=True)
        claim_names(names)
        user = User.objects.select_for_update().filter(pk=pk, is_active=False, username__in=names).first()
        check(user and not m.DeletionFile.objects.filter(operation=row).exists())
        check(not m.Collection.objects.filter(owner_id=pk).exists() and not m.HostedUpload.objects.filter(owner_id=pk).exists())
        check(not m.CollectionMember.objects.filter(user_id=pk).exists())
        check(not dav.Grant.objects.filter(owner_id=pk).exists())
        check(not m.HeldUsername.objects.filter(user_id=pk).exclude(operation=row).exists())
        if any(query.exists() for query in children(pk)) or backups(pk):
            return False
        user.delete()
        row.state = "erased"
        row.save(update_fields=["state"])
    return True


def advance(payload):
    with upload_guard(payload.id, shared=False):
        row = bound(payload)
        if row.state == "erased":
            return dict(state=row.state)
        if row.state == "accepted":
            row.state = "erasing"
            row.save(update_fields=["state"])
        if drain(row.principal) or memberships(row.principal) or bulk(row):
            return dict(state="erasing")
        # A dump started before the last purge commit can still need the old
        # bytes during its media pass. Start the clock only after that commit,
        # including after a crash, even for an unlinked file with no manifest.
        if row.files_after is None:
            row.files_after = timezone.now() + STORAGE_GRACE
            row.save(update_fields=["files_after"])
        wait = ceil((row.files_after - timezone.now()).total_seconds())
        if wait > 0:
            return dict(state="erasing", retryAfter=min(wait, int(STORAGE_GRACE.total_seconds())))
        with media_guard(row.principal, shared=False):
            if files(row):
                return dict(state="erasing")
        return dict(state="erased" if finish(row) else "erasing")
