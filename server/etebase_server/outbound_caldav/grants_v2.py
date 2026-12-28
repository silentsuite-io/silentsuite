"""Owner-approved, versioned calendar grants. No native encryption keys enter this module."""

import base64
import hashlib
import json
import secrets
from datetime import timedelta

from django.conf import settings
from django.db import transaction
from django.db.models import Exists, F, OuterRef, Q
from django.utils import timezone
from nacl.bindings import (
    crypto_aead_xchacha20poly1305_ietf_decrypt,
    crypto_aead_xchacha20poly1305_ietf_encrypt,
)
from nacl.exceptions import CryptoError

from etebase_server.django import models as native
from etebase_server.hosted_caldav import config as hosted_config, keys, renewal
from etebase_server.hosted_caldav.models import Operation, Source

from . import config, service
from .models import DavMapping, DavReceipt, Grant, GrantSource, Journal, Reservation
from .service import ShareError, invalid, missing, stale


def _context(row, version):
    binding = isinstance(row, GrantSource)
    index = row.ordinal if binding else row.source_index
    source = row if binding else GrantSource.objects.filter(grant_id=row.grant_id, ordinal=index).first()
    if source is None or row.grant.contract_version != 2:
        raise missing()
    return json.dumps([
        settings.ETEBASE_HOSTED_CALDAV_DEPLOYMENT, "grant-v2", row._meta.db_table, version,
        str(row.grant.owner_id), str(row.grant_id), index, str(source.native_source_id),
        str(source.hosted_source_id), str(row.pk),
    ], separators=(",", ":")).encode()


def seal(row, data, *, ring=None):
    if not isinstance(data, dict):
        raise invalid()
    try:
        ring = ring or keys.load_keyring()
        row.key_version = ring.active
        row.nonce = secrets.token_bytes(24)
        row.ciphertext = crypto_aead_xchacha20poly1305_ietf_encrypt(
            json.dumps(data, separators=(",", ":"), allow_nan=False).encode(),
            _context(row, ring.active), row.nonce, ring.keys[ring.active],
        )
    except (keys.KeyUnavailable, KeyError, CryptoError):
        raise ShareError(503, "unavailable") from None


def unseal(row, *, ring=None):
    try:
        ring = ring or keys.load_keyring()
        value = json.loads(crypto_aead_xchacha20poly1305_ietf_decrypt(
            bytes(row.ciphertext), _context(row, row.key_version), bytes(row.nonce), ring.keys[row.key_version],
        ))
        if not isinstance(value, dict):
            raise ValueError
        return value
    except (keys.KeyUnavailable, CryptoError, KeyError, TypeError, ValueError, RecursionError):
        raise ShareError(503, "unavailable") from None


def _identity(source, write, now):
    if (source.state != "active" or not source.last_success or source.revision < 1
            or source.valid_until is not None and source.valid_until <= now):
        raise stale()
    try:
        profile = keys.unseal(source)
        candidate = profile["candidate"]
        rights = candidate["rights"]
        if (not isinstance(rights, list) or "read" not in rights or profile["consent"] not in ("read", "write")
                or write and (profile["consent"] != "write" or not {"create", "update", "delete"} <= set(rights))):
            raise stale()
        result = {key: candidate[key] for key in ("principal", "collection")}
        if not all(isinstance(value, str) and value for value in result.values()):
            raise stale()
        return result
    except (keys.KeyUnavailable, KeyError, TypeError):
        raise stale() from None


def _write(grant, ordinal):
    return grant.access_level == "read_write" and (grant.mode == "full" or ordinal == 0)


def _native(owner_id):
    return service.live_sources(owner_id).filter(pk__in=native.CollectionMember.objects.filter(
        user_id=owner_id, accessLevel=native.AccessLevels.ADMIN
    ).values("collection_id"))


def _require_access(owner):
    if not hosted_config.enabled() or not hosted_config.entitled(owner):
        # A temporary loss of access must not invalidate the recipient's login.
        raise ShareError(503, "access_unavailable", retry=60)


