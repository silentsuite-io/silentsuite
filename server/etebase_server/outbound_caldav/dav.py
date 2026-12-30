"""Private, grant-scoped DAV transport for published collections."""

import asyncio
import base64
import binascii
import hashlib
import re
import time
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from functools import cached_property
from threading import Lock
from unicodedata import normalize
from urllib.parse import urlsplit
from uuid import UUID
from xml.etree import ElementTree as ET

from django.conf import settings
from fastapi import APIRouter, HTTPException, Request
from starlette.concurrency import run_in_threadpool
from starlette.requests import ClientDisconnect
from starlette.responses import Response

from etebase_server.fastapi.exceptions import HttpError
from etebase_server.fastapi.request_limits import bounded_request, json_invalid_length, json_too_large

from . import config, dav_store, dav_v2_store, rate_limit
from .dav_ical import UnsupportedTimeFilter, expand_booking, ical_utc, matches_time, overlaps
from .dav_store import AccessUnavailable
from .dav_xml import (
    ADDRESS_REPORTS,
    ICAL,
    MAX_XML_BYTES,
    REPORTS,
    A,
    C,
    D,
    DavError,
    Properties,
    Report,
    error_response,
    missing_response,
    multistatus,
    parse_report,
    property_value,
    propfind_properties,
    resource_response,
)
from .kinds import VCARD_VERSIONS, ResourceKind, collection_name, resource_kind

router = APIRouter()
BASE = "/outbound-caldav/"
WELL_KNOWN = "/.well-known/caldav"
WELL_KNOWN_CARD = "/.well-known/carddav"
DAV_HEADERS = {"Cache-Control": "private, no-store", "Vary": "Authorization", "DAV": "1, calendar-access"}
CHALLENGE = {"WWW-Authenticate": 'Basic realm="SilentSuite CalDAV"'}
RETRY = {"Retry-After": "5"}
DISCOVERY_METHODS = ("OPTIONS", "PROPFIND")
COLLECTION_METHODS = (*DISCOVERY_METHODS, "REPORT")
OBJECT_METHODS = (*COLLECTION_METHODS, "GET", "HEAD")
WRITE_METHODS = ("PUT", "DELETE")
ROUTED_METHODS = [
    *OBJECT_METHODS, *WRITE_METHODS, "POST", "PATCH", "PROPPATCH", "MKCOL", "MKCALENDAR",
    "MOVE", "COPY", "ACL", "LOCK", "UNLOCK", "TRACE",
]
DISPLAY = {"busy": "Busy", "bookings": "Bookings"}
WAIT_SECONDS = 10
POLL_SECONDS = 0.2
BODY_TIMEOUT_SECONDS = 5


class WriteSlots:
    """Bound waiting requests per process, leaving room for other owners and shares."""

    def __init__(self):
        self.lock = Lock()
        self.active = []

    def acquire(self, owner, grant):
        with self.lock:
            if (len(self.active) >= 8 or self.active.count((owner, grant)) >= 2
                    or sum(key == owner for key, _ in self.active) >= 3):
                return False
            self.active.append((owner, grant))
            return True

    def release(self, owner, grant):
        with self.lock:
            self.active.remove((owner, grant))


WAITERS = WriteSlots()

_ETAG = re.compile(r'"([!#-~]+)"')
_BASIC_PART = re.compile(r"[!-~]{1,128}")
_ASCII_CASEMAP = str.maketrans("ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz")
FIRST_UTC = datetime(1, 1, 1, tzinfo=UTC)
LAST_UTC = datetime(9999, 12, 31, 23, 59, 59, tzinfo=UTC)


@dataclass(frozen=True)
class Resource:
    href: str
    ics: str
    etag: str
    interval: tuple[datetime, datetime] | None = None
    native_source: bool = False
    representation: ResourceKind = resource_kind("events")
    uid: str = ""

    @cached_property
    def served_ics(self) -> str:
        return self.representation.served(self.ics) if self.native_source else self.ics


