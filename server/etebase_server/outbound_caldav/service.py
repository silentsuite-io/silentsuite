import base64
import hashlib
import json
import secrets
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import timedelta
from functools import wraps
from uuid import UUID

from django.db import DatabaseError, connections, transaction
from django.db.models import Count, Exists, F, Max, OuterRef, Q, Subquery, Sum, Value
from django.db.models.functions import Coalesce, Greatest
from django.utils import timezone
from django.utils.crypto import salted_hmac

from etebase_server.django import models as native
from etebase_server.fastapi.db_hack import django_db_cleanup

from . import config
from .kinds import collection_name, resource_kind
from .models import Grant, GrantSource, Intent, Journal, Pairing, Reservation, Resource
from .schema import utc_instant, utc_string, valid_color_slots

PENDING = 102
COMMITTED = (201, 204)


class ShareError(Exception):
    def __init__(self, status, code, *, retry=None):
        super().__init__(code)
        self.status = status
        self.code = code
        self.retry = retry


class UncertainSource(ShareError):
    """A stale scope whose provider can recover without a new login."""

    def __init__(self):
        super().__init__(409, "stale")


def missing():
    return ShareError(404, "not_found")


def stale():
    return ShareError(409, "stale")


def invalid():
    return ShareError(400, "invalid_request")


def uid(value: str | UUID) -> UUID:
    if isinstance(value, UUID):
        return value
    try:
        parsed = UUID(value)
    except (AttributeError, TypeError, ValueError):
        raise missing() from None
    if str(parsed) != value:
        raise missing()
    return parsed


def digest(*values) -> str:
    return hashlib.sha256(json.dumps(values, ensure_ascii=False, separators=(",", ":")).encode("utf-8")).hexdigest()


def password_verifier(salt: bytes, password: str) -> bytes:
    return hashlib.sha256(salt + password.encode("ascii")).digest()


def issue_secret() -> str:
    return secrets.token_urlsafe(32)


def clean_database(func):
    """Use a bounded, short-lived Django connection on the calling thread."""
    @wraps(func)
    def wrapped(*args, **kwargs):
        django_db_cleanup()
        db = connections["default"]
        try:
            if db.vendor == "postgresql":
                with db.cursor() as cursor:
                    cursor.execute("SET lock_timeout = '350ms'")
                    cursor.execute("SET statement_timeout = '2s'")
            elif db.vendor == "sqlite":
                with db.cursor() as cursor:
                    cursor.execute("PRAGMA busy_timeout = 350")
            return func(*args, **kwargs)
        finally:
            # The DAV waiter releases this thread and connection between calls.
            db.close()

    return wrapped


@contextmanager
def stage_transaction():
    # SQLite serializes writers and refuses a stale read-to-write upgrade.
    # PostgreSQL needs the same guarantee across unlike grants and processes.
    with transaction.atomic():
        db = connections["default"]
        if db.vendor == "postgresql":
            with db.cursor() as cursor:
                # clean_database bounds this wait with lock_timeout.
                cursor.execute("SELECT pg_advisory_xact_lock(%s, %s)", [0x45544542, 0x43444156])
        yield


@contextmanager
def read_transaction():
    """One consistent view of the database without row locks.

    Recipients may read many times at once. Taking the owner's lock for each read
    made parallel reads, and reads during a publish, fail on lock_timeout.
    """
    with transaction.atomic():
        db = connections["default"]
        if db.vendor == "postgresql":
            with db.cursor() as cursor:
                cursor.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
        yield


def live_sources(owner_id):
    """Collections this account may share: its own, and any it administers."""
    membership = native.CollectionMember.objects.filter(
        Q(accessLevel=native.AccessLevels.ADMIN)
        | Q(accessLevel=native.AccessLevels.READ_WRITE, collection__owner_id=owner_id),
        collection_id=OuterRef("pk"),
        user_id=owner_id,
        user__is_active=True,
    )
    root = native.CollectionItemRevision.objects.filter(item_id=OuterRef("main_item_id"), current=True, deleted=False)
    return native.Collection.objects.filter(
        Exists(membership), Exists(root), owner__is_active=True, main_item__collection_id=F("pk")
    )


