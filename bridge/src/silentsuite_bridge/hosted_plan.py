"""Live hosted entitlements and offline restrictions for personal DAV."""

from dataclasses import dataclass
from urllib.parse import urlsplit

import msgpack

from . import scheduler_busy, session_renewal


@dataclass(frozen=True)
class Plan:
    name: str
    owned: frozenset[str] = frozenset()
    incoming: frozenset[str] = frozenset()
    editable: frozenset[str] = frozenset()
    revision: int | None = None

    @property
    def allows_premium(self):
        return self.name in ("premium", "legacy")

    @property
    def unavailable(self):
        return self.name in ("unknown", "unauthorized")

    def paused(self, uid):
        return (uid in self.owned or uid in self.incoming) and uid not in self.editable


UNKNOWN = Plan("unknown")
LEGACY = Plan("legacy")
_ROUTE = "/api/v1/hosted-plan/"


def is_hosted(url):
    return isinstance(url, str) and (urlsplit(url).hostname or "").rstrip(".") == "server.silentsuite.io"


def _endpoint(account):
    endpoint = scheduler_busy.session_endpoint(account)
    if not is_hosted(endpoint[0]) or urlsplit(endpoint[0]).scheme != "https":
        raise ValueError("Unexpected hosted endpoint")
    return endpoint


def read(account, server):
    """Only a missing status route indicates a pre-rollout server."""
    try:
        if not is_hosted(server):
            return LEGACY
        def get(route):
            # A 401 renews the session once and re-sends this request.
            return session_renewal.token_request(
                account, lambda endpoint: scheduler_busy._request(endpoint, "GET", route, api=""), _endpoint,
            )

        try:
            data = get(_ROUTE)
        except scheduler_busy._Refused as error:
            if error.status == 404:
                return LEGACY
            raise
        name = data["plan"]
        if name in ("legacy", "premium"):
            return Plan(name)
        if name != "free":
            return UNKNOWN
        if "storagePercent" in data:
            percent = data["storagePercent"]
            if type(percent) is not int or not 0 <= percent <= 100:
                return UNKNOWN
        choices = get(_ROUTE + "selection/")
        revision = choices["revision"]
        if type(revision) is not int or revision < 0:
            return UNKNOWN
        groups = [choices[key] for key in ("ownedCollections", "incomingCollections", "editableCollections")]
        if all(isinstance(group, list) and all(isinstance(uid, str) and uid for uid in group) for group in groups):
            owned, incoming, editable = map(frozenset, groups)
            if owned.isdisjoint(incoming) and editable <= (owned | incoming):
                return Plan("free", owned, incoming, editable, revision)
    except scheduler_busy._Refused as error:
        if error.status == 401:
            return Plan("unauthorized")
    except Exception:
        # Never pass SDK session data, response bodies or network errors to logs.
        pass
    return UNKNOWN


def for_service(service):
    return read(getattr(service, "etebase", None), getattr(service, "remote_url", None))


def restrictions(plan):
    """Keep only Free restrictions, never a cached permission for network work."""
    if plan.name == "free":
        return msgpack.packb([sorted(plan.owned), sorted(plan.incoming), sorted(plan.editable)])
    return None


def dav_access(service):
    """Fresh DAV sessions already loaded the account's server-bound cache row."""
    if not is_hosted(getattr(service, "remote_url", None)):
        return LEGACY
    data = service.user.free_restrictions
    if data is None:
        return LEGACY
    # A home PROPFIND visits every collection on this one request-local session.
    cached = getattr(service, "_dav_restrictions", None)
    if cached is not None and cached[0] == data:
        return cached[1]
    try:
        owned, incoming, editable = msgpack.unpackb(data, raw=False)
        plan = Plan("free", frozenset(owned), frozenset(incoming), frozenset(editable))
    except (TypeError, ValueError):
        return UNKNOWN
    service._dav_restrictions = (data, plan)
    return plan


def reconcile_calendar_slot(service, plan, collections):
    """The server groups generated and personal calendars by the same opaque type."""
    from . import birthdays

    if plan.revision is None:
        return plan
    personal, generated = [], []
    for entry in collections:
        if entry.uid not in plan.owned or entry.col_type != birthdays.CALENDAR_TYPE:
            continue
        content = birthdays._read_content(entry.col)
        if content is None:
            return plan
        if birthdays.parse_birthday_marker(content) is None:
            personal.append(entry.uid)
        else:
            generated.append(entry.uid)

    # Never choose between personal calendars. A generated calendar alone
    # must leave its slot vacant so a first personal calendar can be created.
    if generated and len(personal) == 1 and personal[0] not in plan.editable:
        change = {"editableCollection": personal[0]}
    elif not personal and len(generated) == 1 and generated[0] in plan.editable:
        change = {"vacateCollection": generated[0]}
    else:
        return plan

    service._assert_session_current()
    try:
        # A 401 renews the session once and re-sends the same choice and revision.
        session_renewal.token_request(
            service.etebase,
            lambda endpoint: scheduler_busy._request(
                endpoint, "POST", _ROUTE, {**change, "revision": plan.revision}, api="", expected=204,
            ),
            _endpoint,
        )
    except scheduler_busy._Refused as error:
        if error.status == 401:
            return Plan("unauthorized")
        if error.status != 409:
            return UNKNOWN
    except Exception:
        return UNKNOWN
    # Both success and a stale revision require a fresh authoritative read.
    # Never replay a stale choice over another device's decision.
    service._assert_session_current()
    return for_service(service)
