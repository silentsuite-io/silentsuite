"""Outbound TLS client authentication for the Bridge's Etebase SDK.

The native SDK signs its URL hostname during login and may hold the GIL
during I/O. Use a single-origin HTTPS relay in a separate process. Only the
short-lived login process uses it as an HTTP proxy, so the SDK signs the
upstream hostname without making an unencrypted connection to that host.
"""

from __future__ import annotations

import base64
import hashlib
import http.client
import ipaddress
import json
import math
import multiprocessing
import os
import re
import secrets
import shutil
import socket
import ssl
import stat
import tempfile
import threading
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.error import URLError
from urllib.parse import unquote, urlsplit, urlunsplit
from urllib.request import (
    HTTPSHandler,
    build_opener,
    getproxies,
    getproxies_environment,
    proxy_bypass,
    proxy_bypass_environment,
)

import msgpack
from cryptography import x509
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.serialization import pkcs12

from . import config, session_key
from .tls import https_context

_LOCK = threading.Lock()
_transport = None
_MAX_BODY = 50 * 1024 * 1024
_MAX_MFA_REPLY = 1024 * 1024
_TIMEOUT = 120
# The SDK's HTTP client gives up on a request after this many seconds.
_SDK_TIMEOUT = 30
# The SDK sends its request as soon as it connects to the relay, so a
# connection without one is dropped early. Accepted requests get the full time.
_RELAY_IDLE_TIMEOUT = 10
_RELAY_REQUEST_TIMEOUT = 120
_HEADERS = ("Accept", "Authorization", "Content-Type", "User-Agent")
_HTTP_TOKEN = r"[!#$%&'*+.^_`|~0-9A-Za-z-]+"
# Quoted parameters can contain commas, semicolons, tabs and escaped quotes.
_QUOTED_VALUE = r'"(?:[^"\\\x00-\x08\x0a-\x1f\x7f]|\\[^\x00-\x08\x0a-\x1f\x7f])*"'
# RFC 9110 sections 5.6.3 and 5.6.6: spaces or tabs may surround each semicolon,
# and the parameter after it may be missing. Optional whitespace belongs to the
# parameter so that a run of semicolons can match in only one way.
_CONTENT_TYPE = re.compile(
    rf"{_HTTP_TOKEN}/{_HTTP_TOKEN}(?:[ \t]*;(?:[ \t]*{_HTTP_TOKEN}=(?:{_HTTP_TOKEN}|{_QUOTED_VALUE}))?)*[ \t]*"
)
_SESSION_PREFIX = "bridge-mtls-v1:"


_CERT_REQUIRED = "Client certificate required"
_CERT_REJECTED = "Client certificate rejected"
_CERT_ALERTS = {
    "TLSV13_ALERT_CERTIFICATE_REQUIRED": _CERT_REQUIRED,
    "SSLV3_ALERT_BAD_CERTIFICATE": _CERT_REJECTED,
    "SSLV3_ALERT_CERTIFICATE_EXPIRED": _CERT_REJECTED,
    "SSLV3_ALERT_CERTIFICATE_REVOKED": _CERT_REJECTED,
    "TLSV1_ALERT_UNKNOWN_CA": _CERT_REJECTED,
}


class ClientCertificateError(ConnectionError):
    """The peer sent an explicit TLS alert about the Bridge client identity."""

    @property
    def user_message(self):
        if str(self) == _CERT_REQUIRED:
            return (
                "This server requires a client certificate. "
                "Configure one for this server in Bridge, then sign in again."
            )
        return ("The server rejected the Bridge client certificate. "
                "Configure a valid certificate and key, then try again.")


class ClientIdentityError(ClientCertificateError):
    """The configured Bridge client identity cannot be used. The text is local guidance."""

    @property
    def user_message(self):
        return str(self)


# Certificate, key and PKCS#12 files are small; never read more than this.
_MAX_IDENTITY_FILE = 1024 * 1024


def _shown_path(path):
    """The file name for a local message, with control characters escaped."""
    return "".join(c if c.isprintable() else repr(c)[1:-1] for c in path)


def _read_identity_file(path, *, private):
    """Read a configured identity file once, from the descriptor that was checked.

    Refuse a link put in place of the file, anything but a regular file, and
    on POSIX a private key or PKCS#12 bundle that another user owns or that
    others can read or write. The original path is never opened again.
    """
    shown = _shown_path(path)
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_BINARY", 0)
    try:
        expected = os.lstat(path)
        fd = os.open(path, flags)
    except OSError:
        raise ClientIdentityError(f"Bridge client identity file '{shown}' is missing, unreadable or a link.") from None
    with os.fdopen(fd, "rb") as handle:
        actual = os.fstat(handle.fileno())
        if not stat.S_ISREG(actual.st_mode) or (actual.st_dev, actual.st_ino) != (expected.st_dev, expected.st_ino):
            raise ClientIdentityError(f"Bridge client identity file '{shown}' must be a regular file.")
        if private and os.name == "posix" and (
            actual.st_uid != os.geteuid() or stat.S_IMODE(actual.st_mode) not in (0o400, 0o600)
        ):
            raise ClientIdentityError(
                f"Bridge client identity file '{shown}' must be owned by the user running Bridge "
                "and have mode 0400 or 0600."
            )
        data = handle.read(_MAX_IDENTITY_FILE + 1)
    if len(data) > _MAX_IDENTITY_FILE:
        raise ClientIdentityError(f"Bridge client identity file '{shown}' is too large.")
    return data


