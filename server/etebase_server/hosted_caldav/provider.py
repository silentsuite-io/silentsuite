"""Synchronous, storage-free CalDAV operations for the fenced worker only."""

import re
import uuid
from datetime import datetime, timezone
from functools import wraps
from urllib.parse import unquote_to_bytes
from xml.etree import ElementTree as ET

from vobject.base import backslashEscape

from .parsing import external_dav_parse as dav, external_ical as ical
from .transport import ICS_LIMIT, EventTooLarge, ReadLimit, Transport, absolute, member_url

D = "{DAV:}"
C = "{urn:ietf:params:xml:ns:caldav}"
ProviderError = dav.ProviderError
_COLLECTION = (
    D + "resourcetype", D + "current-user-principal", D + "current-user-privilege-set",
    D + "displayname", D + "supported-report-set", C + "supported-calendar-component-set",
)
_MEMBER = (D + "resourcetype", D + "current-user-privilege-set", D + "getetag", C + "schedule-tag")
_MAX_MEMBERS = 2000


def _boundary(function):
    @wraps(function)
    def call(*args, **kwargs):
        try:
            return function(*args, **kwargs)
        except ProviderError as error:
            if error.code not in ("invalid", "incomplete"):
                raise
        except (ValueError, OverflowError):
            pass
        raise ProviderError("transient")
    return call


def _require(condition, code="transient"):
    if not condition:
        raise ProviderError(code)


def _child(client, parent, href, *, calendar=False):
    url = absolute(href, client.origin)
    _require(url.startswith(parent) and parent.endswith("/"))
    tail = url[len(parent):]
    if calendar:
        _require(tail.endswith("/"))
        tail = tail[:-1]
    _require(tail and "/" not in tail)
    return url


def _query(client, url, names, depth=0, *, report=None, discovery=False):
    request = report if report is not None else ET.Element(D + "propfind")
    prop = ET.SubElement(request, D + "prop")
    for name in names:
        ET.SubElement(prop, name)
    return client.request(
        "REPORT" if report is not None else "PROPFIND", url,
        headers={"Depth": str(depth), "Content-Type": "application/xml"},
        body=ET.tostring(request, encoding="utf-8"), discovery=discovery,
    )


def _multi(client, url, names, depth=0, *, report=None, selected=False, response=None):
    if response is None:
        response = _query(client, url, names, depth, report=report)
    status, headers, body = response
    if report is not None and status in (405, 501):
        return None
    if report is not None and status == 403:
        error = dav._xml(body)
        if error.tag == D + "error" and error.find(D + "valid-sync-token") is not None:
            return None
    if status == 403 and selected:
        raise ProviderError("revoked")
    if status == 403 and names == _MEMBER:
        raise ProviderError("uncertain")
    if status == 404 and not selected and not depth and report is None:
        return None
    _require(status == 207 and headers.get_content_type() in ("application/xml", "text/xml")
             and "Content-Range" not in headers)
    try:
        root = dav._xml(body)
    except ProviderError:
        raise ProviderError("uncertain") from None
    _require(root.tag == D + "multistatus")
    allowed = {D + "response", D + "responsedescription"}
    if report is not None:
        allowed.add(D + "sync-token")
    _require(all(node.tag in allowed for node in root))
    for row in root.findall(D + "response"):
        _require(row.find(D + "location") is None)
        if row.find(D + "error") is not None:
            # Only the collection-level paging signal may carry a DAV error.
            _require(report is not None and dav._status(row) == 507
                     and absolute(dav._text(row, D + "href"), client.origin) == url)
        _require(all(part.find(D + "error") is None for part in row.findall(D + "propstat")))
    return root


def _member_href(client, row, *, allow_collection=False):
    try:
        href = dav._text(row, D + "href")
    except ProviderError:
        raise ProviderError("uncertain") from None
    return member_url(href, client.origin, client.collection, allow_collection=allow_collection)