def collection_owners(owner_id, uids):
    """Other accounts owning these collections. Like native access, a share depends on their plan too."""
    return set(
        live_sources(owner_id).filter(uid__in=uids).exclude(owner_id=owner_id).values_list("owner_id", flat=True)
    )


def principals(grant):
    """Every account whose plan the share depends on, in lock order."""
    if grant.contract_version == 1:
        uids = [value for value, _ in source_specs(grant)]
    else:
        uids = GrantSource.objects.filter(grant=grant, native_source__isnull=False).values("native_source__uid")
    return sorted({grant.owner_id} | collection_owners(grant.owner_id, uids))


def sharers(owner_id, keys):
    """Accounts whose shares can cover these calendars: the share's owner and every calendar admin.

    Rows of another account's covering share need no owner lock: lock_grants takes
    every covered collection first, so holding the collection already excludes it.
    """
    admins = native.CollectionMember.objects.filter(
        collection__uid__in=[value for origin, value in keys or () if origin == "native"],
        accessLevel=native.AccessLevels.ADMIN,
    )
    return Q(owner_id=owner_id) | Q(owner_id__in=admins.values("user_id"))


def grant_reference(grant_id, *, owner_id=None, version=1):
    query = Grant.objects.filter(pk=grant_id, contract_version=version)
    if owner_id is not None:
        query = query.filter(owner_id=owner_id)
    return query.values("source_id", "hosted_source_id", "owner_id", "busy_source_uids", "extra_sources").first()


def lock_owner(owner_id):
    from django.contrib.auth import get_user_model

    from etebase_server.hosted_caldav.models import DeploymentGate

    db = connections["default"]
    if db.vendor == "postgresql":
        table = db.ops.quote_name(DeploymentGate._meta.db_table)
        with db.cursor() as cursor:
            cursor.execute(f"SELECT id FROM {table} WHERE id = 1 FOR SHARE")
    owner = get_user_model().objects.select_for_update().filter(pk=owner_id).first()
    if owner is None:
        raise missing()
    return owner


def lock_grants(owner_id, *, native_uids=(), hosted_ids=()):
    """Resolve the bounded owner set after locking its admission point, never target first."""
    from etebase_server.hosted_caldav.models import Source

    owner = lock_owner(owner_id)
    grants = Grant.objects.filter(owner_id=owner_id)
    bindings = GrantSource.objects.filter(grant__owner_id=owner_id)
    native_ids = set(grants.values_list("source_id", flat=True))
    native_ids.update(bindings.values_list("native_source_id", flat=True))
    hosted = set(bindings.values_list("hosted_source_id", flat=True)) | set(hosted_ids)
    uids = set(native_uids)
    for busy, extra in grants.filter(contract_version=1).values_list("busy_source_uids", "extra_sources"):
        uids.update(busy)
        uids.update(row["uid"] for row in extra)
    list(Source.objects.select_for_update().filter(owner_id=owner_id, pk__in=hosted).order_by("pk"))
    # Only the account's own collections, so a guessed uid can never lock another one.
    member = native.CollectionMember.objects.filter(collection_id=OuterRef("pk"), user_id=owner_id)
    list(native.Collection.objects.select_for_update().filter(
        Q(pk__in=native_ids) | Q(uid__in=uids), Q(owner_id=owner_id) | Exists(member)
    ).order_by("pk"))
    locked = list(grants.select_for_update().order_by("pk"))
    list(bindings.select_for_update(of=("self",)).order_by("pk"))
    # The operation may be an ordinary v1 request after v2 admission closed.
    expired = Reservation.objects.filter(owner_id=owner_id, mapping__isnull=True, end__lte=timezone.now())
    if expired.exists():
        expired.delete()
    return owner, locked