def _issuers(certificate, others):
    """The certificates of a PKCS#12 bundle that issued ``certificate``, nearest first."""
    chain, remaining = [], list(others)
    while certificate.issuer != certificate.subject:
        issuer = next((other for other in remaining if other.subject == certificate.issuer), None)
        if issuer is None:
            break
        remaining.remove(issuer)
        chain.append(issuer)
        certificate = issuer
    return chain


def _bundle_fingerprint(data):
    return hashlib.sha256(data).hexdigest()


def reconcile_saved_password():
    """Startup: finish a pending removal; drop a saved password settings.json no longer enrolls.

    The credential store is touched only when a client certificate is
    configured or a removal is pending. An environment profile is a
    temporary override and unreadable settings say nothing about the
    enrollment, so neither deletes a saved password.
    """
    from .external_host_store import forget_client_certificate_password, reconcile_client_certificate_password

    pending = os.path.exists(config.mtls_removal_pending_file())
    try:
        profile = config.client_identity_profile()
    except config.ClientIdentityConfigError:
        profile = None
    if profile is not None and not profile.from_environment:
        if not profile.pkcs12_file:
            reconcile_client_certificate_password(None, None)
            return
        try:
            data = _read_identity_file(profile.pkcs12_file, private=True)
        except ClientIdentityError:
            pass
        else:
            reconcile_client_certificate_password(_server_key(profile.server_url), _bundle_fingerprint(data))
            return
    if pending:
        forget_client_certificate_password()


def _saved_pkcs12_password(profile, fingerprint):
    from .external_host_store import StoreUnavailable, read_client_certificate_password

    try:
        password = read_client_certificate_password(_server_key(profile.server_url), fingerprint)
    except StoreUnavailable as exc:
        raise ClientIdentityError(
            f"Could not read the saved PKCS#12 password: {exc}. Unlock the operating system "
            "credential store, then try again."
        ) from None
    if password is None:
        raise ClientIdentityError(
            "No password is saved for this PKCS#12 file. Run "
            "silentsuite-bridge --save-client-certificate-password, then restart Bridge."
        )
    return password


def load_client_identity(profile, password=None):
    """Return (private key, certificate chain, PKCS#12 fingerprint or None).

    ``password`` unlocks a PKCS#12 bundle. Without it the profile's runtime
    override is used, otherwise the password saved for this exact server and
    bundle. A wrong password fails; it never falls back to another one.
    """
    if profile.pkcs12_file:
        data = _read_identity_file(profile.pkcs12_file, private=True)
        fingerprint = _bundle_fingerprint(data)
        if password is None:
            password = profile.password
        if password is None:
            password = _saved_pkcs12_password(profile, fingerprint)
        try:
            key, certificate, others = pkcs12.load_key_and_certificates(data, password.encode("utf-8"))
        except (TypeError, ValueError):
            raise ClientIdentityError("The PKCS#12 file could not be opened with this password.") from None
        if key is None or certificate is None:
            raise ClientIdentityError("The PKCS#12 file must contain the private key and its certificate.")
        chain = [certificate, *_issuers(certificate, others)]
    else:
        chain_data = _read_identity_file(profile.cert_file, private=False)
        key_data = _read_identity_file(profile.key_file, private=True)
        fingerprint = None
        try:
            chain = x509.load_pem_x509_certificates(chain_data)
            key = serialization.load_pem_private_key(key_data, None)
        except (TypeError, ValueError):
            raise ClientIdentityError(
                "The client certificate and key must be PEM files, and the key must not be encrypted."
            ) from None
    spki = (serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)
    try:
        matches = key.public_key().public_bytes(*spki) == chain[0].public_key().public_bytes(*spki)
    except (AttributeError, TypeError, ValueError):
        matches = False
    if not matches:
        raise ClientIdentityError("The client certificate does not belong to the configured private key.")
    return key, chain, fingerprint


def _write_private_file(path, data):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0), 0o600)
    with os.fdopen(fd, "wb") as handle:
        handle.write(data)


@contextmanager
def client_identity_files(profile):
    """Yield (certificate path, key path, key password) for SSLContext.load_cert_chain.

    OpenSSL loads only from paths. It gets private copies of the material
    that was checked: the chain and the key, encrypted with a random password,
    in a new owner-only directory. Each file is closed before it is handed
    on, and the directory is removed when the block ends.
    """
    key, chain, _ = load_client_identity(profile)
    secret = secrets.token_urlsafe(32)
    directory = tempfile.mkdtemp(prefix="silentsuite-mtls-")
    try:
        cert_path = os.path.join(directory, "chain.pem")
        key_path = os.path.join(directory, "key.pem")
        _write_private_file(cert_path, b"".join(c.public_bytes(serialization.Encoding.PEM) for c in chain))
        _write_private_file(key_path, key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.BestAvailableEncryption(secret.encode("ascii")),
        ))
        yield cert_path, key_path, secret
    finally:
        shutil.rmtree(directory, ignore_errors=True)


def _client_identity():
    try:
        return config.client_identity_profile()
    except config.ClientIdentityConfigError as exc:
        raise ClientIdentityError(str(exc)) from None


