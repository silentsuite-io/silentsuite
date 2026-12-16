from datetime import timedelta

from django.conf import settings
from django.db import connection
from django.db.models.functions import Now

from etebase_server.fastapi.utils import PERMISSIONS_READ, PERMISSIONS_READWRITE
from etebase_server.outbound_caldav.config import https_origin

from . import keys
from .models import DeploymentGate


def origins():
    api = https_origin(settings.ETEBASE_HOSTED_CALDAV_ORIGIN)
    web = https_origin(settings.ETEBASE_HOSTED_CALDAV_WEB_ORIGIN)
    if not api or not web or not settings.ETEBASE_HOSTED_CALDAV_SAFE_INGRESS:
        return None, set()
    allowed = {api, web}
    if settings.ETEBASE_HOSTED_CALDAV_DESKTOP:
        allowed.add("silentsuite-desktop://app")
    return api, allowed


def configured():
    # A worker can't apply request-dependent authorization on the owner's behalf.
    if (not settings.ETEBASE_HOSTED_CALDAV_ENABLED or not settings.ETEBASE_HOSTED_CALDAV_ISOLATED_EGRESS
            or connection.vendor != "postgresql" or PERMISSIONS_READ or PERMISSIONS_READWRITE
            or not origins()[0] or not settings.ETEBASE_HOSTED_CALDAV_DEPLOYMENT):
        return False
    try:
        keys.load_keyring()
    except keys.KeyUnavailable:
        return False
    return True


def enabled():
    # The worker writes heartbeats using the database clock.
    now = Now()
    return configured() and DeploymentGate.objects.filter(
        pk=1, enabled=True, heartbeat__gte=now - timedelta(minutes=2), heartbeat__lte=now
    ).exists()


def entitled(owner):
    # A signup pass proves initial registration, not an ongoing subscription.
    # Hosted deployments stay closed until Billing supplies current authorization.
    return owner.is_active and settings.ETEBASE_SIGNUP_MODE != "hosted-pass"
