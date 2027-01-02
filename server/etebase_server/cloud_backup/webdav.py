"""Backup files on a WebDAV server whose address the user chose.

The user picks the host our server connects to. Every request therefore looks the host up again, refuses it
unless every answer is a public address, and connects to the address that was checked. The login is sent only
after the certificate matched the host, and redirects are never followed.
"""

import base64
import hashlib
import http.client
import ipaddress
import re
import socket
import ssl
import subprocess
from contextlib import contextmanager, nullcontext
from dataclasses import dataclass
from threading import Timer
from time import monotonic
from urllib.parse import quote, unquote, urlsplit

from etebase_server.hosted_caldav.parsing.external_dav_parse import ProviderError, _retry_after
from etebase_server.hosted_caldav.transport import _resolve

CONNECT_SECONDS = 5
IDLE_SECONDS = 30
BASE_SECONDS = 30
BYTES_PER_SECOND = 256 << 10  # The slowest transfer we wait for.
_BLOCK = 64 << 10

_LABEL = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")
# The user chooses the folder. The names written, read and deleted in it are always ours.
_NAME = re.compile(r"silentsuite-(?:backup-[0-9]{8}T[0-9]{6}Z-[a-z0-9]{6,32}\.ssbackup|check-[a-z0-9]{6,32})")


class CloudError(Exception):
    """A fixed code, safe to store, log and show. Never holds an address, a path or a login."""

    def __init__(self, code, retry_after=None):
        super().__init__(code)
        self.code = code
        self.retry_after = retry_after


@dataclass(frozen=True)
class Address:
    tls: bool
    host: str
    port: int
    path: str  # Percent-encoded, with a slash at both ends.
    share: bool = False  # A Nextcloud folder link.
    make_folder: bool = False  # The folder is our own and may have to be created.


def parse_address(value, *, nextcloud=False, allow_private=False):
    """Check the address a user typed and find the folder it means.

    A Nextcloud folder link always becomes the WebDAV address of that folder. With `nextcloud`, a bare server
    address means our own folder in the user's files. Anything else is taken as the address of a WebDAV folder.
    `allow_private` is for self-hosters with a cloud in their own network.
    """
    try:
        return _parse(value.strip(), nextcloud, allow_private)
    except ValueError:
        raise CloudError("invalid") from None


def _parse(value, nextcloud, allow_private):
    if len(value) > 2000 or re.search(r"[\x00-\x1f\x7f\\?#]", value):
        raise ValueError
    parts = urlsplit(value)
    host, port = parts.hostname or "", parts.port
    if parts.scheme != "https" and not (allow_private and parts.scheme == "http"):
        raise ValueError
    if "@" in parts.netloc or "%" in parts.netloc or port == 0:
        raise ValueError
    labels = host.split(".")
    named = len(host) <= 253 and all(_LABEL.fullmatch(label) for label in labels)
    if allow_private:
        if not named:
            ipaddress.ip_address(host)
    # A last label that starts with a digit is an IP address in one of its many spellings.
    elif not named or len(labels) < 2 or not labels[-1][0].isalpha() or port not in (None, 443):
        raise ValueError
    segments = []
    for segment in parts.path.split("/"):
        if re.search(r"%(?![0-9A-Fa-f]{2})", segment):
            raise ValueError
        name = unquote(segment, errors="strict")
        if name in (".", "..") or re.search(r"[\x00-\x1f\x7f/\\]", name):
            raise ValueError
        if name:
            segments.append(name)
    # Inside a DAV endpoint, /s/Archive is a folder path, even if it looks like a share link.
    explicit_dav = "remote.php" in segments or "public.php" in segments
    share = (
        not explicit_dav and len(segments) > 1 and segments[-2] == "s"
        and bool(re.fullmatch(r"[A-Za-z0-9-]+", segments[-1]))
    )
    make_folder = False
    if share:
        # The link people copy is a web page. Its WebDAV address is next to it.
        segments = [*_without_index(segments[:-2]), "public.php", "dav", "files", segments[-1]]
    elif nextcloud and not explicit_dav:
        segments = _without_index(segments)
        # One segment can be a Nextcloud in a sub-folder. More is the address of some page inside it.
        if len(segments) > 1:
            raise ValueError
        # This endpoint works without the user's id, which people who sign in by e-mail do not know.
        segments += ["remote.php", "webdav", "SilentSuite-Backups"]
        make_folder = True
    path = "".join("/" + quote(name, safe="!$&'()*+,;=:@") for name in segments) + "/"
    tls = parts.scheme == "https"
    return Address(tls, host, port or (443 if tls else 80), path, share, make_folder)