def client_certificate_configured(server_url):
    """Whether the client certificate profile is enrolled for exactly this server."""
    try:
        profile = config.client_identity_profile()
    except config.ClientIdentityConfigError:
        return False
    server = _server_key(server_url) if isinstance(server_url, str) else None
    return profile is not None and server is not None and server == _server_key(profile.server_url)


# The server's ``detail`` for a login that needs a second factor (``mfa_required``).
_MFA_REQUIRED_DETAIL = "A second factor is required to complete sign-in."
# The detail of a 503 ``mfa_unavailable`` reply to the login itself.
_MFA_UNAVAILABLE_DETAIL = "Second-factor authentication is temporarily unavailable on this server."
_MFA_LOGIN_PATH = "api/v1/authentication/login/"
_MFA_VERIFY_PATH = "api/v1/authentication/mfa/verify/"
MFA_INVALID_MESSAGE = "That code didn't work. Try again."
# A relayed sign-in that could not reach the server, as the SDK reports it.
_TEMPORARY_ERROR = "Temporary server error"
# Connection, DNS, TLS and timeout failures carry reqwest's error text, which
# starts with one of these. reqwest 0.12 leaves out the cause.
UNREACHABLE_PREFIXES = ("error sending request", "request or response body error", "error decoding response body")
# etebase 0.32.1 quotes the start of an error body it cannot decode, such as a
# gateway's HTML page, where it used to give the fallback text for the status.
_UNDECODABLE_REPLY = re.compile(r"(?:HTTP error \d{3}! )?Failed to decode error response \(HTTP (\d{3})\): ")
_STATUS_FALLBACKS = {401: "Unauthorized", 403: "PermissionDenied", 404: "NotFound", 409: "Conflict"}
_NO_DETAILS = "No details provided."


def sdk_error_detail(error):
    """The text of an SDK error, with a quoted undecodable body replaced by the status's fallback text.

    A gateway's reply then reads the same as an error without a body, and
    nothing it wrote is passed on.
    """
    detail = str(error)
    match = _UNDECODABLE_REPLY.match(detail)
    if match is None:
        return detail
    status = int(match[1])
    if 502 <= status <= 504:
        return _TEMPORARY_ERROR
    if status >= 500:
        return "Server error"
    return _STATUS_FALLBACKS.get(status, f"HTTP error {status}! {_NO_DETAILS}")


# SDK texts for a reply no SilentSuite server sends: a 404 without detail, a
# redirect, an HTTP error without an Etebase error body, or a body that does
# not decode as msgpack (serde's decode error texts).
_NOT_SILENTSUITE_DETAILS = frozenset({"NotFound", "Got a redirect - should never happen"})
_NOT_SILENTSUITE_PREFIXES = (
    "invalid type: ",
    "invalid value: ",
    "invalid length ",
    "missing field ",
    "unknown field ",
    "unknown variant ",
)


def is_not_silentsuite_reply(detail):
    """Whether an ``sdk_error_detail`` text says the server is not a SilentSuite server."""
    return (
        detail in _NOT_SILENTSUITE_DETAILS
        or detail.startswith(_NOT_SILENTSUITE_PREFIXES)
        or (detail.startswith("HTTP error ") and detail.endswith(_NO_DETAILS))
    )


class MfaRequired(Exception):
    """The account needs a 2FA code. ``invalid`` means the last code was refused."""

    def __init__(self, invalid=False):
        super().__init__("A 2FA code is required")
        self.invalid = invalid


class MfaError(Exception):
    """The server ended a 2FA sign-in with ``code``; ``retry_after`` is in seconds."""

    def __init__(self, code, retry_after=None):
        super().__init__(code)
        self.code = code
        self.retry_after = retry_after

    @property
    def user_message(self):
        if self.code == "mfa_challenge_expired":
            return "This sign-in took too long. Sign in again."
        if self.code == "mfa_too_many_attempts":
            minutes = max(1, math.ceil((self.retry_after or 60) / 60))
            count, unit = (minutes, "minute") if minutes < 60 else (math.ceil(minutes / 60), "hour")
            return f"Too many attempts. Try again in {count} {unit}{'' if count == 1 else 's'}."
        if self.code == "mfa_unavailable":
            return "Two-factor sign-in isn't available right now. Try again later."
        if self.code == "mfa_insecure_server":
            return "Two-factor sign-in needs a secure connection. Use an https:// server address."
        if self.code == "mfa_proxy_unsupported":
            return ("Bridge can't use this proxy for two-factor sign-in. "
                    "Set an http:// proxy or add the server to NO_PROXY.")
        return "Sign-in failed. Try again."


class SignedInSession(str):
    """A session to store, with the refresh grant the sign-in returned (or None).

    A ``str`` so callers that only store the session keep working unchanged.
    """

    refresh_token = None


class _GrantCapture:
    """Ask a relayed login for a renewable session and keep its grant from the SDK.

    The grant is removed from the reply: the SDK does not need it, and it is
    stored next to the session by the caller instead.
    """

    def __init__(self, request=True):
        # Whether the login asks for a grant at all (see grant_route_ok).
        self.request = request
        self.value = None
        # Set when the relay could not reach the server for this sign-in.
        self.transport_failed = False

    def take(self, body):
        try:
            reply = msgpack.unpackb(body, raw=False)
        except (ValueError, TypeError, msgpack.UnpackException):
            return body
        if not isinstance(reply, dict) or "refreshToken" not in reply:
            return body
        grant = reply.pop("refreshToken")
        # A grant this login did not ask for (remote plain http) is dropped too.
        self.value = grant if self.request and isinstance(grant, str) and grant else None
        return msgpack.packb(reply, use_bin_type=True)