def validated_scope(grant, *, proposing=False):
    if (not config.v2_enabled() or grant.contract_version != 2 or not grant.owner.is_active
            or grant.source_kind != "events" or grant.extra_sources or grant.busy_source_uids
            or not 1 <= grant.expected_count <= 8 or grant.mode not in ("full", "scheduler")
            or grant.access_level not in ("read_only", "read_write")):
        raise missing()
    rows = list(grant.grantsource_set.select_related("hosted_source").order_by("ordinal"))
    if (len(rows) != grant.expected_count or rows[0].native_source_id != grant.source_id
            or rows[0].hosted_source_id != grant.hosted_source_id):
        raise missing()
    live = {row.pk: row for row in _native(grant.owner_id).filter(pk__in=[r.native_source_id for r in rows])}
    if any(row.hosted_source_id for row in rows):
        _require_access(grant.owner)
    now = timezone.now()
    ordered, sources = [], []
    for index, row in enumerate(rows):
        if row.ordinal != index or bool(row.native_source_id) == bool(row.hosted_source_id):
            raise missing()
        if row.native_source_id:
            source = live.get(row.native_source_id)
            if source is None or row.expected_epoch is not None:
                raise missing()
            ordered.append(("native", source.uid))
        else:
            source = row.hosted_source
            if (source.owner_id != grant.owner_id or not row.expected_epoch
                    or source.epoch < row.expected_epoch or not proposing and source.epoch != row.expected_epoch):
                raise stale()
            if source.state == "uncertain" and (source.valid_until is None or source.valid_until > now):
                raise service.UncertainSource()
            if unseal(row) != _identity(source, _write(grant, index), now):
                raise stale()
            ordered.append(("hosted", str(source.pk)))
        sources.append(source)
    if len(set(ordered)) != len(ordered):
        raise missing()
    destination = ordered[0] if grant.mode == "scheduler" and _write(grant, 0) else None
    return service.Scope(tuple(ordered), destination, tuple(sources))


def tokens_for(scope):
    pairs = []
    for (origin, value), source in zip(scope.keys, scope.sources, strict=True):
        token = service.current_token(source) if origin == "native" else f"{source.epoch}:{source.revision}"
        pairs.append((value, token))
    if not all(token for _, token in pairs):
        return pairs, None
    raw = json.dumps(["v2", scope.keys, pairs], separators=(",", ":")).encode()
    return pairs, base64.urlsafe_b64encode(hashlib.sha256(raw).digest()).decode().rstrip("=")


def _deadline(scope):
    return min((min(s.last_success + timedelta(minutes=10), s.valid_until or s.last_success + timedelta(minutes=10))
                for s in scope.sources if isinstance(s, Source)), default=None)


def _maps(scope, tokens):
    native_tokens, hosted = {}, {}
    for (origin, value), source, (_, token) in zip(scope.keys, scope.sources, tokens, strict=True):
        if origin == "native":
            native_tokens[value] = token
        else:
            hosted[value] = [source.epoch, source.revision]
    return native_tokens, hosted


def _require_current(scope, now):
    deadline = _deadline(scope)
    if deadline is not None and deadline <= now:
        raise stale()
    return deadline


def stamp(grant, scope, now, *, provider_refresh=False):
    if not grant.active or service.blocked_by_journal(grant):
        raise stale()
    deadline = _require_current(scope, now)
    tokens, token = tokens_for(scope)
    if not token:
        raise stale()
    # Compare the exact native snapshot being stamped, without a second token read.
    native_tokens, hosted = _maps(scope, tokens)
    if provider_refresh and native_tokens != grant.published_stokens:
        raise stale()
    grant.valid_until, grant.published_token = deadline, token
    grant.published_stokens, grant.published_hosted = native_tokens, hosted
    grant.published_at = now
    grant.save(update_fields=["published_at", "published_token", "published_stokens", "published_hosted", "valid_until"])


def is_fresh(grant, token, now):
    try:
        if service.blocked_by_journal(grant):
            return False
        scope = service.resolve_scope(grant)
        tokens, current = tokens_for(scope)
        native_tokens, hosted = _maps(scope, tokens)
        if grant.mode == "full" and grant.published_stokens and grant.published_stokens != native_tokens:
            # The journal owns unresolved changes independently of replaceable snapshots.
            # Confirmation needs the original mapping for every pending journal.
            pending = Journal.objects.filter(
                grant=grant, source_index=OuterRef("source_index"), href_digest=OuterRef("href_digest")
            )
            DavMapping.objects.filter(~Exists(pending), grant=grant, source_index__in=[
                i for i, key in enumerate(scope.keys) if key[0] == "native"
            ]).delete()
            return False
        _require_current(scope, now)
        return bool(grant.active and grant.published_at and token and token == current == grant.published_token
                    and native_tokens == grant.published_stokens and hosted == grant.published_hosted
                    and (not hosted or grant.valid_until and grant.valid_until > now))
    except ShareError as error:
        if error.code == "access_unavailable":
            raise
        return False


