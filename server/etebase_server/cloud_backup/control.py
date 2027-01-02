"""When automatic backups are available, who may use them, and what an account can change."""

from datetime import timedelta
from math import ceil
from uuid import uuid4

from django.conf import settings
from django.db import transaction
from django.utils import timezone

from etebase_server.fastapi import hosted
from etebase_server.fastapi.exceptions import HttpError
from etebase_server.fastapi.utils import PERMISSIONS_READ, PERMISSIONS_READWRITE, normalize_login_name
from etebase_server.hosted_caldav.keys import KeyUnavailable

from .models import BackupConfig, BackupUser, PendingRevoke
from .sealing import parse_public_key, seal
from .webdav import target_digest

INTERVALS = (1, 7, 30)
DEFAULT_INTERVAL_DAYS = 1
DEFAULT_KEEP = 7
MAX_KEEP = 60
CONNECTS = 10
CONNECT_WINDOW = timedelta(hours=24)
RUN_PAUSE = timedelta(minutes=10)


def allowed(user):
    """Which accounts may use backups. On the hosted service: Premium only.

    This is the only place that decides it. A self-hosted server has no plans, so there it is everyone.
    """
    if hosted.enabled():
        return hosted.plan(user.pk) == "premium"
    return settings.ETEBASE_SIGNUP_MODE != "hosted-pass"


def enabled():
    """What the server and the worker both need, apart from their half of the key."""
    is_hosted = hosted.enabled() or settings.ETEBASE_SIGNUP_MODE == "hosted-pass"
    return bool(
        settings.ETEBASE_CLOUD_BACKUP_ENABLED
        # A worker cannot apply permissions that depend on the request.
        and not PERMISSIONS_READ and not PERMISSIONS_READWRITE
        # A hosted server must never connect into its own network for a user.
        and not (settings.ETEBASE_CLOUD_BACKUP_ALLOW_PRIVATE and is_hosted)
    )


def _public_key():
    try:
        return parse_public_key(settings.ETEBASE_CLOUD_BACKUP_PUBLIC_KEY)
    except KeyUnavailable:
        return None


def available():
    return enabled() and _public_key() is not None


def google():
    """What a browser needs to ask Google for the permission, or None where Google Drive is not offered.

    The third setting, the client secret, is only for the worker, which does not start without it.
    """
    client, address = settings.ETEBASE_CLOUD_BACKUP_GOOGLE_CLIENT_ID, settings.ETEBASE_CLOUD_BACKUP_GOOGLE_REDIRECT_URI
    return {"clientId": client, "redirectUri": address} if client and address else None


def only():
    """The login names the operator limits this to while testing, or None for no limit."""
    names = settings.ETEBASE_CLOUD_BACKUP_ONLY
    return [normalize_login_name(name.strip()) for name in names.split(",") if name.strip()] if names else None


def offered(user):
    names = only()
    return names is None or user.username in names


def _too_many(wait):
    error = HttpError("rate_limited", "Too many requests. Try again later.", 429)
    error.headers = {"Retry-After": str(max(1, ceil(wait.total_seconds())))}
    return error


def _lock_active(user):
    if not type(user).objects.select_for_update().filter(pk=user.pk, is_active=True).exists():
        raise HttpError("account_unavailable", "Account unavailable.", 403)


def _limits(user):
    _lock_active(user)
    BackupUser.objects.get_or_create(pk=user.pk)
    return BackupUser.objects.select_for_update().get(pk=user.pk)


def _config(user):
    """The connection, locked, so a running job cannot store anything in between."""
    return BackupConfig.objects.select_for_update().filter(pk=user.pk).first()


def _connected(user):
    row = _config(user)
    if row is None:
        raise HttpError("not_connected", "No backup folder is connected.", 404)
    return row


def _iso(moment):
    return moment and moment.isoformat()