class _MfaContinuation:
    """Finish one relayed login with a code the user already entered.

    The SDK's HTTP client gives up after 30 seconds, so the relay never waits
    for the user: each code is sent with a fresh password login, and the
    relay answers that login's ``mfa_required`` with the ``/mfa/verify/``
    reply, which the SDK reads as if ``/login/`` had returned it.
    """

    def __init__(self, method, code):
        self.method = method
        self.code = code
        self.error = None
        self._lock = threading.Lock()
        self._closed = False

    def close(self):
        """Refuse to verify from now on: no SDK is left to take the session."""
        with self._lock:
            self._closed = True

    def finish(self, challenge, send):
        """Return the reply for the SDK, or None to pass the 401 through."""
        try:
            token = msgpack.unpackb(challenge, raw=False).get("mfaToken")
        except (ValueError, TypeError, AttributeError, msgpack.UnpackException):
            return None
        if not isinstance(token, str):
            return None
        with self._lock:
            # A late login reply must not spend the code, which may be a
            # single-use recovery code, after the login worker has ended.
            if self._closed:
                return None
        status, headers, body = send(
            _MFA_VERIFY_PATH,
            msgpack.packb({"mfaToken": token, "method": self.method, "code": self.code}, use_bin_type=True),
        )
        if status != 200:
            try:
                code = msgpack.unpackb(body, raw=False).get("code")
            except (ValueError, TypeError, AttributeError, msgpack.UnpackException):
                code = None
            if code == "mfa_invalid_code":
                self.error = MfaRequired(invalid=True)
            else:
                retry_after = headers.get("Retry-After", "")
                self.error = MfaError(
                    code if isinstance(code, str) else "mfa_failed",
                    int(retry_after) if retry_after.isdigit() else None,
                )
        return status, headers.get("Content-Type"), body


def _certificate_alert(error):
    if isinstance(error, ssl.SSLError) and not isinstance(error, ssl.SSLCertVerificationError):
        return _CERT_ALERTS.get(error.reason)
    return None


class _CertificateProbeConnection(http.client.HTTPSConnection):
    def request(self, *_args, **_kwargs):
        # TLS 1.3 may finish on the client before the peer's certificate alert
        # arrives. Sending HTTP at that point can race the peer closing the
        # socket and replace the alert with a reset or broken pipe.
        self.connect()
        self.sock.recv(1)
        raise http.client.RemoteDisconnected("No client certificate alert")


class _CertificateProbeHandler(HTTPSHandler):
    def https_open(self, request):
        return self.do_open(_CertificateProbeConnection, request, context=self._context)


def _probe_client_certificate(server_url):
    """Read an explicit TLS alert without sending any HTTP request to the server.

    Keep normal server verification and urllib's HTTPS proxy handling. A
    timeout, EOF, or reset by itself says nothing about client certificates.
    """
    try:
        if _server_key(server_url) is None:
            return None
        # The handler never sends this path or any headers to the origin.
        opener = build_opener(_CertificateProbeHandler(context=https_context()))
        opener.open(server_url, timeout=2).close()
    except URLError as exc:
        return _certificate_alert(exc.reason)
    except (OSError, ValueError, http.client.HTTPException) as exc:
        return _certificate_alert(exc)
    return None


def _server_key(url, schemes=("https",)):
    server = urlsplit(url)
    if (
        server.scheme not in schemes
        or not server.hostname
        or server.username is not None
        or server.password is not None
        or server.port == 0
        or server.query
        or server.fragment
    ):
        return None
    return server.hostname, server.port or (443 if server.scheme == "https" else 80), server.path.rstrip("/")


def _mfa_server(server_url):
    """Return the server key for a code step; refuse clear text to a remote host."""
    server = _server_key(server_url, ("https", "http"))
    if server is None:
        raise ValueError("Two-factor sign-in needs an http or https server URL")
    if urlsplit(server_url).scheme == "http" and not _is_loopback(server[0]):
        # The code and the pending sign-in token never cross a network in clear
        # text. Only a server on this computer (local testing) may use http.
        raise MfaError("mfa_insecure_server")
    return server


def grant_route_ok(url):
    """Whether a renewal grant may be requested or sent to ``url``.

    Only over https, or plain http to this computer (local testing and the
    local certificate relay). A remote plain-http server keeps a plain
    sign-in: the grant is a separate credential that outlives the session
    token, so it never crosses a network in clear text.
    """
    server = urlsplit(url)
    return server.scheme == "https" or (
        server.scheme == "http" and bool(server.hostname) and _is_loopback(server.hostname)
    )


def _is_loopback(hostname):
    if hostname.lower() == "localhost":
        return True
    try:
        return ipaddress.ip_address(hostname).is_loopback
    except ValueError:
        return False