def lock_source_and_grant(grant_id, *, owner_id=None, version=1):
    reference = grant_reference(grant_id, owner_id=owner_id, version=version)
    if reference is None:
        raise missing()
    owner, grants = lock_grants(reference["owner_id"])
    grant = next((g for g in grants if g.pk == uid(grant_id) and g.contract_version == version), None)
    if grant is None:
        raise missing()
    return _open(owner, grant), grant


def read_source_and_grant(grant_id, *, version=1):
    """The same as lock_source_and_grant for a reader inside read_transaction."""
    grant = Grant.objects.select_related("owner", "source").filter(pk=grant_id, contract_version=version).first()
    if grant is None:
        raise missing()
    return _open(grant.owner, grant), grant


def _open(owner, grant):
    if grant.contract_version == 2:
        if not owner.is_active or not grant.active or not config.v2_enabled():
            raise missing()
        return resolve_scope(grant).sources[0]
    if not owner.is_active or not grant.source.owner.is_active:
        raise missing()
    if grant.extra_sources or grant.busy_source_uids:
        keys = [key for key, _ in source_specs(grant)]
        if native.Collection.objects.filter(uid__in=keys, owner__is_active=False).exists():
            raise missing()
    return live_sources(owner.pk).filter(pk=grant.source_id).first()


@dataclass(frozen=True)
class Scope:
    keys: tuple
    destination: tuple | None
    sources: tuple


def resolve_scope(grant, *, proposing=False):
    if grant.contract_version == 2:
        from .grants_v2 import validated_scope

        return validated_scope(grant, proposing=proposing)
    if grant.contract_version != 1:
        raise missing()
    sources = grant_sources(grant)
    keys = tuple(("native", value) for value, _ in sources)
    destination = keys[0] if grant.mode == "scheduler" and grant.access_level == "read_write" else None
    return Scope(keys, destination, tuple(source for _, source in sources))


def blocked_by_journal(grant):
    if grant.mode != "scheduler":
        return False
    # A full proposal may change an event time even though the encrypted
    # collection has not advanced yet. No scheduler may republish over it.
    pending = Journal.objects.filter(grant__mode="full")
    if not pending.exists():
        return False
    selected = set(resolve_scope(grant).keys)
    pending = pending.filter(grant__in=Grant.objects.filter(sharers(grant.owner_id, selected)))
    for entry in pending.select_related("grant"):
        if entry.grant.owner_id != grant.owner_id:
            # Another admin's broken share must not stop this one, so read only the changed calendar.
            if entry.grant.grantsource_set.filter(
                ordinal=entry.source_index,
                native_source__uid__in=[value for origin, value in selected if origin == "native"],
            ).exists():
                return True
            continue
        try:
            scope = resolve_scope(entry.grant)
            if scope.keys[entry.source_index] in selected:
                return True
        except (ShareError, IndexError):
            return True
    return False


def pending_usage(owner_id):
    queries = (
        Intent.objects.filter(grant__owner_id=owner_id, status=PENDING, expires_at__gt=timezone.now()),
        Journal.objects.filter(grant__owner_id=owner_id),
    )
    counts = [query.aggregate(n=Count("pk"), size=Sum("size")) for query in queries]
    return sum(row["n"] for row in counts), sum(row["size"] or 0 for row in counts)


def item_pending(owner_id, collection_uid, native_uid):
    if Journal.objects.filter(grant__owner_id=owner_id, item_digest=digest(collection_uid, native_uid)).exists():
        return True
    intents = Intent.objects.filter(
        grant__owner_id=owner_id, grant__contract_version=1, native_uid=native_uid,
        status=PENDING, expires_at__gt=timezone.now(),
    ).select_related("grant__source")
    return any(source_specs(row.grant)[row.source_index][0] == collection_uid for row in intents)


