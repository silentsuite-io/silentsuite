"""Bounded in-memory evidence for the optional Bridge report attachment."""

import re
import threading
import time
from collections import OrderedDict
from contextvars import ContextVar
from dataclasses import dataclass

from . import config, sync_reports
from .radicale.creds import CREDENTIALS_LOCK, REPORT_GENERATION, Credentials

LIMIT = 128
RETENTION_HOURS = 168
# Repeated anonymous probes cannot occupy the entire buffer.
_PUBLIC_LIMIT = 32
_DAV_OPERATIONS = {
    "OPTIONS": "discovery", "PROPFIND": "discovery",
    "GET": "read", "HEAD": "read", "REPORT": "read",
    "DELETE": "write", "MKCALENDAR": "write", "MKCOL": "write", "MOVE": "write",
    "POST": "write", "PROPPATCH": "write", "PUT": "write",
}
_DAV_TYPES = {**sync_reports.SERVICE_FOR_TYPE, config.EXTERNAL_CALENDAR_TYPE: "calendar"}
CODES = frozenset({
    "account_signed_in",
    "account_removed",
    "sign_in_failed_credentials",
    "sign_in_failed_unreachable",
    "sign_in_failed_not_silentsuite",
    "sign_in_failed_certificate",
    "sign_in_failed_other",
    "sync_start_failed",
    "sync_completed",
    "sync_recovered",
    "reauth_required",
    "sync_timed_out",
    "sync_stopped",
    "calendar_sync_failed",
    "contacts_sync_failed",
    "tasks_sync_failed",
    "sync_failed",
    "dav_sign_in_succeeded",
    "dav_sign_in_failed",
    "listener_started",
    "listener_bind_failed",
    "tls_handshake_failed",
} | {
    f"dav_{service}_{operation}_{outcome}"
    for service in ("calendar", "contacts", "tasks", "other")
    for operation in ("discovery", "read", "write")
    for outcome in ("responded", "rejected", "failed")
})

# What each app calls itself in its source code or, for Apple, in the notes of other servers.
_APP_NAMES = tuple((re.compile(pattern, re.IGNORECASE), name) for pattern, name in (
    (r"Mozilla/.* Thunderbird/", "Thunderbird"),
    (r"DAVx5/", "DAVx\u2075"),
    (r"CardDAV-Sync\b", "CardDAV-Sync"),
    (r"org\.tasks/", "Tasks.org"),
    # The GNOME calendar and contacts apps sync through Evolution's service.
    (r"Evolution/", "Evolution or GNOME"),
    (r"KDE DAV groupware client", "KDE"),
    (r"CalDavSynchronizer/", "Outlook CalDav Synchronizer"),
    (r"vdirsyncer/", "vdirsyncer"),
    # Reminders says iOS on some Macs too, so it names no device.
    (r"(mac|iOS/).* remindd/", "Apple Reminders"),
    (r"mac.* AddressBookCore/", "Apple Contacts"),
    (r"mac.* (CalendarAgent|dataaccessd)/", "Apple Calendar"),
    (r"iOS/.* dataaccessd/", "iPhone or iPad"),
    # Adds the account on a Mac and syncs nothing.
    (r"mac.* accountsd/", None),
))
# account -> app name -> time of its latest successful request. Shown on the dashboard only.
_apps = {}

_lock = threading.Lock()
_rows = OrderedDict()
_dropped_hour = None


@dataclass
class DavActivity:
    target_collection: str | None = None
    owner: str | None = None
    service: str | None = None
    legacy_owner: bool = False
    account: str | None = None


dav_request: ContextVar[DavActivity | None] = ContextVar("bridge_dav_activity", default=None)


@dataclass(frozen=True)
class Snapshot:
    payload: dict
    owners: frozenset
    expires: int
    dropped: bool


def _prune(hour):
    for key in list(_rows):
        if not 0 <= hour - key[1] < RETENTION_HOURS:
            del _rows[key]


def _public(key):
    owner, _, code = key
    return owner is None and (code.startswith(("dav_", "sign_in_failed_")) or code == "tls_handshake_failed")