def _bypasses_proxy(hostname, port):
    """Whether NO_PROXY (or the system bypass list) covers this server."""
    environment = getproxies_environment()
    if not environment:
        # The macOS and Windows exception lists match the whole input against
        # names like "*.example.test", so they get the host without a port.
        # They also strip a trailing ":digits" as a port, so IPv6 is bracketed.
        return bool(proxy_bypass(f"[{hostname}]" if ":" in hostname else hostname))
    if ":" not in hostname:
        # Host and port, as urllib checks a netloc: "host:port" entries match too.
        return bool(proxy_bypass_environment(f"{hostname}:{port}", environment))
    # urllib reads the last group of a bare IPv6 address as a port, so it gets
    # the bracketed form; a bare IPv6 NO_PROXY entry is compared as an address.
    if proxy_bypass_environment(f"[{hostname}]:{port}", environment):
        return True
    address = ipaddress.ip_address(hostname)
    for entry in environment.get("no", "").split(","):
        try:
            if ipaddress.ip_address(entry.strip()) == address:
                return True
        except ValueError:
            pass
    return False


def _upstream_proxy(scheme, server):
    """Return (host, port, headers) of the user's proxy for this server, or None.

    The password step's SDK applied the user's proxy and bypass settings. The
    code step's SDK talks only to the local relay, so the relay applies them.
    """
    proxies = getproxies()
    proxy_url = proxies.get(scheme) or proxies.get("all")
    if not proxy_url or _bypasses_proxy(server[0], server[1]):
        return None
    try:
        proxy = urlsplit(proxy_url if "://" in proxy_url else f"http://{proxy_url}")
        port = proxy.port or 80
    except ValueError:
        proxy = None
    # Only a CONNECT tunnel through an http:// proxy to an https server keeps the
    # code inside TLS that is verified against the server. Anything else fails closed.
    if scheme != "https" or proxy is None or proxy.scheme != "http" or not proxy.hostname:
        raise MfaError("mfa_proxy_unsupported")
    headers = {}
    if proxy.username is not None:
        credentials = f"{unquote(proxy.username)}:{unquote(proxy.password or '')}".encode()
        headers["Proxy-Authorization"] = "Basic " + base64.b64encode(credentials).decode("ascii")
    return proxy.hostname, port, headers


def _start_worker(target, *args):
    ctx = multiprocessing.get_context("spawn")
    receive, send = ctx.Pipe(duplex=False)
    process = ctx.Process(target=target, args=(send, *args), daemon=True)
    try:
        process.start()
    except BaseException:
        receive.close()
        raise
    finally:
        send.close()
    return process, receive


def _receive_worker(receive, timeout):
    with receive:
        if receive.poll(timeout):
            try:
                return receive.recv()
            except EOFError:
                pass
    raise ConnectionError("Bridge mTLS worker did not respond")


def _stop_worker(process):
    if process.is_alive():
        process.terminate()
    process.join()
    process.close()


def _relay(server_url):
    profile = _client_identity()
    if profile is None:
        return None
    enrolled = _server_key(profile.server_url)
    if _server_key(server_url) != enrolled:
        return None

    global _transport
    with _LOCK:
        if _transport is not None:
            server, process, address, _ = _transport
            if server == enrolled and process.is_alive():
                return address
            raise ConnectionError("The Bridge mTLS relay stopped or changed. Restart Bridge.")

        # Require the SDK's regular requests to the local sync relay to bypass
        # system proxies. The isolated login worker sets its own proxy instead.
        no_proxy_values = [os.environ[name] for name in ("NO_PROXY", "no_proxy") if name in os.environ]
        if not no_proxy_values or any(
            "127.0.0.1" not in {host.strip() for host in value.split(",")} for value in no_proxy_values
        ):
            raise ValueError("Add 127.0.0.1 to NO_PROXY for Bridge mTLS")
        # Keep the port reserved for the lifetime of the SDK accounts, including
        # requests already in progress when the relay process stops.
        endpoint = socket.socket()
        try:
            if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
                endpoint.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
            endpoint.bind(("127.0.0.1", 0))
            # The copies stay until the worker reports that it loaded them and
            # bound the relay, or until it has been stopped.
            with client_identity_files(profile) as identity:
                process, pipe = _start_worker(_relay_worker, enrolled, *identity, endpoint)
                try:
                    address = _receive_worker(pipe, 15)
                    if address is None:
                        raise ValueError("Could not load the Bridge mTLS certificate and key or start the relay")
                except BaseException:
                    _stop_worker(process)
                    raise
        except BaseException:
            endpoint.close()
            raise
        _transport = enrolled, process, address, endpoint
        return address


def check_cached_transport(server_url, session):
    session = session_key.unseal(session)
    if session.startswith(_SESSION_PREFIX) and _relay(server_url) is None:
        raise ConnectionError("The Bridge mTLS server is no longer enrolled")


def _relay_worker(send, enrolled, cert, key, key_password, endpoint):
    with send:
        try:
            tls = https_context()
            tls.load_cert_chain(cert, key, password=key_password)
            listener, address = _bind_relay(enrolled, tls, endpoint=endpoint)
        except (OSError, ValueError):
            send.send(None)
            return
        send.send(address)
    with listener:
        listener.serve_forever()