def _one(client, url, names, *, selected=False, response=None):
    root = _multi(client, url, names, selected=selected, response=response)
    if root is None:
        return None
    rows = root.findall(D + "response")
    _require(len(rows) == 1, "uncertain" if names == _MEMBER else "transient")
    if names == _MEMBER:
        _require(_member_href(client, rows[0]) == url, "uncertain")
    else:
        _require(absolute(dav._text(rows[0], D + "href"), client.origin) == url)
    if rows[0].find(D + "status") is not None:
        _require(rows[0].find(D + "propstat") is None)
        status = dav._status(rows[0])
        if status == 404 and not selected:
            return None
        if status == 403 and selected:
            raise ProviderError("revoked")
        if status == 403 and names == _MEMBER:
            raise ProviderError("uncertain")
        raise ProviderError("transient")
    try:
        return dav._props(rows[0])
    except ProviderError as error:
        if error.code == "denied":
            raise ProviderError("uncertain" if names == _MEMBER else "transient") from None
        raise


def _link(client, props, tag):
    node = props[tag]
    _require(len(node) == 1)
    return absolute(dav._text(node, D + "href"), client.origin)


def _principal(client, props):
    _require(props is not None, "not_found")
    _require(props and D + "current-user-principal" in props)
    return _link(client, props, D + "current-user-principal")


def _calendar(props):
    kind = props.get(D + "resourcetype")
    return (kind is not None and kind.find(D + "collection") is not None
            and kind.find(C + "calendar") is not None)


def _rights(props):
    acl = props.get(D + "current-user-privilege-set")
    _require(acl is not None and all(item.tag == D + "privilege" and len(item) == 1
                                     and not len(item[0]) for item in acl))
    return dav._rights(props)


def _candidate(client, url, props, principal, identifier=None):
    _require(url.endswith("/") and _calendar(props))
    _require(_principal(client, props) == principal, "revoked" if identifier else "transient")
    components = props.get(C + "supported-calendar-component-set")
    _require(components is not None and any(
        item.get("name") == "VEVENT" for item in components.findall(C + "comp")
    ), "unsupported")
    rights = [name for name, allowed in _rights(props).items() if allowed]
    _require("read" in rights, "revoked" if identifier else "denied")
    display = props.get(D + "displayname")
    label = (display.text or "").strip() if display is not None and not len(display) else ""
    return {
        "candidateId": identifier or str(uuid.uuid4()), "collection": url, "principal": principal,
        "label": label if 0 < len(label) <= 256 and label.isprintable() else "Calendar",
        "rights": rights,
    }


def _service_url(url):
    # Nextcloud displays the service path without the collection slash.
    return url + "/" if url.endswith("/remote.php/dav") else url


def _entry(client):
    url = _service_url(client.endpoint)
    well_known = client.origin + "/.well-known/caldav"
    response = _query(client, url, _COLLECTION, discovery=True)
    if url == client.origin + "/" and response[0] in (404, 405):
        url = well_known
        response = _query(client, url, _COLLECTION, discovery=True)
    if url == well_known and response[0] in (301, 302, 307, 308):
        locations = response[1].get_all("Location", [])
        _require(len(locations) == 1, "unsupported")
        url = _service_url(absolute(locations[0], client.origin))
        _require(url != well_known, "unsupported")
        # A fresh guarded exchange checks DNS and TLS again. No second hop.
        response = None
    return url, _one(client, url, _COLLECTION, response=response)


@_boundary
def discover(credentials, *, guard=lambda: None):
    client = Transport(credentials, guard)
    url, props = _entry(client)
    principal = _principal(client, props)
    if _calendar(props):
        return [_candidate(client, url, props, principal)]
    homes = _one(client, principal, (C + "calendar-home-set",))
    _require(homes and C + "calendar-home-set" in homes)
    home = _link(client, homes, C + "calendar-home-set")
    _require(home.endswith("/"))
    root = _multi(client, home, _COLLECTION, 1)
    seen = set()
    choices = []
    for row in root.findall(D + "response"):
        url = absolute(dav._text(row, D + "href"), client.origin)
        _require(url not in seen)
        seen.add(url)
        props = dav._props(row)
        if url == home:
            continue
        _child(client, home, url, calendar=url.endswith("/"))
        if _calendar(props) and dav._rights(props)["read"]:
            components = props.get(C + "supported-calendar-component-set")
            if components is not None and any(item.get("name") == "VEVENT" for item in components.findall(C + "comp")):
                choices.append(_candidate(client, url, props, principal))
                _require(len(choices) <= 64, "unsupported")
    _require(home in seen)
    return choices