def current_token(source) -> str | None:
    if source is None:
        return None
    # Same ordering as Collection.stoken, without a join from every member
    # to every current item. Read both candidates in the same SQL snapshot.
    item = (
        native.CollectionItemRevision.objects.filter(item__collection=OuterRef("pk"), current=True)
        .values("item__collection")
        .annotate(last=Max("stoken_id"))
        .values("last")
    )
    member = (
        native.CollectionMember.objects.filter(collection=OuterRef("pk"), stoken_id__isnull=False)
        .values("collection")
        .annotate(last=Max("stoken_id"))
        .values("last")
    )
    latest = (
        native.Collection.objects.filter(pk=source.pk)
        .annotate(latest=Greatest(Coalesce(Subquery(item), Value(0)), Coalesce(Subquery(member), Value(0))))
        .values("latest")
    )
    return native.Stoken.objects.filter(pk=Subquery(latest)).values_list("uid", flat=True).first()


def native_revision(source, native_uid):
    if source is None or native_uid is None:
        return None
    return (
        native.CollectionItemRevision.objects.filter(item__collection=source, item__uid=native_uid, current=True)
        .exclude(item_id=source.main_item_id)
        .select_related("item")
        .first()
    )


def update_calendar_colors(grant, colors, eligible):
    if not colors:
        return
    if not all(valid_color_slots(grant.mode, eligible, slots) for slots in (grant.calendar_colors, colors)):
        raise invalid()
    grant.calendar_colors = colors


def source_specs(grant):
    if grant.contract_version != 1:
        return [(value, "events") for _, value in resolve_scope(grant).keys]
    return [
        (grant.source.uid, grant.source_kind),
        *((source["uid"], source["kind"]) for source in grant.extra_sources),
        *((source_uid, "events") for source_uid in grant.busy_source_uids),
    ]


def needs_kinds(grant):
    return grant.source_kind != "events" or bool(grant.extra_sources) or grant.access_level != "read_write"


def supports_grant(grant, kinds, availability):
    if grant.contract_version != 1:
        return False
    # Older kinds-aware clients reject the entire list on an unknown scheduler access level.
    if grant.mode == "scheduler" and grant.access_level == "read_only":
        return kinds and availability
    return kinds or not needs_kinds(grant)


def require_kinds(grant, kinds, *, availability=False, revoke=False):
    if not (revoke and kinds) and Pairing.objects.filter(grant=grant).exists():
        raise missing()
    if not supports_grant(grant, kinds, availability or revoke):
        raise missing()


def grant_sources(grant):
    """The grant's sources, destination first, each live collection or None."""
    if grant.contract_version != 1:
        scope = resolve_scope(grant)
        return [(key[1], source) for key, source in zip(scope.keys, scope.sources, strict=True)]
    uids = [source_uid for source_uid, _ in source_specs(grant)]
    live = {source.uid: source for source in live_sources(grant.owner_id).filter(uid__in=uids)}
    return [(source_uid, live.get(source_uid)) for source_uid in uids]


def composite_token(tokens):
    """One revision token over [(uid, token)], destination first; None if any calendar is gone."""
    if not tokens or any(token is None for _, token in tokens):
        return None
    if len(tokens) == 1:
        # Single-calendar shares keep the raw stoken, so older owner apps still match it.
        return tokens[0][1]
    payload = json.dumps([[source_uid, token] for source_uid, token in tokens], separators=(",", ":"))
    hashed = hashlib.sha256(b"silentsuite-outbound-sources-v1\0" + payload.encode("utf-8")).digest()
    return base64.urlsafe_b64encode(hashed).decode("ascii").rstrip("=")[:43]


def grant_tokens(grant):
    if grant.contract_version != 1:
        from .grants_v2 import tokens_for

        return tokens_for(resolve_scope(grant))
    tokens = [(source_uid, current_token(source)) for source_uid, source in grant_sources(grant)]
    return tokens, composite_token(tokens)


