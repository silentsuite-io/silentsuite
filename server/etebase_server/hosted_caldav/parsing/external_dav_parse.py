"""Pure DAV URL, XML and calendar framing checks shared with the hosted server."""

import re
import time
from email.utils import parsedate_to_datetime
from io import BytesIO
from urllib.parse import quote, unquote_to_bytes, urlsplit
from xml.etree import ElementTree as ET

from defusedxml import ElementTree as SafeXML
from defusedxml.common import DefusedXmlException

_D = "{DAV:}"
_C = "{urn:ietf:params:xml:ns:caldav}"
_STATUS = re.compile(r"HTTP/1\.[01] ([1-5][0-9]{2})(?: [^\r\n]*)?", re.ASCII)
_ETAG = re.compile(r'"[!#-~]*"', re.ASCII)
_AUTHORITY = re.compile(r"(?:[a-zA-Z0-9._-]+|\[[0-9a-fA-F:.]+\])(?::[0-9]+)?")
_MAX_DEPTH = 8
_MARKER = re.compile(r"(BEGIN|END):([A-Z0-9-]+)", re.IGNORECASE | re.ASCII)


class ProviderError(Exception):
    """Fixed diagnostic only. Never include a URL, response text, or token."""

    def __init__(self, code: str, retry_after: int | None = None):
        super().__init__(code)
        self.code = code
        self.retry_after = retry_after


def _url(value):
    if (not isinstance(value, str) or not value or len(value) > 4096 or not value.isascii()
            or re.search(r"[\x00-\x20\x7f\\?#]", value) or value.startswith("//")):
        raise ProviderError("invalid")
    try:
        parts = urlsplit(value)
        host = parts.hostname
        port = parts.port
    except ValueError:
        raise ProviderError("invalid") from None
    if parts.scheme or parts.netloc:
        if parts.scheme != "https" or not host or not _AUTHORITY.fullmatch(parts.netloc) or port == 0:
            raise ProviderError("invalid")
        authority = f"[{host}]" if ":" in host else host
        if port not in (None, 443):
            authority += f":{port}"
        origin = "https://" + authority
    else:
        origin = None
    # Decode once, refuse alternate path separators, dot segments, parameters,
    # and double encoding. Keep reserved segment characters exactly as supplied.
    path = parts.path or ("/" if origin else "")
    if "//" in path or re.search(r"%(?![0-9A-Fa-f]{2})", path):
        raise ProviderError("invalid")
    canonical = []
    for segment in path.split("/"):
        raw = unquote_to_bytes(segment)
        if raw in (b".", b"..") or re.search(rb"[\x00-\x1f\x7f/\\%?#;]", raw):
            raise ProviderError("invalid")
        # Percent-encoded reserved characters have distinct URI semantics.
        if re.search(r"%(?:21|24|26|27|28|29|2a|2b|2c|3a|3d|40)", segment, re.I):
            raise ProviderError("invalid")
        canonical.append(quote(raw, safe="!$&'()*+,:=@-._~"))
    return origin, "/".join(canonical)


def parse_collection_url(value):
    origin, path = _url(value)
    if not origin:
        raise ProviderError("invalid")
    return origin, path


def _xml(data):
    depth = count = 0
    try:
        parser = SafeXML.iterparse(BytesIO(data), events=("start", "end"), forbid_dtd=True)
        for event, _ in parser:
            if event == "start":
                depth += 1
                count += 1
                if depth > 24 or count > 90000:
                    raise ProviderError("incomplete")
            else:
                depth -= 1
        return parser.root
    except (ET.ParseError, DefusedXmlException, ValueError, LookupError):
        raise ProviderError("incomplete") from None


def _text(node, tag):
    children = node.findall(tag)
    if len(children) != 1 or len(children[0]) or not children[0].text:
        raise ProviderError("incomplete")
    return children[0].text


def _status(node):
    status = _STATUS.fullmatch(_text(node, _D + "status"))
    if not status:
        raise ProviderError("incomplete")
    return int(status[1])