def view(user):
    row = BackupConfig.objects.filter(pk=user.pk).first()
    return {
        "allowed": allowed(user),
        "allowPrivate": settings.ETEBASE_CLOUD_BACKUP_ALLOW_PRIVATE,
        "kinds": ["webdav", "gdrive"] if google() else ["webdav"],
        "google": google(),
        "config": row and {
            "kind": row.kind,
            "host": row.host,
            "intervalDays": row.interval_days,
            "keep": row.keep,
            "state": row.state,
            "error": row.error,
            "damaged": row.damaged,
            "canDelete": row.can_delete,
            "lastSuccessAt": _iso(row.last_success_at),
            "lastAttemptAt": _iso(row.last_attempt_at),
            "lastSize": row.last_size,
            "nextRunAt": _iso(row.next_run_at),
            "fileCount": row.files.filter(state="verified").count(),
        },
    }


def connect(user, login, address, interval_days, keep):
    """Store a new connection, in place of an older one. Call with the account's credentials locked.

    `address` is None for Google Drive.
    """
    now = timezone.now()
    limits = _limits(user)
    if limits.connect_window_start is None or now - limits.connect_window_start >= CONNECT_WINDOW:
        limits.connect_window_start, limits.connect_count = now, 0
    if limits.connect_count >= CONNECTS:
        raise _too_many(limits.connect_window_start + CONNECT_WINDOW - now)
    limits.connect_count += 1
    limits.save()

    if address is None:
        # Only the worker can find out which Google account this is.
        host, digest = "Google Drive", ""
    else:
        # A folder link has no user name, whatever was typed next to it.
        host, digest = address.host, target_digest(address, "" if address.share else login["username"])
    old = _config(user)
    row = BackupConfig(user=user)
    if old is not None:
        PendingRevoke.take_from(old)
        if old.kind == login["kind"] == "gdrive":
            # Until the worker knows better, it is the same Google account as before.
            row.previous_digest, row.folder_id = old.target_digest or old.previous_digest, old.folder_id
        if old.kind == login["kind"] and (address is None or old.target_digest == digest):
            # The same folder, usually with a new password. Its files are still ours to clean up.
            row.last_success_at, row.last_size = old.last_success_at, old.last_size
        else:
            old.files.all().delete()
    key = _public_key()
    row.generation = uuid4()
    row.kind, row.host, row.target_digest = login["kind"], host, digest
    row.key_version, row.sealed = key.version, seal(key, user.pk, row.generation, login)
    row.interval_days, row.keep = interval_days, keep
    row.next_run_at = now
    row.save()


@transaction.atomic
def change(user, interval_days, keep):
    _lock_active(user)
    row = _connected(user)
    if keep is not None:
        row.keep = keep
    if interval_days is not None:
        row.interval_days = interval_days
        if row.next_run_at is not None:
            # From monthly to daily must not wait for the end of the month.
            row.next_run_at = min(row.next_run_at, timezone.now() + timedelta(days=interval_days))
    row.save(update_fields=["keep", "interval_days", "next_run_at"])


@transaction.atomic
def request_run(user):
    limits = _limits(user)
    now = timezone.now()
    if limits.run_requested_at is not None and now - limits.run_requested_at < RUN_PAUSE:
        raise _too_many(limits.run_requested_at + RUN_PAUSE - now)
    row = _connected(user)
    row.next_run_at, row.attempts = now, 0
    row.can_delete = True  # The user may have allowed it since. The run finds out.
    row.save(update_fields=["next_run_at", "attempts", "can_delete"])
    limits.run_requested_at = now
    limits.save()


@transaction.atomic
def disconnect(user):
    _lock_active(user)
    row = _config(user)
    if row is not None:
        row.delete()


@transaction.atomic
def end(user_id):
    """Forget the connection of a hosted account that is being deleted, whether backups are offered or not."""
    row = BackupConfig.objects.select_for_update().filter(pk=user_id).first()
    if row is not None:
        row.delete()