@dataclass(frozen=True)
class Scope:
    grant_id: str | UUID
    snapshot: dict
    base: str = BASE

    @property
    def store(self):
        return dav_store if self.base == BASE else dav_v2_store

    @property
    def principal(self):
        return f"{self.base}principals/{self.grant_id}/"

    def home(self, name):
        return f"{self.base}{name}/{self.grant_id}/"

    @cached_property
    def collections(self):
        if self.snapshot["mode"] == "scheduler":
            events = resource_kind("events")
            if self.read_only:
                return {"busy": (0, events)}
            return {"busy": (0, events), "bookings": (0, events)}
        kinds = self.snapshot.get("kinds", ["events"])
        return {
            collection_name(kind, index, len(kinds)): (index, resource_kind(kind))
            for index, kind in enumerate(kinds)
        }

    @property
    def homes(self):
        return tuple(dict.fromkeys(representation.home for _, representation in self.collections.values()))

    @property
    def read_only(self):
        return self.snapshot.get("accessLevel") == "read_only"

    def collection_target(self, name):
        _, representation = self.collections[name]
        return Target(
            self.home(representation.home) + name + "/", "collection",
            collection=name, representation=representation, writable=not self.read_only and name != "busy",
        )


@dataclass(frozen=True)
class Target:
    href: str
    kind: str
    collection: str | None = None
    name: str | None = None
    representation: ResourceKind | None = None
    writable: bool = False
    home: str | None = None

    @property
    def is_object(self):
        return self.name is not None

    @property
    def methods(self):
        methods = COLLECTION_METHODS if self.reports else DISCOVERY_METHODS
        if self.is_object:
            return (*methods, "GET", "HEAD", *WRITE_METHODS) if self.writable else (*methods, "GET", "HEAD")
        return methods

    @property
    def reports(self):
        if self.representation and self.representation.component:
            return REPORTS
        if self.representation and self.representation.name == "contacts":
            return ADDRESS_REPORTS
        return ()


def _header(request: Request, name: str) -> str | None:
    values = request.headers.getlist(name)
    if len(values) > 1:
        raise DavError(400)
    return values[0] if values else None


def _basic_auth(request: Request) -> tuple[str, str] | None:
    values = request.headers.getlist("authorization")
    if len(values) != 1 or len(values[0]) > 400:
        return None
    scheme, _, encoded = values[0].partition(" ")
    if scheme.lower() != "basic":
        return None
    try:
        credentials = base64.b64decode(encoded, validate=True).decode("ascii")
    except (ValueError, binascii.Error):
        return None
    username, _, password = credentials.partition(":")
    if _BASIC_PART.fullmatch(username) and _BASIC_PART.fullmatch(password):
        return username, password
    return None


def _target(scope: Scope, path: str) -> Target:
    if path == scope.base:
        return Target(path, "base")
    if path == scope.principal:
        return Target(path, "principal")
    for home in scope.homes:
        if path == scope.home(home):
            return Target(path, "home", home=home)
    for collection in scope.collections:
        target = scope.collection_target(collection)
        if path == target.href:
            return target
        if path.startswith(target.href):
            name = path[len(target.href):]
            if target.representation.valid_name(name):
                return _object_target(target, name)
    raise DavError(404)


async def _body(request: Request, limit: int) -> bytes:
    try:
        bounded = bounded_request(request, limit, json_too_large, json_invalid_length)
        async with asyncio.timeout(BODY_TIMEOUT_SECONDS):
            return await bounded.body()
    except HTTPException as error:
        raise DavError(error.status_code) from None
    except TimeoutError:
        raise DavError(408) from None
    except ClientDisconnect:
        raise DavError(400) from None


def _etag(value: str) -> str:
    return f'"{value}"'