def record(code, owner=None):
    """Keep only fixed codes and local credential generations."""
    global _dropped_hour
    if type(code) is not str or code not in CODES:
        return
    if owner is not None and (type(owner) is not str or not REPORT_GENERATION.fullmatch(owner)):
        return
    with _lock:
        hour = int(time.time() // 3600)
        _prune(hour)
        key = (owner, hour, code)
        if key in _rows:
            _rows[key] = min(255, _rows[key] + 1)
            return
        if _public(key):
            public = [row for row in _rows if _public(row)]
            if len(public) >= _PUBLIC_LIMIT:
                del _rows[public[0]]
                _dropped_hour = hour
        if len(_rows) >= LIMIT:
            _rows.popitem(last=False)
            _dropped_hour = hour
        _rows[key] = 1


def observe(code, owner=None):
    """Optional evidence must never alter setup, sync or DAV results."""
    try:
        record(code, owner)
    except Exception:
        pass


def forget(owner):
    if owner is not None:
        with _lock:
            for key in list(_rows):
                if key[0] == owner:
                    del _rows[key]


def capture_owner(user):
    """Read the exact account generation without issuing or refreshing one."""
    try:
        creds = Credentials()
        if creds.valid and creds.get_etebase(user):
            return creds.report_generation(user)
    except (OSError, ValueError):
        pass
    return None


def observe_current(code, user, owner):
    if owner is not None:
        with CREDENTIALS_LOCK:
            if owner == capture_owner(user):
                observe(code, owner)


def _active_owners():
    creds = Credentials()
    if not creds.valid:
        return None
    return {
        creds.report_generation(user) for user in creds.list_users() if creds.get_etebase(user)
    } - {None}


def snapshot(now, app_version):
    hour = int(now // 3600)
    with CREDENTIALS_LOCK:
        try:
            active = _active_owners()
        except (OSError, ValueError):
            active = None
        with _lock:
            _prune(hour)
            merged = {}
            owners = set()
            for (owner, at, code), count in list(_rows.items()):
                if owner is not None:
                    if active is None:
                        continue
                    if owner not in active:
                        del _rows[(owner, at, code)]
                        continue
                    owners.add(owner)
                key = (at, code)
                merged[key] = min(255, merged.get(key, 0) + count)
            dropped = _dropped_hour is not None and 0 <= hour - _dropped_hour < RETENTION_HOURS
    if not merged:
        return None
    entries = [
        {"hours_ago": hour - at, "code": code, "app_version": app_version, "count": count}
        for (at, code), count in sorted(merged.items())
    ]
    expires = (min(at for at, _ in merged) + RETENTION_HOURS) * 3600
    return Snapshot({"version": 1, "entries": entries}, frozenset(owners), expires, dropped)


def is_current(frozen):
    try:
        with CREDENTIALS_LOCK:
            return time.time() < frozen.expires and (
                not frozen.owners or frozen.owners <= (_active_owners() or set())
            )
    except (OSError, ValueError):
        return False


def note_dav_collection(path, col_type):
    request = dav_request.get()
    if request is not None and path == request.target_collection:
        service = _DAV_TYPES.get(col_type, "other") if type(col_type) is str else "other"
        if request.service is None:
            request.service = service
        elif request.service != service:
            request.service = "other"


def dav_outcome(request, method, status):
    operation = _DAV_OPERATIONS.get(method)
    if operation is None or status == "401" or request.legacy_owner:
        return
    if status.startswith(("2", "3")):
        outcome = "responded"
    elif status.startswith("4"):
        outcome = "rejected"
    elif status.startswith("5"):
        outcome = "failed"
    else:
        return
    observe(f"dav_{request.service or 'other'}_{operation}_{outcome}", request.owner)


def app_name(agent):
    """A fixed name for the app behind a request; what it sent is never kept."""
    for pattern, name in _APP_NAMES:
        if pattern.match(agent):
            return name
    return "Other app"


def note_app(account, agent):
    name = app_name(agent)
    if name is not None:
        with _lock:
            _apps.setdefault(account, {})[name] = time.time()


def forget_apps(account):
    with _lock:
        _apps.pop(account, None)


def recent_apps(accounts):
    """The latest sync of each app with any of these accounts, newest first."""
    latest = {}
    with _lock:
        for account in accounts:
            for name, at in _apps.get(account, {}).items():
                latest[name] = max(at, latest.get(name, at))
    return sorted(latest.items(), key=lambda entry: entry[1], reverse=True)