def _login_worker(send, proxy, url, server_url, username, password):
    from etebase import Account, Client, etebase_python

    with send:
        # The URL is HTTP only between this SDK worker and its explicit local
        # proxy. The proxy checks the exact request target, verifies TLS to the
        # server and applies the user's own proxy settings upstream.
        for key in list(os.environ):
            if key.lower() in {"http_proxy", "https_proxy", "all_proxy", "no_proxy"}:
                del os.environ[key]
        os.environ["HTTP_PROXY"] = proxy
        # On Windows the SDK takes the system proxy's exception list when
        # NO_PROXY is empty, even with HTTP_PROXY set. A server on that list
        # would then be contacted without the relay, and so without TLS.
        os.environ["NO_PROXY"] = "relay-only.invalid"
        try:
            account = Account.login(Client("silentsuite-bridge", url), username, password)
            account.force_server_url(server_url)
            send.send(("ok", account.save(None)))
        except etebase_python.Error as exc:
            detail = sdk_error_detail(exc)
            # Do not let SDK URLs, relay capabilities, or arbitrary remote
            # error text escape the isolated worker.
            if detail in {_CERT_REQUIRED, _CERT_REJECTED}:
                send.send(("client_certificate", detail))
                return
            # Keep the kind of failure the user is shown: refused credentials,
            # an unreachable server, or a server that is not SilentSuite.
            if detail not in {
                "User not found", "Wrong password for user.", "Unauthorized", "NotFound",
                _MFA_REQUIRED_DETAIL, _MFA_UNAVAILABLE_DETAIL, _TEMPORARY_ERROR, "Server error",
            }:
                if detail.startswith(UNREACHABLE_PREFIXES):
                    detail = _TEMPORARY_ERROR
                elif is_not_silentsuite_reply(detail):
                    detail = "NotFound"
                else:
                    detail = "Sign-in failed"
            send.send(("error", detail))


def login_session(account_class, client_class, server_url, username, password, mfa=None):
    """Sign in and return the session to store.

    Raise ``MfaRequired`` when the account needs a 2FA code; call again with
    ``mfa=(method, code)``, where method is "totp" or "recovery".

    Every sign-in that can go through a local relay asks the server for a
    renewable session and returns a ``SignedInSession`` with its grant. A
    proxy the relay cannot use, a remote plain-http server, or a server
    without renewal gives a plain session: renewal is then off and the user
    signs in again as before.
    """
    relay = _relay(server_url)
    if relay is None and mfa is None and (
        not _is_sdk_account(account_class) or _plain_login_route(server_url) is None
    ):
        from etebase import etebase_python

        try:
            return account_class.login(client_class("silentsuite-bridge", server_url), username, password).save(None)
        except etebase_python.Error as exc:
            detail = sdk_error_detail(exc)
            if detail == _MFA_REQUIRED_DETAIL:
                # Refuse an insecure server before asking for a code it can't take.
                _mfa_server(server_url)
                raise MfaRequired() from exc
            if detail == _MFA_UNAVAILABLE_DETAIL:
                raise MfaError("mfa_unavailable") from exc
            if detail.startswith(UNREACHABLE_PREFIXES):
                # The SDK's transport suffix varies with the OS/TLS backend.
                # Only a verified alert from the fresh HTTPS connection is specific.
                suffix = detail.rpartition("): ")[2].lower()
                # etebase 0.32.1 can omit the cause entirely on a missing certificate.
                no_cause = (
                    detail.startswith("error sending request for url (")
                    and detail.endswith(")")
                    and "): " not in detail
                )
                if no_cause or any(
                    marker in suffix for marker in ("channel closed", "tls", "eof", "connection reset")
                ):
                    if alert := _probe_client_certificate(server_url):
                        raise ClientCertificateError(alert) from exc
            raise

    continuation = None
    grant = _GrantCapture(request=grant_route_ok(server_url))
    # Every login goes through a relay in this process: it adds
    # ``refreshable=true`` and takes the grant from the reply, and with a code
    # it posts the code when the server asks for it. The SDK runs in the
    # worker, so this relay never waits on a native call in its own process.
    scheme = urlsplit(server_url).scheme
    if mfa is None:
        server = _server_key(server_url, ("https", "http"))
    else:
        server = _mfa_server(server_url)
    tls = https_context() if scheme == "https" else None
    upstream_proxy = None
    if relay is not None:
        # An enrolled mTLS server is reached directly, as its sync requests are.
        with client_identity_files(_client_identity()) as (cert, key, key_password):
            tls.load_cert_chain(cert, key, password=key_password)
    elif mfa is None:
        upstream_proxy = _plain_login_route(server_url)[1]
    else:
        upstream_proxy = _upstream_proxy(scheme, server)
    if mfa is not None:
        continuation = _MfaContinuation(*mfa)
    listener, (relay_url, login_url) = _bind_relay(server, tls, continuation, upstream_proxy, grant=grant)
    threading.Thread(target=listener.serve_forever, daemon=True).start()
    proxy = urlunsplit(("http", urlsplit(relay_url).netloc, "", "", ""))
    try:
        process, pipe = _start_worker(_login_worker, proxy, login_url, server_url, username, password)
        try:
            result, session = _receive_worker(pipe, _TIMEOUT)
        finally:
            if continuation is not None:
                continuation.close()
            _stop_worker(process)
    finally:
        listener.shutdown()
        listener.server_close()
    if continuation is not None and continuation.error is not None:
        raise continuation.error
    if result == "client_certificate":
        raise ClientCertificateError(session)
    if result != "ok":
        if session == _MFA_REQUIRED_DETAIL:
            # Refuse an insecure server before asking for a code it can't take.
            _mfa_server(server_url)
            raise MfaRequired()
        if session == _MFA_UNAVAILABLE_DETAIL:
            raise MfaError("mfa_unavailable")
        if relay is None and mfa is None and grant.transport_failed and session == _TEMPORARY_ERROR:
            # As in a direct sign-in: a reset or closed connection can hide the
            # alert of a server that requires a client certificate.
            if alert := _probe_client_certificate(server_url):
                raise ClientCertificateError(alert)
        from etebase import etebase_python

        raise etebase_python.Error(session)
    if relay is not None:
        # This provenance marker is written only after real SDK login and stores
        # its original server independently of the mutable account URL setting.
        session = _SESSION_PREFIX + json.dumps([server_url, session], separators=(",", ":"))
    # Otherwise the same SDK session as a direct login: the worker restored the real URL.
    signed_in = SignedInSession(session)
    signed_in.refresh_token = grant.value
    return signed_in