def _write_conditions(request: Request) -> tuple[str | None, str | None]:
    if _header(request, "if") is not None:
        raise DavError(412)
    raw_match = _header(request, "if-match")
    raw_none = _header(request, "if-none-match")
    match = _ETAG.fullmatch(raw_match.strip()) if raw_match is not None and len(raw_match) <= 256 else None
    if raw_match is not None and match is None:
        raise DavError(412)
    if raw_none is not None and raw_none.strip() != "*":
        raise DavError(412)
    if raw_match is not None and raw_none is not None:
        raise DavError(412)
    return match[1] if match else None, "*" if raw_none is not None else None


def _http_write_result(result: dict) -> Response:
    status = result["status"]
    if status in (201, 204):
        headers = {"ETag": _etag(result["etag"])} if result.get("etag") else {}
        return Response(status_code=status, headers=headers)
    if status in (400, 403, 404, 405, 409, 412, 413, 415, 422, 428, 507):
        return Response(status_code=status)
    return Response(status_code=503, headers=RETRY)


async def _write(request: Request, scope: Scope, target: Target) -> Response:
    if not target.writable:
        raise DavError(403, D + "need-privileges")
    if target.collection == "bookings" and target.name.lower().startswith("busy-"):
        raise DavError(403, C + "valid-calendar-object-resource")
    if_match, if_none = _write_conditions(request)
    uid = None
    content = None
    if request.method == "PUT":
        representation = target.representation
        supported, valid_data, valid_object = {
            "contacts": (A + "supported-address-data", A + "valid-address-data", A + "valid-address-data"),
            "notes": (None, None, None),
        }.get(representation.name, (C + "supported-calendar-data", C + "valid-calendar-data", C + "valid-calendar-object-resource"))
        media_type = _header(request, "content-type")
        media_type = media_type.split(";", 1)[0].strip().lower() if media_type else None
        allowed_types = {
            "contacts": ("text/vcard", "text/x-vcard"),
            "notes": ("text/markdown", "text/plain", "application/octet-stream", None),
        }.get(representation.name, (representation.media_type,))
        if media_type not in allowed_types:
            raise DavError(415, supported)
        try:
            content = (await _body(request, representation.max_bytes)).decode("utf-8")
        except UnicodeError:
            raise DavError(403, valid_data) from None
        uid = await run_in_threadpool(representation.uid, target.name, content, booking=target.collection == "bookings")
        if not uid:
            raise DavError(403, valid_object)
    owner = scope.snapshot.get("ownerId", scope.grant_id)
    if not WAITERS.acquire(owner, scope.grant_id):
        return Response(status_code=503, headers=RETRY)
    try:
        wall_deadline = datetime.now(UTC) + timedelta(seconds=WAIT_SECONDS)
        deadline = time.monotonic() + WAIT_SECONDS
        result = await run_in_threadpool(
            scope.store.stage,
            scope.grant_id,
            target.collection,
            target.name,
            request.method,
            uid,
            content,
            if_match,
            if_none,
            deadline=wall_deadline,
        )
        if result["status"] != 102:
            return _http_write_result(result)
        intent_id = result["intentId"]
        while (remaining := deadline - time.monotonic()) > 0:
            await asyncio.sleep(min(POLL_SECONDS, remaining))
            if time.monotonic() >= deadline:
                break
            result = await run_in_threadpool(scope.store.result, scope.grant_id, intent_id)
            if result["status"] != 102:
                return _http_write_result(result)
        # Reconcile with the durable receipt even if the request's local clock ran out.
        result = await run_in_threadpool(scope.store.result, scope.grant_id, intent_id, expire=True)
        return _http_write_result(result)
    finally:
        WAITERS.release(owner, scope.grant_id)