def _without_index(segments):
    return segments[:-1] if segments[-1:] == ["index.php"] else segments


def target_digest(address, username):
    """Tells whether two connections use the same folder, without opening the stored login.

    The user name counts, because one address can lead to a different folder for each user.
    """
    # Keep deletion history separate across protocols, even on the same self-hosted port.
    scheme = "https" if address.tls else "http"
    folder = f"{scheme}://{address.host}:{address.port}{address.path}"
    return hashlib.sha256(f"webdav\n{folder}\n{username}".encode()).hexdigest()


def _lookup(host, port, allow_private):
    """Return one address to connect to, as a number."""
    try:
        if not allow_private:
            return _resolve(host)  # Refuses the host if any of its answers is not public.
        # The operator allowed this network. Link-local addresses stay closed: cloud providers serve machine
        # credentials there.
        for *_, target in socket.getaddrinfo(host, port, type=socket.SOCK_STREAM):
            ip = ipaddress.ip_address(target[0])
            ip = getattr(ip, "ipv4_mapped", None) or ip
            if not (ip.is_link_local or ip.is_multicast or ip.is_unspecified):
                return str(ip)
    except ProviderError:
        pass
    except (OSError, ValueError, subprocess.SubprocessError):
        raise CloudError("unreachable") from None
    raise CloudError("private_address")


def _handshake(raw, host):
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)  # Verifies the certificate and the host name.
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    context.load_default_certs()
    try:
        return context.wrap_socket(raw, server_hostname=host)
    except ssl.SSLEOFError:
        raise  # The connection was cut. That says nothing about the certificate.
    except ssl.SSLError:
        raise CloudError("tls") from None


def _shut(handle):
    try:
        handle.shutdown(socket.SHUT_RDWR)
    except OSError:
        pass


@contextmanager
def request(host, method, path, headers, body, deadline, *, port=443, tls=True, allow_private=False, guard=None):
    """One request to a checked address. Yields the http.client response, whatever its status.

    `deadline` is a time.monotonic() value and also covers reading the response inside the `with` block.
    The caller limits how much it reads. Redirects are for the caller to refuse, and never followed here.
    `guard` is called once connected, right before anything is sent. Connecting to a slow server can take long
    enough for the user to remove the connection meanwhile.
    """
    address = _lookup(host, port, allow_private)
    try:
        remaining = deadline - monotonic()
        if remaining <= 0:
            raise TimeoutError
        # `address` is a number, so nothing is looked up again between the check and the connection.
        with (socket.create_connection((address, port), timeout=min(CONNECT_SECONDS, remaining)) as raw,
              raw.dup() as handle):
            raw.settimeout(IDLE_SECONDS)
            # A socket timeout restarts with every byte. This is the hard limit: it shuts the connection down
            # through a second handle, because signals only work on the main thread.
            timer = Timer(max(0, deadline - monotonic()), _shut, (handle,))
            timer.daemon = True
            timer.start()
            try:
                with _handshake(raw, host) if tls else nullcontext(raw) as connected:
                    if guard:
                        guard()
                    with _send(connected, host, port, tls, method, path, headers, body) as response:
                        _check_deadline(deadline)
                        yield response
                        _check_deadline(deadline)
            finally:
                timer.cancel()
                timer.join()
    except (OSError, ValueError, http.client.HTTPException):
        raise CloudError("unreachable") from None


def _check_deadline(deadline):
    # http.client takes headers and bodies cut off by the timer for complete ones.
    if monotonic() >= deadline:
        raise TimeoutError