def _pending(grant):
    return Journal.objects.filter(grant=grant).count() + max(
        Reservation.objects.filter(grant=grant, uncertain=True).count(),
        DavReceipt.objects.filter(grant=grant, operation__phase__in=("queued", "dispatched", "unknown")).count(),
    )


def _describe(grant, *, listing=False):
    result = {"id": str(grant.pk), "contractVersion": 2, "phase": "blocked", "pending": _pending(grant)}
    try:
        return _details(grant, result)
    except ShareError as error:
        if not listing and error.code == "access_unavailable":
            raise
        return result


def _details(grant, result):
    scope = service.resolve_scope(grant, proposing=True)
    now = timezone.now()
    tokens, token = tokens_for(scope)
    sources, proposed, versions = [], [], []
    for row, (origin, value), source, (_, version) in zip(
        grant.grantsource_set.all(), scope.keys, scope.sources, tokens, strict=True
    ):
        key = {"origin": origin, "uid": value}
        sources.append(dict(key, epoch=row.expected_epoch))
        proposed.append(dict(key, epoch=getattr(source, "epoch", None)))
        versions.append(dict(key, token=version))
    if sources != proposed:
        if not grant.active or (_deadline(scope) and _deadline(scope) <= now):
            return result
        phase = "reconfirm"
    elif not grant.active:
        phase = "pending"
    else:
        phase = "fresh" if is_fresh(grant, token, now) else "stale"
    return dict(result, label=grant.label, mode=grant.mode, accessLevel=grant.access_level, zone=grant.zone,
                sources=sources, destination={"origin": scope.destination[0], "uid": scope.destination[1]}
                if scope.destination else None, durable=True, generation=grant.generation, active=grant.active,
                phase=phase, sourceToken=token, tokens=versions,
                proposedSources=proposed if phase in ("reconfirm", "pending") else None)


def _locked(owner_id, grant_id):
    if not service.grant_reference(grant_id, owner_id=owner_id, version=2):
        raise missing()
    owner, grants = service.lock_grants(owner_id)
    for grant in grants:
        if grant.pk == grant_id and grant.contract_version == 2 and owner.is_active:
            grant.owner = owner
            return grant
    raise missing()


@transaction.atomic
def list_grants(owner_id):
    _, grants = service.lock_grants(owner_id)
    return {"grants": [_describe(grant, listing=True) for grant in grants if grant.contract_version == 2]}


def create(owner_id, request):
    if not config.v2_enabled():
        raise missing()
    selected = list(request.sources)
    if request.destination:
        dest = request.destination
        selected.sort(key=lambda s: (s.origin, s.uid) != (dest.origin, dest.uid))
    native_ids = [s.uid for s in selected if s.origin == "native"]
    hosted_ids = [service.uid(s.uid) for s in selected if s.origin == "hosted"]
    with native.stoken_write_transaction():
        owner, grants = service.lock_grants(owner_id, native_uids=native_ids, hosted_ids=hosted_ids)
        if not owner.is_active:
            raise missing()
        if hosted_ids:
            _require_access(owner)
        if len(grants) >= config.MAX_GRANTS:
            raise ShareError(409, "capacity")
        live = {s.uid: s for s in _native(owner_id).filter(uid__in=native_ids)}
        hosted = {str(s.pk): s for s in Source.objects.filter(owner_id=owner_id, pk__in=hosted_ids)}
        if len(live) != len(native_ids) or len(hosted) != len(hosted_ids):
            raise missing()
        anchor = selected[0]
        password, salt = service.issue_secret(), secrets.token_bytes(32)
        grant = Grant.objects.create(
            owner=owner, contract_version=2, expected_count=len(selected), mode=request.mode,
            source=live[anchor.uid] if anchor.origin == "native" else None,
            hosted_source=hosted[anchor.uid] if anchor.origin == "hosted" else None,
            calendar_names=request.calendarNames,
            calendar_colors=request.calendarColors,
            access_level=request.accessLevel, zone=request.zone, label=request.label,
            username=service.issue_secret(), salt=salt, verifier=service.password_verifier(salt, password),
        )
        now = timezone.now()
        for index, entry in enumerate(selected):
            row = GrantSource(grant=grant, ordinal=index, expected_epoch=entry.epoch)
            if entry.origin == "native":
                row.native_source = live[entry.uid]
            else:
                row.hosted_source = hosted[entry.uid]
                seal(row, _identity(row.hosted_source, _write(grant, index), now))
            row.save()
        scope = service.resolve_scope(grant)
        _require_current(scope, now)
        if not tokens_for(scope)[1]:
            raise stale()
        if hosted_ids:
            renewal.arm(owner_id)
        return {"grant": _describe(grant), "username": grant.username, "password": password,
                "url": config.enabled_origin() + config.DAV_V2_BASE}