def _busy_resource(identifier: str, first: datetime, last: datetime) -> Resource:
    uid = f"busy-{identifier}"
    ics = "\r\n".join((
        "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//SilentSuite//Busy//EN",
        "BEGIN:VEVENT", f"UID:{uid}", "DTSTAMP:20000101T000000Z",
        f"DTSTART:{ical_utc(first)}", f"DTEND:{ical_utc(last)}", "SUMMARY:Busy",
        "END:VEVENT", "END:VCALENDAR", "",
    ))
    return Resource(f"{uid}.ics", ics, hashlib.sha256(ics.encode("ascii")).hexdigest(), (first, last))


def _busy_state(snapshot: dict) -> tuple[list[Resource], bool]:
    fallback = snapshot["fallbackId"]
    if snapshot["fresh"]:
        coverage_start = datetime.fromisoformat(snapshot["coverageStart"])
        coverage_end = datetime.fromisoformat(snapshot["coverageEnd"])
        resources = [
            _busy_resource(row["id"], datetime.fromisoformat(row["start"]), datetime.fromisoformat(row["end"]))
            for row in snapshot["busy"]
        ]
        if FIRST_UTC < coverage_start:
            resources.append(_busy_resource(f"{fallback}-before", FIRST_UTC, coverage_start))
        if coverage_end < LAST_UTC:
            resources.append(_busy_resource(f"{fallback}-after", coverage_end, LAST_UTC))
        return resources, True
    return [_busy_resource(fallback, FIRST_UTC, LAST_UTC)], False


def _members(scope: Scope, target: Target) -> tuple[dict[str, Resource], bool]:
    if target.collection == "busy":
        rows, fresh = _busy_state(scope.snapshot)
        return {row.href: row for row in rows}, fresh
    index = scope.collections[target.collection][0]
    groups = scope.snapshot.get("resourcesBySource")
    rows = scope.snapshot["resources"] if groups is None else groups.get(index, ())
    return {
        row["href"]: Resource(
            row["href"], row["ics"], row["etag"], native_source=scope.snapshot["mode"] == "full",
            representation=target.representation, uid=row["uid"],
        )
        for row in rows
    }, True


def _element_with_href(tag: str, href: str) -> ET.Element:
    element = ET.Element(tag)
    ET.SubElement(element, D + "href").text = href
    return element