def fresh(grant, token, now):
    if grant.contract_version != 1:
        from .grants_v2 import is_fresh

        return is_fresh(grant, token, now)
    if grant.mode == "scheduler":
        if blocked_by_journal(grant):
            return False
        # No lease: the publication holds until a covered calendar changes. Served
        # busy time also includes every server-held booking (served_busy), so no
        # owner app needs to be online to keep it correct. valid_until may be past, but
        # not empty: the first schema cleared only that field when an owner app withdrew
        # a publication, and such a share stays stale until it is published again.
        return bool(token and grant.published_at and grant.valid_until and grant.published_token == token)
    return bool(token and grant.published_token == token and grant.valid_until and grant.valid_until > now)


def uncopied(grant):
    return Resource.objects.filter(grant=grant, detached=False).exclude(version=F("copied_version"))


def pending_copies(grant):
    # Every accepted recipient change not in the calendar yet, including one whose
    # copy was refused, so the owner is asked before revoking would drop it.
    return Resource.objects.filter(grant=grant).exclude(version=F("copied_version")).count()


def grant_json(grant, tokens, now, *, kinds=False):
    token = composite_token(tokens)
    if grant.published_at is None:
        phase = "unpublished"
    elif not fresh(grant, token, now):
        phase = "stale"
    else:
        phase = "conflict" if grant.conflicted else "fresh"
    accepts_bookings = grant.mode == "scheduler" and grant.access_level == "read_write"
    result = {
        "id": str(grant.pk),
        "sourceUid": tokens[0][0],
        "mode": grant.mode,
        "label": grant.label,
        "zone": grant.zone,
        "generation": grant.generation,
        "sourceToken": token,
        "sources": [{"uid": source_uid, "token": source_token} for source_uid, source_token in tokens],
        "pendingCopies": pending_copies(grant) if accepts_bookings else 0,
        "phase": phase,
        "lastPublishedAt": utc_string(grant.published_at) if grant.published_at else None,
        "coverageStart": utc_string(grant.coverage_start) if grant.coverage_start else None,
        "coverageEnd": utc_string(grant.coverage_end) if grant.coverage_end else None,
    }
    if kinds:
        for index, (source, (_, kind)) in enumerate(zip(result["sources"], source_specs(grant), strict=True)):
            source["kind"] = kind
            if grant.mode == "full":
                home = resource_kind(kind).home
                name = collection_name(kind, index, len(tokens))
                source["davPath"] = f"{config.DAV_BASE}{home}/{grant.pk}/{name}/"
        failure = "source_unavailable" if token is None and grant.mode == "full" else grant.publish_failure
        result.update(accessLevel=grant.access_level, publishFailure=failure or None)
    return result


def intent_json(intent, source=None):
    result = {
        "id": str(intent.pk),
        "kind": intent.kind,
        "href": intent.href,
        "nativeUid": intent.native_uid,
        "nativeEtag": intent.native_etag,
        "expiresAt": utc_string(intent.expires_at),
    }
    if source is None:
        result["ics"] = intent.ics
    else:
        result["sourceUid"], result["sourceKind"] = source
        result["content"] = intent.ics
    return result


def finish(query, status, now, **extra):
    """Finish pending work and erase recipient data in the same write."""
    return query.filter(status=PENDING).update(
        status=status,
        href="",
        uid="",
        ics=None,
        size=0,
        finished_at=now,
        retain_until=now + (config.REPLAY_WINDOW if status in COMMITTED else config.FAILED_WINDOW),
        **extra,
    )


def supersede_work(grant, now):
    finish(Intent.objects.filter(grant=grant), 409, now)


def check_guard(grant, token, request):
    if grant.generation != request.generation or not token or token != request.sourceToken:
        raise stale()