def _props(row):
    props = {}
    seen = set()
    parts = row.findall(_D + "propstat")
    if row.find(_D + "status") is not None or row.find(_D + "error") is not None or not parts:
        raise ProviderError("incomplete")
    for item in parts:
        status = _status(item)
        elements = item.findall(_D + "prop")
        if len(elements) != 1 or status not in (200, 404):
            raise ProviderError("denied" if status in (401, 403) else "incomplete")
        for prop in elements[0]:
            if prop.tag in seen:
                raise ProviderError("incomplete")
            seen.add(prop.tag)
            if status == 200:
                props[prop.tag] = prop
    return props


def _rights(props):
    result = set()
    acl = props.get(_D + "current-user-privilege-set")
    if acl is not None:
        for privilege in acl.findall(_D + "privilege"):
            if len(privilege) != 1:
                raise ProviderError("incomplete")
            result.add(privilege[0].tag)
    aggregate = _D + "all" in result
    write = aggregate or _D + "write" in result
    return {
        "read": aggregate or _D + "read" in result,
        "create": write or _D + "bind" in result,
        "update": write or _D + "write-content" in result,
        "delete": write or _D + "unbind" in result,
    }


def _strong(value):
    return value if isinstance(value, str) and len(value) <= 1024 and _ETAG.fullmatch(value) else None


def _token(value):
    if not isinstance(value, str) or not re.fullmatch(r"[!-~]{1,2048}", value):
        raise ProviderError("incomplete")
    return value


def _retry_after(value):
    if value and re.fullmatch(r"[0-9]{1,10}", value):
        return int(value)
    try:
        return max(0, int(parsedate_to_datetime(value).timestamp() - time.time()) + 1)
    except (TypeError, ValueError, OverflowError, OSError):
        return None


def _require(condition):
    if not condition:
        raise ValueError("Invalid external calendar wire data")


def _calendar_envelope(raw, create_uid=None):
    """Check component framing and leave content interpretation to the fidelity parser."""
    root = "VCALENDAR" if create_uid is None else "VEVENT"
    # A fold can split a UTF-8 character, so remove folds before decoding.
    unfolded = re.sub(rb"\r?\n[ \t]", b"", raw)
    lines = unfolded.decode("utf-8").replace("\r\n", "\n").split("\n")
    if lines[-1] == "":
        lines.pop()
    stack = []
    events = 0
    completed = False
    create_fields = set()
    for line in lines:
        _require(not completed and line and not re.search(r"[\x00-\x08\x0a-\x1f\x7f]", line))
        marker = _MARKER.fullmatch(line)
        if marker is None:
            _require(stack and ":" in line and not re.match(r"(?:BEGIN|END)[:;]", line, re.I | re.ASCII))
            if create_uid is not None and len(stack) == 1:
                name = re.split(r"[;:]", line, maxsplit=1)[0]
                # Uppercasing maps some non-ASCII letters to ASCII ones.
                _require(name.isascii())
                name = name.upper()
                _require(name != "RECURRENCE-ID")
                if name in ("UID", "DTSTART", "DTSTAMP"):
                    _require(name not in create_fields and not line.endswith(":"))
                    if name == "UID":
                        _require(line[3] == ":" and line[4:] == create_uid)
                    create_fields.add(name)
            continue

        direction, component = (value.upper() for value in marker.groups())
        if direction == "BEGIN":
            _require(len(stack) < _MAX_DEPTH)
            if not stack:
                _require(component == root)
            elif len(stack) == 1 and root == "VCALENDAR":
                _require(component in ("VEVENT", "VTIMEZONE"))
                events += component == "VEVENT"
            else:
                _require(component not in ("VEVENT", "VCALENDAR", "VTIMEZONE", "VTODO", "VJOURNAL", "VFREEBUSY"))
            stack.append(component)
        else:
            _require(stack and stack.pop() == component)
            completed = not stack
    _require(completed and (events > 0 if create_uid is None else len(create_fields) == 3))