def _properties(
    scope: Scope, target: Target, body: Resource | None = None, *, data_tag: str | None = None
):
    representation = target.representation
    resource_type = ET.Element(D + "resourcetype")
    if not target.is_object:
        ET.SubElement(resource_type, D + "collection")
    if target.kind == "principal":
        ET.SubElement(resource_type, D + "principal")
    if target.kind == "collection":
        if representation.component:
            ET.SubElement(resource_type, C + "calendar")
        elif representation.name == "contacts":
            ET.SubElement(resource_type, A + "addressbook")
    privileges = ET.Element(D + "current-user-privilege-set")
    names = [D + "read"]
    if target.kind == "collection" and target.writable:
        names.extend((D + "bind", D + "unbind"))
    if target.kind in ("collection", "resource") and target.writable:
        # Clients such as DAVx5 treat a collection without write-content as read-only.
        names.append(D + "write-content")
    for name in names:
        ET.SubElement(ET.SubElement(privileges, D + "privilege"), name)
    color = None
    display = DISPLAY.get(target.collection, representation.display_name if representation else "SilentSuite CalDAV")
    if target.kind == "collection" and scope.snapshot["mode"] == "full" and representation.name == "events":
        index, _ = scope.collections[target.collection]
        calendar_names = scope.snapshot.get("calendarNames")
        if isinstance(calendar_names, list) and len(calendar_names) == len(scope.collections):
            display = calendar_names[index] or display
        colors = scope.snapshot.get("calendarColors")
        if isinstance(colors, list) and len(colors) == len(scope.collections):
            color = colors[index]
    values = {
        D + "resourcetype": resource_type,
        D + "current-user-principal": _element_with_href(D + "current-user-principal", scope.principal),
        D + "owner": _element_with_href(D + "owner", scope.principal),
        D + "current-user-privilege-set": privileges,
        D + "displayname": property_value(D + "displayname", display),
    }
    if isinstance(color, str) and re.fullmatch(r"#[0-9A-Fa-f]{6}", color):
        values[ICAL + "calendar-color"] = property_value(ICAL + "calendar-color", color.upper() + "FF")
    if target.kind == "principal":
        values[D + "principal-URL"] = _element_with_href(D + "principal-URL", scope.principal)
        for home, tag in (("calendars", C + "calendar-home-set"), ("addressbooks", A + "addressbook-home-set")):
            if home in scope.homes:
                values[tag] = _element_with_href(tag, scope.home(home))
    if target.reports:
        report_set = ET.Element(D + "supported-report-set")
        for name in target.reports:
            supported = ET.SubElement(report_set, D + "supported-report")
            ET.SubElement(ET.SubElement(supported, D + "report"), name)
        values[report_set.tag] = report_set
    if target.kind == "collection" and representation.component:
        components = ET.Element(C + "supported-calendar-component-set")
        ET.SubElement(components, C + "comp", {"name": representation.component})
        values[components.tag] = components
        data = ET.Element(C + "supported-calendar-data")
        ET.SubElement(data, C + "calendar-data", {"content-type": "text/calendar", "version": "2.0"})
        values[data.tag] = data
    elif target.kind == "collection" and representation.name == "contacts":
        data = ET.Element(A + "supported-address-data")
        for version in VCARD_VERSIONS:
            ET.SubElement(data, A + "address-data-type", {"content-type": "text/vcard", "version": version})
        values[data.tag] = data
    if body is not None:
        values[D + "getetag"] = property_value(D + "getetag", _etag(body.etag))
        values[D + "getcontenttype"] = property_value(D + "getcontenttype", representation.media_type + "; charset=utf-8")
        values[D + "getcontentlength"] = property_value(D + "getcontentlength", str(len(body.served_ics.encode("utf-8"))))
        if data_tag is not None:
            values[data_tag] = property_value(data_tag, body.served_ics)
    return values


def _object_target(target: Target, name: str) -> Target:
    return Target(target.href + name, "resource", target.collection, name, target.representation, target.writable)


def _row(scope: Scope, target: Target, props: Properties, resource: Resource | None = None, *, report=False):
    data_tag = None
    if report and props.names is not None:
        tag = C + "calendar-data" if target.representation.component else A + "address-data"
        if tag in props.names:
            # Cards are served as saved, whatever version was asked for. Leaving out a card
            # saved in the other version makes clients such as DAVx5 skip the contact.
            data_tag = tag
    return resource_response(target.href, props, _properties(scope, target, resource, data_tag=data_tag))


def _propfind(
    scope: Scope, target: Target, members: dict[str, Resource], depth: str, properties: Properties
) -> Response:
    body = members.get(target.name)
    if target.is_object and body is None:
        raise DavError(404)

    def rows():
        yield _row(scope, target, properties, body)
        if depth == "1":
            if target.kind == "base" and "notes" in scope.homes:
                yield _row(scope, Target(scope.home("notes"), "home", home="notes"), properties)
            elif target.kind == "home":
                for name, (_, representation) in scope.collections.items():
                    if representation.home == target.home:
                        yield _row(scope, scope.collection_target(name), properties)
            elif target.kind == "collection":
                for resource in members.values():
                    yield _row(scope, _object_target(target, resource.href), properties, resource)

    return multistatus(rows())


def _canonical_href(value: str, base=BASE) -> str:
    if not value.isascii() or any(ch.isspace() for ch in value) or any(ch in value for ch in "%?#\\"):
        raise DavError(400)
    try:
        parts = urlsplit(value)
        if parts.scheme or parts.netloc:
            origin = urlsplit(settings.ETEBASE_OUTBOUND_CALDAV_ORIGIN)
            if parts.scheme != "https" or parts.netloc.lower() != origin.netloc.lower():
                raise DavError(400)
        path = parts.path
        if not path.startswith(base) or not re.fullmatch(r"/[A-Za-z0-9/._~-]+", path):
            raise DavError(400)
        if any(segment in ("", ".", "..") for segment in path[1:].split("/")):
            raise DavError(400)
        return path
    except ValueError:
        raise DavError(400) from None