def _bind(profile, guard):
    client = Transport(profile["input"], guard)
    old = profile["candidate"]
    url = absolute(old["collection"], client.origin)
    props = _one(client, url, _COLLECTION, selected=True)
    candidate = _candidate(client, url, props, old["principal"], old["candidateId"])
    client.collection = url
    reports = props.get(D + "supported-report-set")
    sync = reports is not None and reports.find(".//" + D + "sync-collection") is not None
    return client, candidate, sync


def _member_info(props):
    kind = props.get(D + "resourcetype")
    _require(kind is not None and not len(kind))
    rights = _rights(props)
    _require(rights["read"], "uncertain")
    prop = props.get(D + "getetag")
    etag = dav._strong(prop.text) if prop is not None and not len(prop) else None
    return {"etag": etag, "scheduled": C + "schedule-tag" in props, "rights": rights}


def check_spelling(spellings, href):
    # Decoded bytes are only a collision detector. Never use them as a target.
    key = unquote_to_bytes(href.rsplit("/", 1)[-1])
    _require(spellings.setdefault(key, href) == href, "uncertain")


def _listing(client, url, stage, sync, spellings):
    root = None
    if sync:
        report = ET.Element(D + "sync-collection")
        token = stage["token"]
        ET.SubElement(report, D + "sync-token").text = dav._token(token) if token is not None else None
        ET.SubElement(report, D + "sync-level").text = "1"
        root = _multi(client, url, _MEMBER, report=report)
    full = root is None
    if full:
        if stage["pages"] >= 32:
            raise ReadLimit()
        stage.update(token=None, full=True, listed={})
        root = _multi(client, url, _MEMBER, 1)
    else:
        token = dav._token(dav._text(root, D + "sync-token"))
        _require(not stage["pages"] or token not in stage["seen"])
        stage["token"] = token
    seen_self = False
    listed = stage["listed"]
    fallback = False
    for row in root.findall(D + "response"):
        href = _member_href(client, row, allow_collection=True)
        if href == url:
            _require(not seen_self)
            seen_self = True
            if full:
                _require(_calendar(dav._props(row)))
            else:
                _require(dav._status(row) == 507 and row.find(D + "propstat") is None)
            continue
        if len(listed) >= 2 * _MAX_MEMBERS:
            raise ReadLimit()
        check_spelling(spellings, href)
        _require(href not in listed, "uncertain")
        if row.find(D + "status") is not None:
            _require(not full and dav._status(row) == 404 and row.find(D + "propstat") is None)
            listed[href] = False
        else:
            props = dav._props(row)
            # Some REPORT implementations return only validators. Fall back
            # to a complete ACL listing without advancing the incomplete token.
            if not full and not {D + "resourcetype", D + "current-user-privilege-set"} <= props.keys():
                fallback = True
                listed[href] = None
            else:
                listed[href] = _member_info(props)
    if fallback:
        # Keep every reported spelling, even those after the incomplete row.
        return _listing(client, url, stage, False, spellings)
    stage["pages"] += 1
    _require(not full or seen_self)
    if not full and seen_self:
        if stage["pages"] >= 32:
            raise ReadLimit()
        _require(token not in stage["seen"])
        stage["seen"].append(token)
        return False
    return True


def _ordinary(body):
    if len(body) > ICS_LIMIT or not ical.is_editable_resource(body):
        return False
    # Provider extensions and delivery parameters can bypass standard iTIP
    # markers. Unknown X-properties remain visible but are never sent back.
    for span in ical._logical_lines(body):
        line = ical._read_line(*span)
        if (line.name.startswith("X-") or any(
            key.startswith("X-") or key in {"RSVP", "PARTSTAT", "SENT-BY", "DELEGATED-TO",
                                            "DELEGATED-FROM", "CUTYPE", "ROLE", "MEMBER"}
            for key in line.params
        ) or (line.name == "ACTION" and line.value.upper() not in ("DISPLAY", "AUDIO"))):
            return False
    return True