@contextmanager
def _send(connected, host, port, tls, method, path, headers, body):
    connection = http.client.HTTPConnection(host, port, blocksize=_BLOCK)
    connection.auto_open = 0  # Never reconnect through hostname resolution.
    connection.sock = connected
    name = f"[{host}]" if ":" in host else host
    try:
        try:
            connection.request(method, path, body=body, headers={
                **headers,
                "Host": name if port == (443 if tls else 80) else f"{name}:{port}",
                "Connection": "close",
            })
        except OSError:
            # A server may refuse an upload (too large, no space) and stop reading. Its answer is still there.
            pass
        with connection.getresponse() as response:
            yield response
    finally:
        connection.close()


_CODES = {401: "unauthorized", 404: "not_found", 409: "not_found", 410: "not_found", 413: "too_large", 507: "full"}


def _accept(response, *statuses):
    status = response.status
    if status in statuses:
        return
    if 300 <= status < 400:
        raise CloudError("redirect")
    if status in _CODES:
        raise CloudError(_CODES[status])
    if 400 <= status < 500 and status not in (408, 423, 425, 429):
        raise CloudError("forbidden")
    raise CloudError("unreachable", _retry_after(response.getheader("Retry-After")))


class WebDav:
    """The backup files in one folder. Every method raises CloudError and nothing else for remote failures."""

    def __init__(self, url, username, password, *, nextcloud=False, allow_private=False, guard=None):
        self.address = parse_address(url, nextcloud=nextcloud, allow_private=allow_private)
        self._allow_private = allow_private
        self._guard = guard  # Raises when this job must not send anything more.
        if self.address.share:
            username = "anonymous"  # Nextcloud ignores the name here and checks only the link's password.
        if not password or not username or ":" in username:  # Basic authentication cannot carry a colon in the name.
            raise CloudError("invalid")
        login = base64.b64encode(f"{username}:{password}".encode()).decode("ascii")
        self._headers = {"Authorization": "Basic " + login}

    def _file(self, name):
        if not _NAME.fullmatch(name):
            raise ValueError("Not a backup file name")
        return self.address.path + name

    def _request(self, method, path, *, headers=None, body=None, size=0):
        to = self.address
        return request(
            to.host, method, path, {**self._headers, **(headers or {})}, body,
            monotonic() + BASE_SECONDS + size / BYTES_PER_SECOND,
            port=to.port, tls=to.tls, allow_private=self._allow_private, guard=self._guard,
        )

    def make_folder(self):
        """Create our own folder, or find it already there. Folders the user named are never created."""
        if not self.address.make_folder:
            raise ValueError("Not our own folder")
        with self._request("MKCOL", self.address.path) as response:
            _accept(response, 201, 405)

    def put(self, name, stream):
        """Upload a seekable binary file from its start."""
        size = stream.seek(0, 2)
        stream.seek(0)
        headers = {"Content-Length": str(size), "Content-Type": "application/octet-stream"}
        with self._request("PUT", self._file(name), headers=headers, body=stream, size=size) as response:
            _accept(response, 200, 201, 204)

    def matches(self, name, size, sha256):
        """Download the file and say whether it has this size and hex SHA-256. Reads at most one byte more."""
        digest = hashlib.sha256()
        left = size + 1
        with self._request("GET", self._file(name), size=size) as response:
            _accept(response, 200)
            while left and (block := response.read(min(left, _BLOCK))):
                digest.update(block)
                left -= len(block)
            if left and response.length:
                raise CloudError("unreachable")  # Cut off on the way. The stored file may be fine.
        return left == 1 and digest.hexdigest() == sha256

    def size(self, name):
        """The size the server reports, or None if the file is gone or the server does not say."""
        with self._request("HEAD", self._file(name)) as response:
            if response.status == 404:
                return None
            _accept(response, 200)
            length = response.getheader("Content-Length", "")
            return int(length) if re.fullmatch(r"[0-9]{1,15}", length) else None

    def delete(self, name):
        """Delete the file. One that is already gone counts as deleted."""
        with self._request("DELETE", self._file(name)) as response:
            _accept(response, 200, 204, 404)