def _expanded_resource(resource: Resource, target: Target, snapshot: dict, props: Properties) -> Resource:
    if props.expand is None:
        return resource
    if target.collection == "busy" and overlaps(*resource.interval, *props.expand):
        return resource
    if target.collection == "bookings":
        ics = expand_booking(resource.ics, snapshot["zone"])
        if ics is not None and matches_time(ics, snapshot["zone"], *props.expand, [1]):
            return Resource(resource.href, ics, resource.etag)
    raise DavError(403, C + "supported-calendar-data")


def _multiget_rows(scope: Scope, target: Target, report: Report, members: dict[str, Resource], fresh: bool):
    paths = dict.fromkeys(_canonical_href(href, scope.base) for href in report.hrefs)
    if target.is_object and list(paths) != [target.href]:
        raise DavError(400)
    if target.collection == "busy" and not fresh:
        # A query may have observed a fresh generation before this multiget.
        # Avoid a successful empty read that would imply its interval is free.
        prefix = target.href if not target.is_object else target.href.rsplit("/", 1)[0] + "/"
        fallback = next(iter(members))
        if any(path.startswith(prefix) and path.removeprefix(prefix) != fallback for path in paths):
            raise DavError(503)
    for path in paths:
        if target.is_object:
            resource = members.get(target.name)
            object_target = target
        else:
            name = path.removeprefix(target.href)
            resource = (
                members.get(name)
                if path.startswith(target.href) and target.representation.valid_name(name)
                else None
            )
            object_target = _object_target(target, name)
        if resource is None:
            yield missing_response(path)
        else:
            resource = _expanded_resource(resource, target, scope.snapshot, report.properties)
            yield _row(scope, object_target, report.properties, resource, report=True)


def _matches(resource: Resource, scope: Scope, start, end, budget) -> bool:
    if start is None and end is None:
        return True
    if resource.interval is not None:
        return overlaps(*resource.interval, start, end)
    try:
        return matches_time(
            resource.ics, scope.snapshot["zone"], start, end, budget, native_source=resource.native_source
        )
    except UnsupportedTimeFilter:
        raise DavError(403, C + "supported-filter") from None


def _query_rows(scope: Scope, target: Target, report: Report, members: dict[str, Resource], depth: str):
    budget = [10_000]
    if target.is_object:
        resource = members.get(target.name)
        if resource is None:
            raise DavError(404)
        resources = (resource,)
    else:
        resources = members.values() if depth == "1" else ()
    for resource in resources:
        if report.address_uid:
            wanted, collation = report.address_uid
            if collation == "i;unicode-casemap":
                matches = normalize("NFKD", resource.uid.upper()) == normalize("NFKD", wanted.upper())
            elif collation == "i;ascii-casemap":
                matches = resource.uid.translate(_ASCII_CASEMAP) == wanted.translate(_ASCII_CASEMAP)
            else:
                matches = resource.uid == wanted
            if not matches:
                continue
        if not _matches(resource, scope, *report.time_range, budget):
            continue
        object_target = target if target.is_object else _object_target(target, resource.href)
        resource = _expanded_resource(resource, target, scope.snapshot, report.properties)
        yield _row(scope, object_target, report.properties, resource, report=True)