def _member_rights(candidate, info):
    if info["scheduled"] or not info["etag"]:
        return []
    # DAV unbind belongs to the parent calendar. A writable event may
    # advertise only write-content, while a read-only event stays protected.
    rights = info["rights"]
    allowed = []
    if rights["update"] and "update" in candidate["rights"]:
        allowed.append("update")
    if "delete" in candidate["rights"] and (rights["delete"] or rights["update"]):
        allowed.append("delete")
    return allowed


def _read(client, candidate, href, info=None):
    _require(member_url(href, client.origin, candidate["collection"]) == href, "uncertain")
    if info is None:
        props = _one(client, href, _MEMBER)
        if props is not None:
            info = _member_info(props)
    try:
        status, headers, body = client.request("GET", href, headers={"Accept": "text/calendar"})
        if info is None and status == 404:
            return None
        _require(status not in (403, 404) and info is not None, "uncertain")
        _require(status == 200)
        _require(headers.get_content_type() == "text/calendar" and "Content-Range" not in headers)
        if len(body) > ICS_LIMIT:
            raise EventTooLarge()
    except EventTooLarge as error:
        error.overflow.update(oversized=1, fileLabel=_file_label(href))
        raise
    dav._calendar_envelope(body)
    text = body.decode("utf-8")
    etag = dav._strong(headers.get("ETag"))
    if etag and info["etag"]:
        _require(etag == info["etag"], "uncertain")
    else:
        etag = None
    allowed = _member_rights(candidate, info)
    if not etag or "Schedule-Tag" in headers or not _ordinary(body):
        allowed = []
    return {"href": href, "etag": etag, "ics": text, "rights": ["read", *allowed]}


def _file_label(href):
    leaf = href.rsplit("/", 1)[-1]
    return leaf if re.fullmatch(r"[A-Za-z0-9_-]{1,60}\.ics", leaf, re.I | re.ASCII) else None


