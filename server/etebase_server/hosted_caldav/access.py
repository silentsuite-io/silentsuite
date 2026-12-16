"""Short-lived hosted calendar eligibility, independent of provider credentials."""

from datetime import timedelta
from hashlib import sha256
from threading import BoundedSemaphore

from django.conf import settings
from django.contrib.auth import get_user_model
from django.db import connection, transaction
from django.db.models.functions import Now

from . import config
from .access_transport import verify
from .models import AccessLease, DeploymentGate

_PERMITS = BoundedSemaphore(2)
_CLAIM = timedelta(seconds=5)
_EARLY = timedelta(seconds=20)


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


def _lock(owner_id):
    # Match owner admission order. Shared gate locks let unrelated owners proceed.
    if connection.vendor == "postgresql":
        table = connection.ops.quote_name(DeploymentGate._meta.db_table)
        with connection.cursor() as cursor:
            cursor.execute(f"SELECT id FROM {table} WHERE id = 1 FOR SHARE")
    owner = get_user_model().objects.select_for_update().filter(pk=owner_id, is_active=True).first()
    if owner is None:
        return "denied"
    if settings.ETEBASE_SIGNUP_MODE != "hosted-pass" or not config.enabled():
        return "retry"
    # API and worker processes use one clock for both claim and lease expiry.
    gate = DeploymentGate.objects.filter(pk=1, enabled=True).annotate(now=Now()).first()
    if gate is None:
        return "retry"
    return (gate.generation, _deployment()), gate.now


@transaction.atomic
def _claim(owner_id):
    locked = _lock(owner_id)
    if isinstance(locked, str):
        return locked
    scope, now = locked
    lease = AccessLease.objects.select_for_update().filter(owner_id=owner_id).first()
    if lease is None:
        lease = AccessLease(owner_id=owner_id)
    if (lease.generation, lease.deployment) != scope:
        lease.generation, lease.deployment = scope
        lease.valid_until = lease.claim_until = None
    valid = lease.valid_until and lease.valid_until > now
    if valid and not lease.granted:
        return "denied"
    if valid and lease.valid_until > now + _EARLY:
        return "allowed"
    if lease.claim_until and lease.claim_until > now:
        return "allowed" if valid else "retry"
    lease.fence += 1
    lease.claim_until = now + _CLAIM
    lease.save()
    return scope, lease.fence, now


@transaction.atomic
def _apply(owner_id, claim, result):
    scope, fence, started = claim
    locked = _lock(owner_id)
    if isinstance(locked, str) or locked[0] != scope or not started <= locked[1] < started + _CLAIM:
        return "retry"
    lease = AccessLease.objects.select_for_update().filter(
        owner_id=owner_id, generation=scope[0], deployment=scope[1], fence=fence, claim_until=started + _CLAIM,
    ).first()
    if lease is None:
        return "retry"
    lease.claim_until = None
    lease.granted = result is True
    # A timeout is not a subscription denial. Never extend a lease by network latency.
    if result is True or result is False:
        lease.valid_until = started + timedelta(seconds=60 if result else 15)
    else:
        lease.valid_until = None
    lease.save(update_fields=["claim_until", "granted", "valid_until"])
    if lease.valid_until is None:
        return "retry"
    return "allowed" if lease.granted else "denied"


def refresh(owner_id):
    """One bounded lookup across competing API requests and workers for this owner."""
    if not _principal(owner_id):
        return "denied"
    if settings.ETEBASE_SIGNUP_MODE != "hosted-pass":
        active = get_user_model().objects.filter(pk=owner_id, is_active=True).exists()
        return "allowed" if active else "denied"
    if connection.in_atomic_block or not connection.get_autocommit():
        return "retry"
    claim = _claim(owner_id)
    if isinstance(claim, str):
        return claim
    result = None
    if _PERMITS.acquire(blocking=False):
        try:
            result = verify(owner_id)
        finally:
            _PERMITS.release()
    return _apply(owner_id, claim, result)