def _report(
    scope: Scope, target: Target, members: dict[str, Resource], fresh: bool, depth: str, report: Report
) -> Response:
    if report.kind not in target.reports:
        raise DavError(403, D + "supported-report")
    if target.representation.component:
        if report.component and report.component != target.representation.component:
            raise DavError(403, C + "supported-filter")
        if target.representation.component == "VTODO" and (
            report.properties.expand or report.time_range != (None, None)
        ):
            raise DavError(403, C + "supported-filter")
    if report.kind in (REPORTS[1], ADDRESS_REPORTS[1]):
        return multistatus(_multiget_rows(scope, target, report, members, fresh))
    return multistatus(_query_rows(scope, target, report, members, depth))


def _read_object(request: Request, resource: Resource) -> Response:
    etag = _etag(resource.etag)
    headers = {"ETag": etag}
    match = _header(request, "if-match")
    if match is not None and not (match.strip() == "*" or any(token.strip() == etag for token in match.split(","))):
        return Response(status_code=412)
    none_match = _header(request, "if-none-match")
    if none_match and (
        none_match.strip() == "*" or any(token.strip().removeprefix("W/") == etag for token in none_match.split(","))
    ):
        return Response(status_code=304, headers=headers)
    data = resource.served_ics.encode("utf-8")
    headers["Content-Length"] = str(len(data))
    headers["X-Content-Type-Options"] = "nosniff"
    return Response(data if request.method == "GET" else b"", headers=headers, media_type=resource.representation.media_type)


async def _limit(grant_id):
    admitted = await rate_limit.take(grant_id)
    if admitted is None:
        raise DavError(503)
    if not admitted:
        return Response(status_code=429, headers={"Retry-After": "1"})
    return None


async def _authenticate(request, store):
    credentials = _basic_auth(request)
    if not credentials:
        return None, None
    try:
        grant_id = await run_in_threadpool(store.authenticate, *credentials)
    except AccessUnavailable as error:
        # Charge verified credentials even when their hosted lease has lapsed.
        if limited := await _limit(error.grant_id):
            return None, limited
        raise
    if grant_id is not None:
        return grant_id, await _limit(grant_id)
    return None, None