@_boundary
def snapshot(profile, previous, stage=None, *, guard=lambda: None):
    client, candidate, sync = _bind(profile, guard)
    if stage is None:
        token = profile.get("token")
        stage = {"done": False, "candidate": candidate, "pages": 0, "token": token,
                 "full": token is None, "listed": {}, "seen": [token], "resources": [], "size": 0}
    _require(not stage["done"] and stage["candidate"]["rights"] == candidate["rights"], "uncertain")
    if "pending" not in stage:
        # A failed page must leave the worker's previous checkpoint retryable.
        stage = dict(stage, seen=stage["seen"].copy(), listed=stage["listed"].copy())
        spellings = {}
        for item in previous:
            check_spelling(spellings, item["href"])
        for href in profile.get("intentHrefs", ()):
            check_spelling(spellings, href)
        for href in stage["listed"]:
            check_spelling(spellings, href)
        if not _listing(client, candidate["collection"], stage, sync, spellings):
            return stage
        old = {item["href"]: item for item in previous}
        _require(len(old) == len(previous) <= _MAX_MEMBERS)
        if not stage["full"] and old.keys() - stage["listed"].keys():
            # A sync token covers content, not necessarily ACL changes. Refresh
            # omitted members together without advancing past the report token.
            token, delta = stage["token"], stage["listed"]
            _listing(client, candidate["collection"], stage, False, spellings)
            # Never advance past a new member omitted by a partial listing,
            # or let an older listing undo a reported deletion.
            _require(all(bool(info) == (href in stage["listed"]) for href, info in delta.items()), "uncertain")
            stage["token"] = token
        listed = stage["listed"]
        live = {href for href, present in listed.items() if present}
        # Pop all known paths and absence probes before admitting new files.
        new = sorted(live - old.keys(), reverse=True)
        pending = set(old)
        stage.update(newCount=len(new), removed=[], liveCount=len(live))
        if len(live) > _MAX_MEMBERS:
            stage["overflow"] = {"listed": len(live), "oversized": 0, "excess": len(live) - _MAX_MEMBERS,
                                 "fileLabel": None, "blocked": False}
        resources = []
        for href in sorted(live & old.keys()):
            info, cached = listed[href], old[href]
            if not info["etag"] or info["etag"] != cached["etag"]:
                continue
            rights = ["read", *_member_rights(candidate, info)]
            # Never grant new permissions from cached bytes. A former read-only
            # event may carry a Schedule-Tag only visible in the GET headers.
            if set(rights) <= set(cached["rights"]):
                resources.append(dict(cached, rights=rights))
                pending.remove(href)
        size = sum(len(item["ics"].encode()) for item in resources)
        if size > 32 << 20:
            raise ReadLimit()
        pending = new + sorted(pending)
        stage.update(pending=pending, resources=resources, size=size,
                     listed={href: listed.get(href) or None for href in pending})
    elif stage["pending"]:
        href = stage["pending"][-1]
        info = stage["listed"][href]
        missing = info is None
        try:
            item = _read(client, candidate, href, info)
            if item is None:
                # Check the parent's identity and read permission after both 404s.
                _, current, _ = _bind(profile, guard)
                _require(current["rights"] == candidate["rights"], "uncertain")
        except EventTooLarge as error:
            error.overflow.update(listed=stage.get("liveCount"))
            # Older checkpoints cannot prove this is a new path.
            if missing or len(stage["pending"]) > stage.get("newCount", 0):
                raise
            overflow = stage.setdefault("overflow", dict(error.overflow, blocked=False, oversized=0))
            overflow["oversized"] += 1
            if not overflow["fileLabel"]:
                overflow["fileLabel"] = _file_label(href)
            overflow["excess"] = max(0, stage["liveCount"] - overflow["oversized"] - _MAX_MEMBERS)
            item = None
        except ProviderError as error:
            if missing and error.code not in ("revoked", "unauthorized", "transient", "uncertain"):
                raise ProviderError("uncertain", error.retry_after) from None
            raise
        else:
            _require((item is None) == missing, "uncertain")
            if missing:
                stage.setdefault("removed", []).append(href)
        if item is not None:
            size = stage["size"] + len(item["ics"].encode())
            if size > 32 << 20:
                raise ReadLimit()
            stage["size"] = size
            stage["resources"].append(item)
        stage["pending"].pop()
        del stage["listed"][href]
    if "overflow" in stage:
        stage["token"] = None
        if stage["pending"] and len(stage["resources"]) == _MAX_MEMBERS:
            _require(len(stage["pending"]) <= stage["newCount"], "uncertain")
            overflow = stage["overflow"]
            overflow["excess"] = len(stage["pending"])
            if not overflow["fileLabel"]:
                overflow["fileLabel"] = _file_label(stage["pending"][-1])
            stage["pending"].clear()
    if not stage["pending"]:
        result = {"done": True, "candidate": candidate, "resources": stage["resources"], "token": stage["token"]}
        if "overflow" in stage:
            result.update(overflow=stage["overflow"], removed=stage["removed"])
        return result
    return stage


def _create(fields, uid):
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    lines = [
        b"BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//SilentSuite//Calendar//EN\r\nBEGIN:VEVENT\r\n",
        f"UID:{uid}\r\nDTSTAMP:{stamp}\r\n".encode(),
    ]
    for name in ("DTSTART", "DTEND"):
        value = fields[name]
        header = name + (";VALUE=DATE:" if value["form"] == "date" else ":")
        lines.append(ical._fold(header, value["value"], b"\r\n"))
    for name in ("SUMMARY", "DESCRIPTION", "LOCATION"):
        if fields.get(name) is not None:
            value = fields[name].replace("\r\n", "\n").replace("\r", "\n")
            lines.append(ical._fold(name + ":", backslashEscape(value), b"\r\n"))
    return b"".join(lines) + b"END:VEVENT\r\nEND:VCALENDAR\r\n"


def _value(value):
    return ical.TemporalValue(**value) if isinstance(value, dict) else value


