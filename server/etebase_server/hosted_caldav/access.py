"""Short-lived hosted calendar eligibility, independent of provider credentials."""

from datetime import timedelta
from hashlib import sha256
from threading import BoundedSemaphore

from django.conf import settings
from django.contrib.auth import get_user_model
from django.db import connection, transaction
from django.db.models.functions import Now

from . import config, renewal
from .access_transport import verify
from .models import AccessLease, DeploymentGate

_PERMITS = BoundedSemaphore(2)
_CLAIM = timedelta(seconds=5)


def _principal(value):
    return type(value) is int and 0 < value < 2**53


def _deployment():
    return sha256(settings.ETEBASE_HOSTED_CALDAV_DEPLOYMENT.encode()).hexdigest()


def allowed(owner):
    """Read only. Provider guards can call this without initiating a refresh."""
    if settings.ETEBASE_SIGNUP_MODE != "hosted-pass":
        return owner.is_active
    if not owner.is_active or not _principal(owner.pk) or not config.enabled():
        return False
    generations = DeploymentGate.objects.filter(pk=1, enabled=True).values("generation")
    return AccessLease.objects.filter(
        owner_id=owner.pk, owner__is_active=True, deployment=_deployment(), generation__in=generations,
        granted=True, valid_until__gt=Now(),
    ).exists()


def lock_generation(expected=None):
    """Hold the enabled gate through this transaction, ahead of any job, owner or lease lock."""
    if connection.vendor == "postgresql":
        table = connection.ops.quote_name(DeploymentGate._meta.db_table)
        with connection.cursor() as cursor:
            cursor.execute(f"SELECT generation FROM {table} WHERE id = 1 AND enabled FOR SHARE")
            row = cursor.fetchone()
            generation = row[0] if row else None
    else:
        generation = DeploymentGate.objects.filter(pk=1, enabled=True).values_list("generation", flat=True).first()
    return generation if expected is None or expected == generation else None


def _lock(owner_id, generation=None):
    generation = lock_generation(generation)
    if generation is None:
        return "retry"
    owner = get_user_model().objects.select_for_update().filter(pk=owner_id, is_active=True).first()
    if owner is None:
        return "denied"
    if settings.ETEBASE_SIGNUP_MODE != "hosted-pass" or not config.enabled():
        return "retry"
    # API and worker processes use one clock for both claim and lease expiry.
    now = DeploymentGate.objects.filter(pk=1).annotate(now=Now()).values_list("now", flat=True).get()
    return (generation, _deployment()), now


@transaction.atomic
def _claim(owner_id, reservation=None, generation=None):
    locked = _lock(owner_id, generation)
    if isinstance(locked, str):
        return locked
    scope, now = locked
    lease = AccessLease.objects.select_for_update().filter(owner_id=owner_id).first()
    if reservation is not None:
        if not renewal.configured() or not lease or lease.renew_at != reservation or reservation <= now:
            return "retry"
        if not renewal.eligible(owner_id):
            lease.renew_at = None
            lease.save(update_fields=["renew_at"])
            return "retry"
    if lease is None:
        lease = AccessLease(owner_id=owner_id)
    if (lease.generation, lease.deployment) != scope:
        lease.generation, lease.deployment = scope
        lease.valid_until = lease.claim_until = None
    valid = lease.valid_until and lease.valid_until > now
    if valid and not lease.granted:
        decision = "denied"
    elif lease.claim_until and lease.claim_until > now:
        # A concurrent request has not earned a new lease lifetime.
        decision = "retry" if reservation is not None or not valid else "allowed"
    elif valid and lease.valid_until > now + renewal.EARLY:
        decision = "allowed"
    else:
        decision = None
    if decision:
        if reservation is not None:
            renewal.schedule(lease, now, decision, reservation)
        return decision
    lease.fence += 1
    lease.claim_until = now + _CLAIM
    lease.save()
    return scope, lease.fence, now


@transaction.atomic
def _apply(owner_id, claim, result, reservation=None):
    scope, fence, started = claim
    locked = _lock(owner_id)
    if isinstance(locked, str) or locked[0] != scope or not started <= locked[1] < started + _CLAIM:
        return "retry"
    lease = AccessLease.objects.select_for_update().filter(
        owner_id=owner_id, generation=scope[0], deployment=scope[1], fence=fence, claim_until=started + _CLAIM,
    ).first()
    if lease is None:
        return "retry"
    now = locked[1]
    lease.claim_until = None
    # Transient failures leave an existing positive decision usable only
    # through its original expiry. Explicit denials take effect immediately.
    if result is True or result is False:
        lease.granted = result
        lease.valid_until = started + timedelta(seconds=60 if result else 15)
        decision = "allowed" if result else "denied"
    else:
        decision = "retry"
    lease.save(update_fields=["claim_until", "granted", "valid_until"])
    renewal.schedule(lease, now, decision, reservation)
    if decision == "retry" and lease.granted and lease.valid_until and lease.valid_until > now:
        return "allowed"
    return decision


def refresh(owner_id, *, reservation=None, generation=None):
    """One bounded lookup across competing API requests and workers for this owner."""
    if not _principal(owner_id):
        return "denied"
    if settings.ETEBASE_SIGNUP_MODE != "hosted-pass":
        active = get_user_model().objects.filter(pk=owner_id, is_active=True).exists()
        return "allowed" if active else "denied"
    if connection.in_atomic_block or not connection.get_autocommit():
        return "retry"
    claim = _claim(owner_id, reservation, generation)
    if isinstance(claim, str):
        return claim
    result = None
    if _PERMITS.acquire(blocking=False):
        try:
            # Rollback can leave one lookup in flight. Its answer cannot
            # pass the generation check in _apply.
            result = verify(owner_id)
        finally:
            _PERMITS.release()
    return _apply(owner_id, claim, result, reservation)