def _is_sdk_account(account_class):
    """Whether ``account_class`` is the SDK's own Account.

    The relayed sign-in runs ``etebase.Account`` in the login worker, so it
    stands in for the caller's class only when that is the same class; any
    other class (a wrapper or a test double) keeps the direct sign-in.
    """
    try:
        import etebase
    except ImportError:
        return False
    # The SDK's Account is a class; a stand-in object replacing it is not.
    return account_class is etebase.Account and isinstance(account_class, type)


def _plain_login_route(server_url):
    """(server key, upstream proxy) for a relayed plain sign-in, or None to sign in directly.

    The relay reaches the server as the SDK would: directly, or through an
    http:// proxy with a CONNECT tunnel to an https server. Any other proxy
    setup keeps the direct SDK sign-in, without renewal.
    """
    server = _server_key(server_url, ("https", "http"))
    if server is None:
        return None
    try:
        return server, _upstream_proxy(urlsplit(server_url).scheme, server)
    except MfaError:
        return None


def restore(account_class, client_class, server_url, session, *, offline=False):
    # An opt-in storage key may seal the stored value; see session_key.
    session = session_key.unseal(session)
    if not session.startswith(_SESSION_PREFIX):
        # The native SDK uses the URL embedded in older blobs; never redirect
        # those blobs to a certificate-enrolled server on the basis of metadata.
        return account_class.restore(client_class("silentsuite-bridge", server_url), session, None)

    original_url, sdk_session = json.loads(session[len(_SESSION_PREFIX):])
    if not _server_key(original_url) or _server_key(original_url) != _server_key(server_url):
        raise ValueError("The Bridge mTLS session belongs to a different server; sign in again")
    if offline:
        # Computing an invitation fingerprint is a local SDK operation.
        return account_class.restore(client_class("silentsuite-bridge", original_url), sdk_session, None)
    relay = _relay(original_url)
    if relay is None:
        raise ValueError("The original Bridge mTLS server is no longer enrolled; sign in again")
    account = account_class.restore(client_class("silentsuite-bridge", original_url), sdk_session, None)
    account.force_server_url(relay[0])
    return account


def _reply_content_type(response):
    # getheader joins duplicate fields, which could look like one quoted value.
    values = response.headers.get_all("Content-Type", [])
    if len(values) == 1 and _CONTENT_TYPE.fullmatch(values[0]):
        return values[0]
    return None