def _update(proposal, original):
    component = proposal["componentKey"]
    key = ical.ComponentKey(component["uid"], _value(component["recurrenceId"]))
    changes = tuple(
        ical.FieldChange(change["field"], _value(change["before"]), _value(change["after"]))
        for change in proposal["changes"]
    )
    try:
        return ical.apply_update(original, ical.EventUpdate(key, changes))
    except ical.CalendarEditError as error:
        raise ProviderError("conflict" if str(error) == "stale_field" else "unsupported") from None


def _writable(profile, action, base, guard):
    _require(action in ("create", "update", "delete"), "unsupported")
    _require(profile["consent"] == "write" and action in profile["candidate"]["rights"], "denied")
    client, candidate, _ = _bind(profile, guard)
    _require(action in candidate["rights"], "denied")
    if action == "create":
        _require(base is None, "unsupported")
    else:
        _require(base and action in base["rights"] and dav._strong(base["etag"]), "denied")
        current = _read(client, candidate, base["href"])
        _require(current and current["etag"] == base["etag"] and current["ics"] == base["ics"], "conflict")
        _require(action in current["rights"], "denied")
    return client, candidate


@_boundary
def prepare(profile, proposal, base=None, *, guard=lambda: None):
    action = proposal["action"]
    _, candidate = _writable(profile, action, base, guard)
    if action == "create":
        uid = str(uuid.uuid4())
        href = candidate["collection"] + uid + ".ics"
        body = _create(proposal["fields"], uid)
    else:
        href = base["href"]
        if action == "delete":
            _require(proposal["scope"] == "series", "unsupported")
            body = None
        else:
            body = _update(proposal, base["ics"].encode())
    _require(body is None or _ordinary(body), "unsupported")
    return {"action": action, "href": href, "etag": base["etag"] if base else None,
            "ics": body.decode() if body is not None else None, "base": base}


@_boundary
def dispatch(profile, intent, *, guard=lambda: None):
    """One already-recorded intent. Never retry even if the outcome is unknown."""
    action, base, href = intent["action"], intent["base"], intent["href"]
    client, candidate = _writable(profile, action, base, guard)
    if action == "create":
        _child(client, candidate["collection"], href)
        headers = {"If-None-Match": "*"}
    else:
        # _writable validated the exact member target during its fresh read.
        _require(href == base["href"], "uncertain")
        _require(intent["etag"] == base["etag"], "conflict")
        headers = {"If-Match": base["etag"]}
    method, body = "DELETE", None
    if action != "delete":
        method, body = "PUT", intent["ics"].encode()
        _require(_ordinary(body), "unsupported")
        headers["Content-Type"] = "text/calendar; charset=utf-8"
    status, _, _ = client.request(method, href, headers=headers, body=body)
    if status in (409, 412):
        raise ProviderError("conflict")
    if status == 403:
        raise ProviderError("denied")
    _require(status in (200, 201, 204), "unknown")


def _postcondition(expected, actual):
    if expected == actual:
        return True
    # derive_dav_update checks the complete set of (UID, RECURRENCE-ID)
    # keys. Check both ways because editors may omit opaque properties.
    before, after = expected.encode(), actual.encode()
    try:
        return (ical.derive_dav_update(before, after) is None
                and ical.derive_dav_update(after, before) is None)
    except ical.CalendarEditError:
        return False


@_boundary
def reconcile(profile, intent, *, guard=lambda: None, expired=False):
    client, candidate, _ = _bind(profile, guard)
    if intent["base"] is not None:
        _require(intent["href"] == intent["base"]["href"], "uncertain")
    item = _read(client, candidate, intent["href"])
    if item is None:
        _bind(profile, guard)
        _require(intent["action"] == "delete", "conflict" if expired else "unknown")
        return None
    if intent["action"] != "delete" and _postcondition(intent["ics"], item["ics"]):
        return item
    base = intent["base"]
    if base and item["ics"] == base["ics"]:
        _require(dav._strong(item["etag"]), "unknown")
        if item["etag"] == base["etag"] and not expired:
            raise ProviderError("unknown")
    raise ProviderError("conflict")
