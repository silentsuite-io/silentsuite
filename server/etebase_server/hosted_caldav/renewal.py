"""Renew access for active hosted shares independently of provider poll times."""

from datetime import timedelta

from django.conf import settings
from django.db import transaction
from django.db.models import F, Q
from django.db.models.functions import Now

from etebase_server.outbound_caldav import config as sharing
from etebase_server.outbound_caldav.models import GrantSource

from . import config
from .models import AccessLease

EARLY = timedelta(seconds=20)
_RETRY = timedelta(seconds=5)
_RESERVE = timedelta(seconds=10)


def configured():
    return settings.ETEBASE_SIGNUP_MODE == "hosted-pass" and sharing.v2_enabled()


def eligible(owner_id):
    # The hosted source can be secondary to a native anchor. Do not require a
    # current billing decision here: this lookup is how an expired lease recovers.
    return GrantSource.objects.filter(
        grant__owner_id=owner_id, grant__owner__is_active=True, grant__contract_version=2, grant__active=True,
        hosted_source__owner_id=owner_id, hosted_source__state="active", expected_epoch=F("hosted_source__epoch"),
    ).filter(Q(hosted_source__valid_until=None) | Q(hosted_source__valid_until__gt=Now())).exists()


def arm(owner_id):
    """Called under the owner lock after source or grant changes, including removal."""
    if settings.ETEBASE_SIGNUP_MODE != "hosted-pass":
        return
    lease = AccessLease.objects.select_for_update().filter(owner_id=owner_id).annotate(now=Now()).first()
    if not lease:
        return
    if not eligible(owner_id):
        due = None
    elif lease.claim_until and lease.claim_until > lease.now and lease.renew_at is not None:
        # A concurrent publication must not replace an in-flight reservation.
        return
    elif lease.granted and lease.valid_until:
        due = max(lease.now, lease.valid_until - EARLY)
    else:
        due = lease.renew_at or lease.now
    if lease.renew_at != due:
        lease.renew_at = due
        lease.save(update_fields=["renew_at"])


@transaction.atomic
def _reserve(generation):
    from . import access

    if access.lock_generation(generation) is None or not config.enabled():
        return None
    # Release the lease before taking the owner lock in refresh.
    lease = (
        AccessLease.objects.select_for_update(skip_locked=True).filter(renew_at__lte=Now())
        .annotate(now=Now()).order_by("renew_at", "owner_id").first()
    )
    if lease is None:
        return None
    lease.renew_at = lease.now + _RESERVE
    lease.save(update_fields=["renew_at"])
    return lease.owner_id, lease.renew_at


def schedule(lease, now, outcome, reservation):
    """Caller holds owner and lease locks. Never overwrite a later reservation."""
    if lease.renew_at is None or (reservation is not None and lease.renew_at != reservation):
        return
    if reservation is not None and not eligible(lease.owner_id):
        due = None
    elif outcome == "denied":
        due = now + timedelta(hours=1)
    elif outcome == "allowed":
        due = max(lease.valid_until - EARLY, now + _RETRY)
        if reservation is None and lease.renew_at <= due:
            return
    elif reservation is None:
        return
    elif lease.granted and lease.valid_until and lease.valid_until > now:
        due = min(now + _RETRY, lease.valid_until)
    else:
        due = now + timedelta(minutes=1)
    lease.renew_at = due
    lease.save(update_fields=["renew_at"])


def run_once(generation):
    from . import access

    if not configured():
        return False
    reserved = _reserve(generation)
    if reserved is None:
        return False
    owner_id, reservation = reserved
    access.refresh(owner_id, reservation=reservation, generation=generation)
    return True
