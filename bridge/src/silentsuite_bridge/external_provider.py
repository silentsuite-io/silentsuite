"""Authenticated CalDAV for one explicitly selected HTTPS calendar collection."""

from __future__ import annotations

import base64
import http.client
import re
import socket
import time
import uuid
from collections.abc import Callable
from dataclasses import dataclass
from threading import Timer
from urllib.parse import urlsplit
from xml.etree import ElementTree as ET

from .external_dav_parse import (
    _C, _D, ProviderError, _calendar_envelope, _props, _retry_after, _rights,
    _status, _strong, _text, _token, _url, _xml, parse_collection_url,
)
from .external_ical import is_editable_resource
from .tls import https_context

_XML_BYTES = 4 << 20
_EVENT_BYTES = 1 << 20
_PAGE_ROWS = 8192
_MAX_PAGES = 32
_MAX_ROWS = 32768
_TIMEOUT = 20
_COLLECTION_PROPS = (
    _D + "resourcetype", _D + "current-user-principal", _D + "current-user-privilege-set",
    _D + "supported-report-set", _C + "supported-calendar-component-set",
)
_MEMBER_PROPS = (_D + "resourcetype", _D + "current-user-privilege-set", _D + "getetag")


class WriteNotAppliedError(ProviderError):
    """This invocation has direct evidence that the mutation could not have taken effect."""


@dataclass(frozen=True, repr=False)
class CalendarInfo:
    url: str
    principal: str
    capabilities: dict[str, bool]
    supports_sync: bool


@dataclass(frozen=True, repr=False)
class Resource:
    href: str
    body: bytes
    etag: str | None
    capabilities: dict[str, bool]


@dataclass(frozen=True, repr=False)
class Inventory:
    full: bool
    members: dict[str, str | None]
    deleted: frozenset[str]
    token: str | None
    # A full listing that is the whole source: every member it omits is gone.
    # A CalDAV view can shrink with permissions, so CalDAV listings are not.
    authoritative: bool = False


def _end_exchange(sock):
    # A socket timeout alone resets on each byte, including during header parsing.
    try:
        sock.shutdown(socket.SHUT_RDWR)
    except OSError:
        pass