def _bind_relay(server, tls, mfa=None, proxy=None, *, endpoint=None, grant=None):
    hostname, port, base_path = server
    capability = secrets.token_urlsafe(32)
    login_capability = secrets.token_urlsafe(32)
    authority_host = f"[{hostname}]" if ":" in hostname else hostname.encode("idna").decode("ascii")
    login_authority = f"{authority_host}:{port}" if port != 80 else authority_host
    # A code relay serves only the SDK in the login worker, which stops
    # reading after _SDK_TIMEOUT; waiting longer upstream only delays a reply
    # nobody takes.
    timeout = 120 if mfa is None else _SDK_TIMEOUT

    def _connect():
        if tls is None:
            return http.client.HTTPConnection(hostname, port, timeout=timeout)
        if proxy is None:
            return http.client.HTTPSConnection(hostname, port, context=tls, timeout=timeout)
        # CONNECT tunnel: the proxy sees only host and port; TLS is still
        # verified against the server's own name.
        proxy_host, proxy_port, proxy_headers = proxy
        connection = http.client.HTTPSConnection(proxy_host, proxy_port, context=tls, timeout=timeout)
        connection.set_tunnel(hostname, port, proxy_headers)
        return connection

    def _send(api_path, body, request_headers):
        """POST one msgpack request upstream and return status, headers and body."""
        headers = {name: request_headers[name] for name in ("Accept", "User-Agent") if name in request_headers}
        headers["Content-Type"] = "application/msgpack"
        connection = _connect()
        try:
            connection.request("POST", f"{base_path}/{api_path}", body, headers)
            response = connection.getresponse()
            payload = response.read(_MAX_MFA_REPLY + 1)
            if len(payload) > _MAX_MFA_REPLY:
                raise ValueError("2FA reply is too large")
            reply_headers = {
                "Content-Type": _reply_content_type(response),
                "Retry-After": response.getheader("Retry-After", ""),
            }
            return response.status, reply_headers, payload
        finally:
            connection.close()

    class RelayHandler(BaseHTTPRequestHandler):
        def setup(self):
            self.request.settimeout(_RELAY_IDLE_TIMEOUT)
            super().setup()

        def log_message(self, *_args):
            # The path is a capability and SDK requests carry account credentials.
            pass

        def _forward(self):
            try:
                request = urlsplit(self.path)
            except ValueError:
                self.send_error(400)
                return
            token, _, api_path = request.path[1:].partition("/")
            host = self.headers.get_all("Host")
            is_sync = (
                not request.scheme and not request.netloc
                and host == [f"127.0.0.1:{self.server.server_port}"]
                and secrets.compare_digest(token.encode(), capability.encode())
            )
            is_login = (
                request.scheme == "http" and request.netloc == login_authority
                and host == [login_authority]
                and secrets.compare_digest(token.encode(), login_capability.encode())
            )
            if (
                not (is_sync or is_login)
                or not api_path.startswith("api/v1/")
                or any(part in {".", ".."} or "/" in part or "\\" in part for part in map(unquote, api_path.split("/")))
            ):
                self.send_error(404)
                return
            self.connection.settimeout(_RELAY_REQUEST_TIMEOUT)

            lengths = self.headers.get_all("Content-Length", [])
            if self.headers.get("Transfer-Encoding") or len(lengths) > 1:
                self.send_error(400)
                return
            try:
                size = int(lengths[0]) if lengths else 0
            except ValueError:
                self.send_error(400)
                return
            if not 0 <= size <= _MAX_BODY:
                self.send_error(413)
                return

            path = f"{base_path}/{api_path}"
            query = request.query
            is_password_login = is_login and self.command == "POST" and api_path == _MFA_LOGIN_PATH
            if grant is not None and grant.request and is_password_login:
                # Ask for a renewable session; a server without renewal ignores it.
                query = f"{query}&refreshable=true" if query else "refreshable=true"
            if query:
                path += f"?{query}"
            headers = {name: self.headers[name] for name in _HEADERS if name in self.headers}
            upstream = _connect()
            try:
                body = self.rfile.read(size) if lengths else None
                if body is not None and len(body) != size:
                    self.send_error(400)
                    return
                upstream.request(self.command, path, body, headers)
                response = upstream.getresponse()
                if mfa is not None and is_login and response.status == 429:
                    # The SDK drops the HTTP status when the gateway replies without msgpack.
                    retry = response.getheader("Retry-After", "")
                    seconds = int(retry) if retry.isascii() and retry.isdigit() and len(retry) <= 9 else None
                    mfa.error = MfaError("mfa_too_many_attempts", seconds)
                reply = None
                if mfa is not None and is_password_login and response.status == 401:
                    challenge = response.read(_MAX_MFA_REPLY + 1)
                    upstream.close()
                    if len(challenge) <= _MAX_MFA_REPLY:
                        reply = mfa.finish(challenge, lambda target, data: _send(target, data, headers))
                    reply = reply or (401, _reply_content_type(response), challenge)
                elif grant is not None and is_password_login and response.status == 200:
                    body = response.read(_MAX_MFA_REPLY + 1)
                    upstream.close()
                    reply = (200, _reply_content_type(response), body)
                if grant is not None and reply is not None and reply[0] == 200 and len(reply[2]) <= _MAX_MFA_REPLY:
                    # The login reply, or the /mfa/verify/ reply that stands in for it.
                    reply = (200, reply[1], grant.take(reply[2]))
            except (OSError, ValueError, http.client.HTTPException) as exc:
                upstream.close()
                alert = _certificate_alert(exc)
                if grant is not None and is_login:
                    grant.transport_failed = True
                if alert or (grant is not None and is_login):
                    # A relayed sign-in reports an unreachable server as the
                    # SDK's own temporary error, not as relay details.
                    payload = msgpack.packb({"detail": alert or _TEMPORARY_ERROR}, use_bin_type=True)
                    self.send_response(502)
                    self.send_header("Content-Type", "application/msgpack")
                    self.send_header("Content-Length", str(len(payload)))
                    self.end_headers()
                    self.wfile.write(payload)
                else:
                    self.send_error(502, "Could not reach the mTLS server")
                return
            if reply is not None:
                status, content_type, payload = reply
                self.send_response(status)
                if content_type:
                    self.send_header("Content-Type", content_type)
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
                return
            try:
                self.send_response(response.status)
                if content_type := _reply_content_type(response):
                    self.send_header("Content-Type", content_type)
                if response.length is not None:
                    self.send_header("Content-Length", str(response.length))
                self.end_headers()
                while chunk := response.read(65536):
                    self.wfile.write(chunk)
            except (OSError, http.client.HTTPException):
                # The client sees a truncated response if the upstream closes early.
                self.close_connection = True
            finally:
                upstream.close()

        # Handler names are dispatched by BaseHTTPRequestHandler.
        do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = _forward  # noqa: N815

    if endpoint is None:
        listener = ThreadingHTTPServer(("127.0.0.1", 0), RelayHandler)
    else:
        listener = ThreadingHTTPServer(endpoint.getsockname(), RelayHandler, bind_and_activate=False)
        listener.socket.close()
        listener.socket = endpoint
        listener.server_name, listener.server_port = listener.server_address
        listener.server_activate()
    return listener, (
        f"http://127.0.0.1:{listener.server_port}/{capability}/",
        f"http://{login_authority}/{login_capability}/",
    )