def approve(owner_id, grant_id, request, *, reconfirm):
    with native.stoken_write_transaction():
        grant = _locked(owner_id, grant_id)
        description = _describe(grant)
        if (not request.approved or description["phase"] != ("reconfirm" if reconfirm else "pending")
                or any(description.get(key) != value for key, value in request.model_dump(exclude={"approved"}).items())):
            raise stale()
        scope = service.resolve_scope(grant, proposing=True)
        _require_current(scope, timezone.now())
        if reconfirm:
            # Approval of new provider epochs does not carry color consent forward.
            grant.calendar_colors = []
            for row, proposed in zip(grant.grantsource_set.all(), request.proposedSources, strict=True):
                if row.hosted_source_id:
                    row.expected_epoch = proposed.epoch
                    row.save(update_fields=["expected_epoch"])
        service.resolve_scope(grant)
        grant.active = True
        grant.generation += 1
        grant.published_token = ""
        grant.save(update_fields=["active", "generation", "published_token", "calendar_colors"])
        if any(origin == "hosted" for origin, _ in scope.keys):
            renewal.arm(owner_id)
        return {"grant": _describe(grant)}


@transaction.atomic
def state(owner_id, grant_id):
    grant = _locked(owner_id, grant_id)
    result = {"grant": _describe(grant), "work": [], "full": []}
    if result["grant"]["phase"] in ("fresh", "stale"):
        from . import dav_v2

        scope = service.resolve_scope(grant)
        purge_ended(grant, timezone.now())
        result["work"] = dav_v2.work(grant, scope)
        if grant.mode == "full" and any(origin == "native" for origin, _ in scope.keys):
            result["full"] = dav_v2.bindings(grant, scope)
    return result


def publish(owner_id, grant_id, request):
    from . import dav_v2

    with native.stoken_write_transaction():
        _, grant = service.lock_source_and_grant(grant_id, owner_id=owner_id, version=2)
        scope = service.resolve_scope(grant)
        service.check_guard(grant, tokens_for(scope)[1], request)
        if Journal.objects.filter(grant=grant).exists() or service.blocked_by_journal(grant):
            raise ShareError(409, "work_pending")
        now = timezone.now()
        _require_current(scope, now)
        service.update_calendar_colors(grant, request.calendarColors, [origin == "native" for origin, _ in scope.keys])
        dav_v2.publish(grant, scope, request.projection, now)
        grant.generation += 1
        grant.save(update_fields=["generation", "busy", "coverage_start", "coverage_end", "calendar_colors"])
        stamp(grant, scope, now)
        if any(origin == "hosted" for origin, _ in scope.keys):
            renewal.arm(owner_id)
        return {"grant": _describe(grant)}


def confirm(owner_id, grant_id, work_id, request):
    from . import control, dav_v2

    with native.stoken_write_transaction():
        _, grant = service.lock_source_and_grant(grant_id, owner_id=owner_id, version=2)
        scope = service.resolve_scope(grant)
        if grant.access_level != "read_write":
            raise missing()
        fingerprint = service.digest("confirm", str(work_id))
        payload_hash = service.digest(json.dumps(request.result, sort_keys=True, separators=(",", ":")))
        receipt = DavReceipt.objects.filter(grant=grant, request_hash=fingerprint).first()
        if receipt:
            saved = unseal(receipt)
            if saved.get("hash") != payload_hash:
                raise stale()
            return saved["result"]
        service.check_guard(grant, tokens_for(scope)[1], request)
        entry = Journal.objects.filter(grant=grant, pk=work_id).first()
        if not entry or entry.source_index >= len(scope.keys) or scope.keys[entry.source_index][0] != "native":
            raise missing()
        index = entry.source_index
        now = timezone.now()
        result = dav_v2.confirm(grant, scope, work_id, request.result, now)
        receipt = DavReceipt(grant=grant, source_index=index, request_hash=fingerprint, status=200)
        seal(receipt, {"hash": payload_hash, "result": result})
        receipt.save()
        control.stale_covering(grant)
        grant.generation += 1
        grant.published_token = ""
        grant.save(update_fields=["generation", "published_token"])
        return result