class CalDAVProvider:
    def __init__(self, collection_url, username, password, *, expected_principal=None):
        self._origin, path = parse_collection_url(collection_url)
        if not username or ":" in username or not password:
            raise ProviderError("invalid")
        self._path = path.rstrip("/") + "/"
        self._principal = expected_principal
        self._auth = "Basic " + base64.b64encode(f"{username}:{password}".encode()).decode("ascii")

    def _path_for(self, href, *, principal=False):
        origin, path = _url(href)
        if origin is not None and origin != self._origin:
            raise ProviderError("invalid")
        if not path.startswith("/"):
            path = self._path + path
        if not principal and path.rstrip("/") != self._path.rstrip("/"):
            if not path.startswith(self._path) or "/" in path[len(self._path):]:
                raise ProviderError("invalid")
        return path

    def _member(self, href):
        path = self._path_for(href)
        if path.rstrip("/") == self._path.rstrip("/"):
            raise ProviderError("invalid")
        return path

    def new_href(self):
        return self._path + str(uuid.uuid4()) + ".ics"

    def _request(self, method, path, *, headers=None, body=None, authorize=None):
        # Paths are validated before credentials reach http.client. It has no
        # redirects, proxy discovery, authentication retries or cookie jar.
        if self._path_for(path) != path:
            raise ProviderError("invalid")
        host = urlsplit(self._origin)
        conn = http.client.HTTPSConnection(host.hostname, host.port, timeout=_TIMEOUT, context=https_context())
        conn.set_debuglevel(0)
        limit = _EVENT_BYTES if method == "GET" else _XML_BYTES
        write = method in ("PUT", "DELETE")
        trouble = "uncertain" if write else "unavailable"
        deadline = time.monotonic() + _TIMEOUT
        timer = None
        try:
            conn.connect()
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise ProviderError("unavailable")
            timer = Timer(remaining, _end_exchange, args=(conn.sock,))
            timer.daemon = True
            timer.start()
            if write and (not callable(authorize) or authorize() is not True):
                raise ProviderError("denied")
            if time.monotonic() >= deadline:
                if write:
                    # The callback may have journaled the request. No HTTP request has started.
                    raise WriteNotAppliedError("unavailable")
                raise ProviderError("unavailable")
            conn.request(method, path, body=body, headers={
                "Authorization": self._auth, "Accept-Encoding": "identity", **(headers or {}),
            })
            with conn.getresponse() as response:
                status = response.status
                if 300 <= status < 400:
                    raise ProviderError("invalid")
                if status in (401, 403) and not (method == "REPORT" and status == 403):
                    if write and status == 401:
                        raise WriteNotAppliedError("unauthorized")
                    raise ProviderError("unauthorized" if status == 401 else "denied")
                if status in (404, 410):
                    raise ProviderError("missing")
                if status in (409, 412, 423):
                    raise ProviderError("precondition")
                if status == 429 or (status == 503 and response.getheader("Retry-After")):
                    raise ProviderError("rate_limited", _retry_after(response.getheader("Retry-After")))
                expected = {"GET": (200,), "REPORT": (207, 403), "PROPFIND": (207,),
                            "PUT": (200, 201, 204), "DELETE": (200, 204)}
                if status not in expected[method]:
                    raise ProviderError(trouble)
                lengths = response.headers.get_all("Content-Length", [])
                transfer = response.getheader("Transfer-Encoding")
                if (response.getheader("Content-Encoding", "identity").lower() != "identity"
                        or response.getheader("Content-Range") is not None
                        or len(response.headers.get_all("Content-Type", [])) > 1
                        or (transfer and (transfer.lower() != "chunked" or lengths))
                        or (lengths and (len(lengths) != 1 or not re.fullmatch(r"[0-9]{1,10}", lengths[0])
                                        or int(lengths[0]) > limit))):
                    raise ProviderError("uncertain" if write else "incomplete")
                data = bytearray()
                while len(data) <= limit:
                    if time.monotonic() >= deadline:
                        raise ProviderError(trouble)
                    chunk = response.read1(min(65536, limit + 1 - len(data)))
                    if not chunk:
                        break
                    data.extend(chunk)
                if len(data) > limit or (lengths and len(data) != int(lengths[0])):
                    raise ProviderError("uncertain" if write else "incomplete")
                if time.monotonic() >= deadline:
                    raise ProviderError(trouble)
                if status == 403:
                    # An ordinary ACL refusal is never an invalid-token reset.
                    error = _xml(bytes(data)) if data else None
                    if (error is not None and error.tag == _D + "error"
                            and error.find(_D + "valid-sync-token") is not None):
                        raise ProviderError("invalid_token")
                    raise ProviderError("denied")
                return response.headers, bytes(data)
        except (http.client.HTTPException, OSError, UnicodeError, ValueError):
            raise ProviderError(trouble) from None
        finally:
            if timer is not None:
                timer.cancel()
            conn.close()

    def _multistatus(self, method, path, request, depth):
        headers, body = self._request(method, path, headers={"Depth": str(depth), "Content-Type": "application/xml"},
                                      body=ET.tostring(request, encoding="utf-8"))
        if headers.get_content_type() not in ("application/xml", "text/xml"):
            raise ProviderError("incomplete")
        root = _xml(body)
        allowed = {_D + "response", _D + "responsedescription"}
        if method == "REPORT":
            allowed.add(_D + "sync-token")
        if (root.tag != _D + "multistatus" or any(child.tag not in allowed for child in root)
                or headers.get("Link") is not None):
            raise ProviderError("incomplete")
        if len(root.findall(_D + "response")) > _PAGE_ROWS:
            raise ProviderError("incomplete")
        return root

    def _propfind(self, path, names, depth=0):
        request = ET.Element(_D + "propfind")
        prop = ET.SubElement(request, _D + "prop")
        for name in names:
            ET.SubElement(prop, name)
        return self._multistatus("PROPFIND", path, request, depth).findall(_D + "response")

    def _one(self, path, names):
        rows = self._propfind(path, names)
        if len(rows) != 1:
            raise ProviderError("incomplete")
        href = self._path_for(_text(rows[0], _D + "href"))
        if href != path and not (path == self._path and href.rstrip("/") == path.rstrip("/")):
            raise ProviderError("incomplete")
        if rows[0].find(_D + "status") is not None:
            status = _status(rows[0])
            raise ProviderError({403: "denied", 404: "missing", 410: "missing"}.get(status, "incomplete"))
        return _props(rows[0])

    def discover(self):
        props = self._one(self._path, _COLLECTION_PROPS)
        kind = props.get(_D + "resourcetype")
        components = props.get(_C + "supported-calendar-component-set")
        if (kind is None or kind.find(_C + "calendar") is None or kind.find(_D + "collection") is None
                or (components is not None and components.find(f"{_C}comp[@name='VEVENT']") is None)):
            raise ProviderError("unsupported")
        rights = _rights(props)
        owner = props.get(_D + "current-user-principal")
        if not rights["read"] or owner is None or len(owner) != 1:
            raise ProviderError("denied")
        principal = self._origin + self._path_for(_text(owner, _D + "href"), principal=True)
        if self._principal is not None and self._principal != principal:
            raise ProviderError("denied")
        self._principal = principal
        reports = props.get(_D + "supported-report-set")
        sync = reports is not None and reports.find(f"{_D}supported-report/{_D}report/{_D}sync-collection") is not None
        return CalendarInfo(self._origin + self._path, principal, rights, sync)

    def inventory(self, token: str | None = None) -> Inventory:
        if self.discover().supports_sync:
            try:
                return self._sync(token)
            except ProviderError as error:
                if error.code != "invalid_token" or token is None:
                    raise
            self.discover()
            return self._sync(None)
        rows = self._propfind(self._path, (_D + "resourcetype", _D + "getetag"), depth=1)
        members = {}
        seen_self = False
        for row in rows:
            path = self._path_for(_text(row, _D + "href"))
            props = _props(row)
            kind = props.get(_D + "resourcetype")
            if kind is None:
                raise ProviderError("incomplete")
            if path.rstrip("/") == self._path.rstrip("/"):
                if seen_self or kind.find(_C + "calendar") is None or kind.find(_D + "collection") is None:
                    raise ProviderError("incomplete")
                seen_self = True
                continue
            if len(kind) or path in members:
                raise ProviderError("incomplete")
            etag = props.get(_D + "getetag")
            members[path] = _strong(etag.text if etag is not None else None)
        if not seen_self:
            raise ProviderError("incomplete")
        return Inventory(True, members, frozenset(), None)

    def _sync(self, token):
        full = token is None
        members = {}
        deleted = set()
        visited = {token} if token is not None else set()
        for _ in range(_MAX_PAGES):
            request = ET.Element(_D + "sync-collection")
            ET.SubElement(request, _D + "sync-token").text = _token(token) if token is not None else None
            ET.SubElement(request, _D + "sync-level").text = "1"
            prop = ET.SubElement(request, _D + "prop")
            ET.SubElement(prop, _D + "getetag")
            root = self._multistatus("REPORT", self._path, request, 0)
            next_token = _token(_text(root, _D + "sync-token"))
            more = False
            seen = set()
            for row in root.findall(_D + "response"):
                path = self._path_for(_text(row, _D + "href"))
                if path in seen:
                    raise ProviderError("incomplete")
                seen.add(path)
                if path.rstrip("/") == self._path.rstrip("/"):
                    if (more or _status(row) != 507
                            or row.find(f"{_D}error/{_D}number-of-matches-within-limits") is None):
                        raise ProviderError("incomplete")
                    more = True
                elif row.find(_D + "status") is not None:
                    if row.find(_D + "propstat") is not None or _status(row) != 404:
                        raise ProviderError("incomplete")
                    members.pop(path, None)
                    deleted.add(path)
                else:
                    etag = _props(row).get(_D + "getetag")
                    members[path] = _strong(etag.text if etag is not None else None)
                    deleted.discard(path)
            if len(members) + len(deleted) > _MAX_ROWS:
                raise ProviderError("incomplete")
            if next_token in visited and (next_token != token or seen):
                raise ProviderError("incomplete")
            if not more:
                return Inventory(full, members, frozenset(deleted), next_token)
            visited.add(next_token)
            token = next_token
        raise ProviderError("incomplete")

    def read(self, href) -> Resource:
        path = self._member(href)
        collection = self.discover()
        props = self._one(path, _MEMBER_PROPS)
        kind = props.get(_D + "resourcetype")
        if kind is None or len(kind):
            raise ProviderError("unsupported")
        rights = _rights(props)
        if not rights["read"]:
            raise ProviderError("denied")
        headers, body = self._request("GET", path, headers={"Accept": "text/calendar"})
        if headers.get_content_type() != "text/calendar":
            raise ProviderError("unsupported")
        try:
            _calendar_envelope(body)
        except (UnicodeError, ValueError):
            raise ProviderError("unsupported") from None
        etag = _strong(headers.get("ETag")) if len(headers.get_all("ETag", [])) == 1 else None
        property_etag = props.get(_D + "getetag")
        acl_etag = _strong(property_etag.text if property_etag is not None else None)
        if acl_etag and etag and acl_etag != etag:
            raise ProviderError("precondition")
        editable = bool(acl_etag and etag) and rights["update"] and is_editable_resource(body)
        caps = dict(collection.capabilities)
        caps["update"] &= editable
        caps["delete"] &= editable
        return Resource(path, body, etag, caps)

    def confirm_absent(self, href) -> bool:
        path = self._member(href)
        if path in self.inventory().members:
            return False
        try:
            self._request("GET", path, headers={"Accept": "text/calendar"})
        except ProviderError as error:
            if error.code != "missing":
                raise
            self.discover()
            return True
        return False

    def create(self, href, body: bytes, *, authorize: Callable[[], bool]):
        path = self._member(href)
        self._check_proposal(body)
        if not self.discover().capabilities["create"]:
            raise ProviderError("denied")
        self._mutate("PUT", path, {"If-None-Match": "*"}, body, authorize)

    def update(self, href, body: bytes, etag: str, *, authorize: Callable[[], bool]):
        self._check_proposal(body)
        current = self._writable(href, etag, "update")
        self._mutate("PUT", current.href, {"If-Match": etag}, body, authorize)

    def delete(self, href, etag: str, *, authorize: Callable[[], bool]):
        current = self._writable(href, etag, "delete")
        self._mutate("DELETE", current.href, {"If-Match": etag}, None, authorize)

    @staticmethod
    def _check_proposal(body):
        if not isinstance(body, bytes) or len(body) > _EVENT_BYTES or not is_editable_resource(body):
            raise ProviderError("unsupported")

    def _writable(self, href, etag, action):
        if not _strong(etag):
            raise ProviderError("precondition")
        current = self.read(href)
        if current.etag != etag:
            raise ProviderError("precondition")
        if not current.capabilities[action]:
            raise ProviderError("denied")
        return current

    def _mutate(self, method, path, headers, body, authorize):
        if body is not None:
            headers["Content-Type"] = "text/calendar; charset=utf-8"
        self._request(method, path, headers=headers, body=body, authorize=authorize)
