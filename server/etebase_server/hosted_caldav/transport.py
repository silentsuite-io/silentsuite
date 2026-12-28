"""One origin, one verified connection per exchange in the isolated worker child."""

import base64
import http.client
import ipaddress
import re
import signal
import socket
import ssl
import subprocess
import sys
from contextlib import contextmanager
from urllib.parse import unquote_to_bytes, urlsplit

from .parsing.external_dav_parse import ProviderError, _retry_after, _url

XML_LIMIT = 4 << 20
ICS_LIMIT = 1 << 20
_LABEL = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")
# Include special assignments that older Python 3.12 patch releases classify as global.
_SPECIAL = tuple(map(ipaddress.ip_network, (
    "192.0.0.0/24", "192.88.99.0/24", "64:ff9b::/96", "64:ff9b:1::/48",
    "2001::/23", "2002::/16", "3fff::/20", "fec0::/10",
)))
_RESERVED_ESCAPE = re.compile(r"%(?:21|24|26|27|28|29|2A|2B|2C|3A|3D|40)")


def member_url(value, origin, collection, *, allow_collection=False):
    """Validate one member without changing the provider's wire spelling."""
    if not isinstance(value, str) or len(value) > 4096:
        raise ProviderError("uncertain")
    prefix, slash, leaf = value.rpartition("/")
    if not slash or not collection.endswith("/"):
        raise ProviderError("uncertain")
    # Nextcloud uses lowercase hex in filenames. Normalize only the validation
    # copy. Requests and collision checks still use the exact listed spelling.
    validation_leaf = re.sub(r"%[0-9A-Fa-f]{2}", lambda match: match[0].upper(), leaf)
    # A same-width canonical escape preserves the length limit and lets the
    # strict parser check every other byte, including the complete parent.
    masked = _RESERVED_ESCAPE.sub("%20", validation_leaf)
    try:
        checked = absolute(prefix + "/" + masked, origin)
    except ProviderError:
        raise ProviderError("uncertain") from None
    if allow_collection and checked == collection and masked == leaf:
        return collection
    if not leaf or len(checked) > 4096 or checked != collection + masked:
        raise ProviderError("uncertain")
    return collection + leaf


def absolute(value, origin=None):
    """Only literal canonical paths. Never join relative references or normalize aliases."""
    try:
        authority, path = _url(value)
        unquote_to_bytes(path).decode("utf-8")
    except (ProviderError, UnicodeError):
        raise ProviderError("unsupported") from None
    if authority is None:
        if not origin or not value.startswith("/"):
            raise ProviderError("unsupported")
        authority = origin
    parts = urlsplit(authority)
    original = urlsplit(value)
    host = parts.hostname
    if (not host or len(host) > 253 or "." not in host or parts.port is not None
            or not host.rsplit(".", 1)[1].isalpha()
            or not all(_LABEL.fullmatch(label) for label in host.split("."))
            or (origin and authority != origin)
            or (original.netloc and original.netloc.lower() not in (host, host + ":443"))
            or (original.path or "/") != path):
        raise ProviderError("unsupported")
    return authority + path


# libc resolution can outlive a socket timeout. Kill and reap just the resolver
# on timeout, with no inherited application imports, database handles or secrets.
_LOOKUP = """
import socket, sys
for result in socket.getaddrinfo(sys.argv[1], 443, socket.AF_UNSPEC, socket.SOCK_STREAM, socket.IPPROTO_TCP):
    print(result[4][0])
"""


class NonPublicAddress(ProviderError):
    """Discovery can explain the refusal without changing sync error handling."""


def _resolve(host):
    result = subprocess.run(
        [sys.executable, "-I", "-S", "-c", _LOOKUP, host + "."],
        capture_output=True, timeout=3, check=True, env={},
    )
    addresses = result.stdout.decode("ascii").splitlines()
    chosen = None
    for value in addresses:
        ip = ipaddress.ip_address(value)
        if (not ip.is_global or ip.is_multicast or ip.is_reserved or "%" in value
                or (ip.version == 6 and ip.ipv4_mapped is not None)
                or any(ip in block for block in _SPECIAL)):
            raise NonPublicAddress("unsupported")
        if ip.version == 4 and chosen is None:
            chosen = str(ip)
    if chosen is None:
        raise ProviderError("unsupported")
    return chosen


def _expired(*_):
    raise TimeoutError