def ended_mappings(grant, now):
    if grant.mode != "scheduler":
        return DavMapping.objects.none()
    return DavMapping.objects.filter(grant=grant, booking_end__lte=now - timedelta(days=1)).exclude(
        href_digest__in=Journal.objects.filter(grant=grant).values("href_digest")
    ).exclude(reservation__uncertain=True)


def purge_ended(grant, now):
    ids = list(ended_mappings(grant, now).values_list("pk", flat=True))
    if ids:
        Reservation.objects.filter(mapping_id__in=ids).delete()
        DavMapping.objects.filter(pk__in=ids).delete()


def fence_operations(operations, now):
    from . import dav_v2_store

    # Rollback must also work without access to the provider keyring. Preserve
    # the encrypted proposal and only change the pending phase.
    for op in operations.filter(phase__in=("queued", "dispatched")).order_by("pk"):
        op.phase = "denied" if op.phase == "queued" else "unknown"
        op.settled_at = now
        op.save(update_fields=["phase", "settled_at"])
        try:
            with transaction.atomic():
                dav_v2_store.settle(op)
        except ShareError:
            # Fencing cannot depend on the availability of decryption keys.
            # Retain opaque reservations while the outcome is uncertain.
            DavReceipt.objects.filter(operation=op, status=102).update(status=503, ciphertext=b"")


def _cancel(grant):
    operations = Operation.objects.filter(
        source__owner_id=grant.owner_id, pk__in=DavReceipt.objects.filter(grant=grant).values("operation_id")
    )
    fence_operations(operations, timezone.now())


def before_removal(grant):
    from .control import stale_covering

    stale_covering(grant)
    _cancel(grant)
    detach_holds(Reservation.objects.filter(grant=grant))


def detach_holds(holds):
    holds.filter(Q(uncertain=False) | Q(end__lte=timezone.now())).delete()
    holds.update(provider_id=None, revision=None, fence=None, mapping=None, grant=None)


def revoke(owner_id, grant_id, *, discard):
    with native.stoken_write_transaction():
        grant = _locked(owner_id, grant_id)
        if not discard and _pending(grant):
            raise ShareError(409, "work_pending")
        grant.delete()
        renewal.arm(owner_id)


def invalidate_source(source, *, purge=False):
    """Call inside the lifecycle transaction after locking the owner's grant set."""
    from .control import stale_covering

    grants = Grant.objects.filter(contract_version=2, grantsource__hosted_source=source).order_by("pk")
    if purge:
        grants.delete()
        return
    for grant in grants:
        if source.state == "uncertain":
            # Suspend every dependent grant until a complete poll. Keep the
            # original publication so native invalidation can still revoke it.
            _cancel(grant)
            Grant.objects.filter(pk=grant.pk).update(valid_until=None, generation=F("generation") + 1)
            continue
        stale_covering(grant)
        _cancel(grant)
        Grant.objects.filter(pk=grant.pk).update(
            published_token="", published_hosted={}, valid_until=None, generation=F("generation") + 1
        )


def hosted_saved(source):
    if not GrantSource.objects.filter(hosted_source_id=source.pk).exists():
        return
    if source.state == "disconnecting" or (source.valid_until and source.valid_until <= timezone.now()):
        invalidate_source(source, purge=True)
    elif source.state != "active":
        invalidate_source(source)
    else:
        try:
            profile = keys.unseal(source)
            if "read" not in profile["candidate"]["rights"]:
                invalidate_source(source, purge=True)
        except (keys.KeyUnavailable, TypeError, KeyError):
            invalidate_source(source)
    renewal.arm(source.owner_id)