def bytes_and_etag(resource_id, native_etag, body):
    # Include the opaque incarnation and revision so an old precondition
    # cannot come back into force when a later edit restores identical bytes.
    return len(body.encode("utf-8")), digest(str(resource_id), native_etag, body)


def booking_etag(resource_id, version, body):
    # A server-side version instead of the native revision: copying the booking
    # into the owner's calendar must not change the recipient's ETag.
    return len(body.encode("utf-8")), digest(str(resource_id), version, body)


def copy_work_id(resource) -> str:
    # One id per booking version, so a commit for an older version finds no work.
    return str(UUID(hex=digest("copy", str(resource.pk), resource.version)[:32], version=4))


def interval_id(grant, start: str, end: str) -> str:
    # Keyed by a server-only secret and assigned to every served interval, so a
    # recipient cannot tell bookings or merged blocks from owner events by id.
    # Never key it with anything served (the fallback id appears in hrefs).
    mac = salted_hmac("silentsuite.outbound-caldav.busy-id", f"{grant.pk}|{start}|{end}", algorithm="sha256")
    return str(UUID(bytes=mac.digest()[:16], version=4))


def merge_busy(grant, published, extra, now):
    """Canonical merged busy set from published rows and extra (start, end) pairs, past dropped."""
    spans = sorted([(utc_instant(row["start"]), utc_instant(row["end"])) for row in published] + list(extra))
    merged = []
    for start, end in spans:
        if end <= now:
            continue
        if merged and start <= merged[-1][1]:
            merged[-1][1] = max(merged[-1][1], end)
        else:
            merged.append([start, end])
    result = []
    for start, end in merged:
        lo, hi = utc_string(start), utc_string(end)
        result.append({"id": interval_id(grant, lo, hi), "start": lo, "end": hi})
    return result


def copy_changes(rows):
    """{resource pk: "edited" | "deleted"} for copied bookings changed in the owner's calendar.

    rows: (pk, source collection pk, native_uid, native_etag) of copied bookings.
    """
    rows = [row for row in rows if row[2] is not None]
    if not rows:
        return {}
    current = {
        (collection_id, item_uid): (revision, deleted)
        for collection_id, item_uid, revision, deleted in native.CollectionItemRevision.objects.filter(
            current=True,
            item__collection_id__in={row[1] for row in rows},
            item__uid__in={row[2] for row in rows},
        ).values_list("item__collection_id", "item__uid", "uid", "deleted")
    }
    changes = {}
    for pk, collection_id, native_uid, native_etag in rows:
        revision, deleted = current.get((collection_id, native_uid), (None, True))
        if deleted:
            changes[pk] = "deleted"
        elif revision != native_etag:
            changes[pk] = "edited"
    return changes


def held_bookings(owner_id, source_uids, now, exclude=None):
    """Live server-held bookings of any admin's scheduler share landing in these calendars."""
    keys = {("native", value) if isinstance(value, str) else tuple(value) for value in source_uids}
    native_uids = [value for origin, value in keys if origin == "native"]
    rows = list(
        Resource.objects.filter(
            grant__contract_version=1,
            grant__mode="scheduler",
            grant__access_level="read_write",
            grant__source__uid__in=native_uids,
            cancelled=False,
            booking_start__isnull=False,
            booking_end__gt=now,
        )
        .exclude(pk=exclude)
        .values_list("pk", "grant__source_id", "native_uid", "native_etag", "detached", "booking_start", "booking_end")
    )
    changed = copy_changes([row[:4] for row in rows])
    # A copy the owner edited or deleted leaves the union: the owner's calendar is
    # then the source of busy time. Any other booking stays busy, even if its copy
    # was refused, so a refused copy cannot reopen an accepted slot.
    intervals = [(start, end) for pk, _, _, _, _, start, end in rows if pk not in changed]
    holds = Reservation.objects.filter(sharers(owner_id, keys), end__gt=now)
    if exclude is not None:
        holds = holds.exclude(mapping_id=exclude)
    for hold in holds:
        if not isinstance(hold.scope, list) or not hold.scope or any(
            not isinstance(key, list) or len(key) != 2 or key[0] not in ("native", "hosted")
            or not isinstance(key[1], str) for key in hold.scope
        ):
            raise ShareError(503, "unavailable", retry=1)
        # A booking lands in the first calendar. Another admin's other calendars stay private to them.
        scope = hold.scope if hold.owner_id == owner_id else hold.scope[:1]
        if keys.intersection(map(tuple, scope)):
            intervals.append((hold.start, hold.end))
    return intervals