@contextmanager
def _deadline():
    # The worker owns a disposable single-threaded process and enforces the
    # shorter job/lease deadline externally, including non-interruptible code.
    previous = signal.signal(signal.SIGALRM, _expired)
    try:
        signal.setitimer(signal.ITIMER_REAL, 20)
        yield
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, previous)


class ReadLimit(ProviderError):
    def __init__(self):
        super().__init__("uncertain")
        self.overflow = {"listed": None, "oversized": 0, "excess": 0, "fileLabel": None, "blocked": True}


class EventTooLarge(ReadLimit):
    """Only a successful calendar GET may be skipped on a new import."""


def _receive(response, limit, *, method=None):
    headers = response.headers
    lengths = headers.get_all("Content-Length", [])
    transfers = headers.get_all("Transfer-Encoding", [])
    if (headers.defects or headers.get("Content-Encoding", "identity").lower() != "identity"
            or any(len(headers.get_all(key, [])) > 1 for key in (
                "Content-Type", "Content-Encoding", "ETag", "Schedule-Tag", "Retry-After"))
            or (transfers and (lengths or len(transfers) != 1 or transfers[0].lower() != "chunked"))
            or (lengths and (len(lengths) != 1 or not re.fullmatch(r"[0-9]{1,10}", lengths[0])))
            or (not lengths and not transfers and response.status != 204
                and not (method in ("PUT", "DELETE") and response.status in (200, 201)
                         and response.will_close))):
        raise ProviderError("transient")
    data = None if lengths and int(lengths[0]) > limit else response.read(limit + 1)
    if data is None or len(data) > limit:
        if (method == "GET" and response.status == 200 and headers.get_content_type() == "text/calendar"
                and "Content-Range" not in headers):
            raise EventTooLarge()
        if method in ("GET", "PROPFIND", "REPORT"):
            raise ReadLimit()
        raise ProviderError("transient")
    if lengths and len(data) != int(lengths[0]):
        raise ProviderError("transient")
    return response.status, headers, data


class Transport:
    def __init__(self, credentials, guard):
        if credentials.get("consent") is not True or ":" in credentials["username"]:
            raise ProviderError("denied")
        self.endpoint = absolute(credentials["endpoint"])
        self.host = urlsplit(self.endpoint).hostname
        self.origin = "https://" + self.host
        self.collection = None
        self.guard = guard
        self.credentials = credentials

    def request(self, method, url, *, headers=None, body=None, discovery=False):
        if self.collection and url != self.collection:
            target = urlsplit(member_url(url, self.origin, self.collection)).path
        else:
            target = urlsplit(absolute(url, self.origin)).path
        self.guard()
        try:
            with _deadline():
                ip = _resolve(self.host)
                context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
                context.load_default_certs()
                with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as raw:
                    raw.settimeout(5)
                    raw.connect((ip, 443))
                    if raw.getpeername() != (ip, 443):
                        raise ProviderError("unsupported")
                    with context.wrap_socket(raw, server_hostname=self.host) as tls:
                        tls.settimeout(20)
                        conn = http.client.HTTPConnection(self.host, 443)
                        conn.auto_open = 0  # Never reconnect through hostname resolution.
                        conn.sock = tls
                        conn.set_debuglevel(0)
                        try:
                            auth = self.credentials["username"] + ":" + self.credentials["appPassword"]
                            fields = {
                                **(headers or {}), "Host": self.host, "Connection": "close",
                                "Authorization": "Basic " + base64.b64encode(auth.encode()).decode("ascii"),
                                "Accept-Encoding": "identity",
                            }
                            self.guard()
                            conn.request(method, target, body=body, headers=fields)
                            with conn.getresponse() as response:
                                if response.status == 401:
                                    raise ProviderError("unauthorized")
                                if response.status in (429, 503):
                                    raise ProviderError("transient", _retry_after(response.getheader("Retry-After")))
                                # Return only the discovery hint. Never replay a request here.
                                if (discovery and method == "PROPFIND" and target == "/.well-known/caldav"
                                        and response.status in (301, 302, 307, 308) and not response.headers.defects):
                                    return response.status, response.headers, b""
                                if 300 <= response.status < 400:
                                    raise ProviderError("transient")
                                return _receive(response, ICS_LIMIT if method == "GET" else XML_LIMIT, method=method)
                        finally:
                            conn.close()
        except (OSError, ValueError, subprocess.SubprocessError, http.client.HTTPException):
            pass
        raise ProviderError("transient")