async def _dispatch(request: Request) -> Response:
    path = request.scope["path"]
    raw_path = request.scope.get("raw_path")
    if request.url.scheme != "https":
        raise DavError(404)
    if request.scope["query_string"] or (raw_path is not None and raw_path != path.encode("utf-8")):
        raise DavError(404)
    if path in (WELL_KNOWN, WELL_KNOWN_CARD):
        if request.method in ("GET", "HEAD", "OPTIONS", "PROPFIND"):
            # Some clients probe the well-known URL even with an explicit DAV
            # address. Only a verified calendar credential may select v2 here.
            destination = BASE
            if path == WELL_KNOWN and config.v2_enabled():
                verified, limited = await _authenticate(request, dav_v2_store)
                if limited:
                    return limited
                if verified:
                    destination = config.DAV_V2_BASE
            return Response(status_code=307, headers={"Location": destination})
        return Response(status_code=405, headers={"Allow": "GET, HEAD, OPTIONS, PROPFIND"})

    v2 = path.startswith(config.DAV_V2_BASE) or path == config.DAV_V2_BASE.rstrip("/")
    if v2 and not config.v2_enabled():
        raise DavError(404)
    base = config.DAV_V2_BASE if v2 else BASE
    store = dav_v2_store if v2 else dav_store
    grant_id, limited = await _authenticate(request, store)
    if limited:
        return limited
    if grant_id is None:
        challenge = {"WWW-Authenticate": 'Basic realm="SilentSuite CalDAV v2"'} if v2 else CHALLENGE
        return Response(status_code=401, headers=challenge)
    # Finish any client-controlled body read before checking freshness and
    # taking a copy. A slow XML upload must not extend an old read decision.
    method = request.method
    properties = None
    report = None
    xml_error = None
    depth = "0"
    if method in ("PROPFIND", "REPORT"):
        try:
            depth = _header(request, "depth") or ("0" if method == "REPORT" else "infinity")
            if depth not in ("0", "1"):
                raise DavError(403, D + "propfind-finite-depth")
            body = await _body(request, MAX_XML_BYTES)
            if method == "PROPFIND":
                properties = await run_in_threadpool(propfind_properties, body)
            else:
                report = await run_in_threadpool(parse_report, body)
        except DavError as error:
            xml_error = error
    snapshot = await run_in_threadpool(store.snapshot, grant_id)
    if snapshot is None:
        raise DavError(404)
    scope = Scope(grant_id, snapshot, base)
    if scope.read_only and method in (*WRITE_METHODS, "MKCOL") and (
        path in (base, base.rstrip("/"), scope.principal)
        or any(path.startswith(scope.home(home)) for home in scope.homes)
    ):
        raise DavError(403, D + "need-privileges")
    target = _target(scope, base if path == base.rstrip("/") else path)
    homes = (target.representation.home,) if target.representation else (target.home,) if target.home else scope.homes
    features = ["1"]
    if "calendars" in homes:
        features.append("calendar-access")
    if "addressbooks" in homes:
        features.append("addressbook")
    request.state.outbound_dav_features = ", ".join(features)
    if target.representation and target.representation.name in ("notes", "contacts") and method not in target.methods:
        return Response(status_code=405, headers={"Allow": ", ".join(target.methods)})
    stale_full = target.collection and snapshot["mode"] == "full" and not snapshot["fresh"]
    if method in WRITE_METHODS and target.is_object:
        try:
            return await _write(request, scope, target)
        except DavError:
            if not stale_full:
                raise
            return Response(status_code=503, headers=RETRY)
    if stale_full or (v2 and target.collection == "bookings" and not snapshot["fresh"]):
        return Response(status_code=503, headers=RETRY)
    if method not in target.methods:
        return Response(status_code=405, headers={"Allow": ", ".join(target.methods)})
    if xml_error is not None:
        raise xml_error
    members, fresh = _members(scope, target) if target.collection else ({}, True)
    if method == "OPTIONS":
        if target.is_object and target.name not in members:
            raise DavError(404)
        return Response(status_code=200, headers={"Allow": ", ".join(target.methods)})
    if properties is not None:
        return await run_in_threadpool(_propfind, scope, target, members, depth, properties)
    if report is not None:
        return await run_in_threadpool(_report, scope, target, members, fresh, depth, report)
    resource = members.get(target.name)
    if resource is None:
        raise DavError(404)
    return _read_object(request, resource)


@router.api_route(WELL_KNOWN, methods=ROUTED_METHODS, include_in_schema=False)
@router.api_route(WELL_KNOWN_CARD, methods=ROUTED_METHODS, include_in_schema=False)
@router.api_route(config.DAV_V2_BASE.rstrip("/"), methods=ROUTED_METHODS, include_in_schema=False)
@router.api_route(config.DAV_V2_BASE + "{path_info:path}", methods=ROUTED_METHODS, include_in_schema=False)
@router.api_route(BASE.rstrip("/"), methods=ROUTED_METHODS, include_in_schema=False)
@router.api_route(BASE + "{path_info:path}", methods=ROUTED_METHODS, include_in_schema=False)
async def dav(request: Request) -> Response:
    try:
        response = await _dispatch(request)
    except HttpError:
        response = error_response(DavError(503))
    except DavError as error:
        response = error_response(error)
    except AccessUnavailable:
        response = Response(status_code=503, headers={"Retry-After": "60"})
    except dav_v2_store.Unavailable:
        response = Response(status_code=503)
    for header, value in DAV_HEADERS.items():
        response.headers[header] = value
    if request.scope["path"] == WELL_KNOWN_CARD:
        response.headers["DAV"] = "1, addressbook"
    elif hasattr(request.state, "outbound_dav_features"):
        response.headers["DAV"] = request.state.outbound_dav_features
    if response.status_code == 503 and "Retry-After" not in response.headers:
        response.headers.update(RETRY)
    if request.method == "HEAD":
        response.body = b""
    return response