def served_busy(grant, source_uids, now):
    if grant.contract_version == 2:
        from .dav_v2 import merged_busy

        source_uids = resolve_scope(grant).keys
        published = merged_busy(grant, now)
    else:
        published = grant.busy
    return merge_busy(grant, published, held_bookings(grant.owner_id, source_uids, now), now)


def purge_on_read(grant_id, now, *, version=1):
    """Purge before a read, locking only when there is something to purge."""
    grant = Grant.objects.select_related("source").filter(pk=grant_id, contract_version=version).first()
    if grant is None or not purgeable(grant, now):
        return
    try:
        with transaction.atomic():
            _, grant = lock_source_and_grant(grant_id, version=version)
            purge_bookings(grant, now)
    except (ShareError, DatabaseError):
        # Only retention: a busy or unavailable share is purged by a later read.
        pass


def purgeable(grant, now):
    if grant.contract_version == 2:
        from .grants_v2 import ended_mappings

        return ended_mappings(grant, now).exists()
    return any(purgeable_bookings(grant, now))


def purge_bookings(grant, now):
    """Lazily drop readable booking copies that are no longer needed. Caller holds the grant lock."""
    if grant.contract_version == 2:
        from .grants_v2 import purge_ended

        return purge_ended(grant, now)
    gone, edited = purgeable_bookings(grant, now)
    rows = Resource.objects.filter(grant=grant)
    # Write only when there is something to change: DAV reads call this, and on
    # SQLite even a DELETE that matches nothing takes the database write lock,
    # which would refuse a recipient's concurrent booking write.
    if gone:
        rows.filter(pk__in=gone).delete()
    if edited:
        rows.filter(pk__in=edited).update(detached=True)


def purgeable_bookings(grant, now):
    """(copies to delete, copies the owner edited) of a v1 share."""
    if grant.mode != "scheduler" or grant.access_level == "read_only":
        return [], []
    rows = Resource.objects.filter(grant=grant)
    ended = Q(version=F("copied_version"), booking_end__lt=now - timedelta(days=1)) | Q(
        Q(booking_end__lte=now) | Q(cancelled=True), detached=True
    )
    gone = list(rows.filter(ended).values_list("pk", flat=True))
    changed = copy_changes(
        rows.filter(detached=False, native_uid__isnull=False).values_list(
            "pk", "grant__source_id", "native_uid", "native_etag"
        )
    )
    gone += [pk for pk, change in changed.items() if change == "deleted"]
    return gone, [pk for pk, change in changed.items() if change == "edited"]


def booking_allowed(grant, proposed, previous: Resource | None, occupied):
    start, end = proposed
    if not grant.coverage_start or not grant.coverage_end:
        return False
    if not grant.coverage_start <= start < end <= grant.coverage_end:
        return False

    additions = [(start, end)]
    if previous and previous.booking_start and previous.booking_end:
        # The owner publisher verifies the provenance-bound old occurrence
        # and reprojects excluding only it. The server independently checks
        # every newly occupied instant against the stored occupied union.
        additions = [
            (start, min(end, previous.booking_start)),
            (max(start, previous.booking_end), end),
        ]
    for busy_start, busy_end in occupied:
        if any(lo < hi and lo < busy_end and hi > busy_start for lo, hi in additions):
            return False
    return True
