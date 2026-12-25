"""Renew an expired sync session with the refresh grant saved at sign-in.

A server that supports renewal returns a single-use ``refreshToken`` next to
the session token when the sign-in asked for one. After the server refuses
the session token with HTTP 401, Bridge exchanges the grant for a new token
and grant, writes both to the saved account and re-sends the refused request
once. Anything else (no grant, refused grant, another account, signed out)
keeps today's path: the dashboard asks the user to sign in again.

Invariants (see also the server README, "Session renewal"):
- Only a 401 to a ``Token`` request renews. The SDK reports server errors as
  text without the status, so its refusal text is only a hint; the 401 is
  confirmed with one ``whoami`` request carrying the refused token. A session
  with no grant to renew with skips that request and keeps today's refusal.
- Renewal requests take the sign-in's route: the user's proxy and NO_PROXY
  settings, or the local relay of a certificate-enrolled server.
- One renewal at a time per profile, across threads and processes, under a
  lock file next to credentials.json. Sign-in and sign-out take the same lock
  when they write or clear the saved session, so a late renewal can never
  overwrite or bring back their result.
- The new pair is written only if the saved session and grant are still the
  ones this renewal read (compare-and-swap). Otherwise the new server session
  is logged out and never stored.
- Renewal is not a new sign-in: ``reportGeneration`` and the session binding
  stay the same, so sync reports and connected-calendar bindings survive it.
- Tokens and grants never reach logs or error text.
"""

from __future__ import annotations

import base64
import contextlib
import http.client
import json
import logging
import os
import threading
import time
from urllib.parse import urlsplit

import msgpack

from . import config, etebase_transport, scheduler_busy, session_key
from .privacy_logging import bounded_exception_class
from .tls import https_context

logger = logging.getLogger("silentsuite-bridge.renewal")

_AUTH_API = "/api/v1/authentication/"
_TIMEOUT = 15
_LOGOUT_TIMEOUT = 5
# How long a sign-out waits for the server before it reports a pending retry.
LOGOUT_WAIT = _LOGOUT_TIMEOUT + 1
_RETRY_EVERY = 3600
# An unconfirmed server sign-out is retried for 7 days, then its saved credential is
# deleted unconfirmed (owner decision; the server's own expiry may be later).
_PENDING_FOR = 7 * 24 * 3600
_LOCK_WAIT = 45
_MAX_REPLY = 64 * 1024


class _GrantRejected(Exception):
    """The server did not renew; ``clear`` says the grant itself is dead (HTTP 401)."""

    def __init__(self, clear):
        super().__init__("session renewal refused")
        self.clear = clear


# --- The saved SDK session ----------------------------------------------------


def _b64decode(text):
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def _sdk_blob(stored):
    """(SDK blob, function that puts a new blob back in the Bridge wrapper)."""
    stored = session_key.unseal(stored)
    prefix = etebase_transport._SESSION_PREFIX
    if stored.startswith(prefix):
        original_url, blob = json.loads(stored[len(prefix):])
        return blob, lambda new: prefix + json.dumps([original_url, new], separators=(",", ":"))
    return stored, lambda new: new


def _open(blob):
    outer = msgpack.unpackb(_b64decode(blob), raw=False)
    plain = scheduler_busy.xchacha_open(scheduler_busy.STORAGE_KEY, outer["encryptedData"], bytes([outer["version"]]))
    return outer, msgpack.unpackb(plain, raw=False)


def session_token(stored):
    """The session token inside a saved session, or None."""
    try:
        token = _open(_sdk_blob(stored)[0])[1].get("authToken")
    except Exception:  # noqa: BLE001 - an unreadable session simply cannot be renewed
        return None
    return token if isinstance(token, str) else None


def with_session_token(stored, token):
    """The same saved session with ``authToken`` replaced (keys, user and server unchanged)."""
    blob, wrap = _sdk_blob(stored)
    outer, data = _open(blob)
    if not isinstance(data.get("authToken"), str):
        raise ValueError("Saved session has no token")
    data["authToken"] = token
    version = outer["version"]
    outer["encryptedData"] = scheduler_busy.xchacha_seal(
        scheduler_busy.STORAGE_KEY, msgpack.packb(data, use_bin_type=True), bytes([version]),
    )
    packed = base64.urlsafe_b64encode(msgpack.packb(outer, use_bin_type=True)).rstrip(b"=").decode("ascii")
    return wrap(packed)


def _session_origin(server_url, stored):
    """(server, relayed): where this session's requests go, before any proxy or relay port."""
    stored = session_key.unseal(stored)
    prefix = etebase_transport._SESSION_PREFIX
    if stored.startswith(prefix):
        return json.loads(stored[len(prefix):])[0], True
    base = _open(stored)[1].get("serverUrl")
    return (base if isinstance(base, str) else server_url), False


def _origin_route(server, relayed):
    if relayed:
        relay = etebase_transport._relay(server)
        if relay is None:
            raise ConnectionError("The Bridge mTLS server is no longer enrolled")
        return relay[0], None
    route = etebase_transport._plain_login_route(server)
    if route is None:
        # A proxy setup the relay cannot use: never bypass it with a direct connection.
        raise ConnectionError("The configured proxy cannot carry Bridge session renewal")
    return server, route[1]


def _session_route(server_url, stored):
    """(API base, upstream proxy or None) for this session's renewal requests.

    The same route as the sign-in: a certificate-enrolled server through its
    local relay (which holds the client certificate), any other server directly
    or through the user's proxy, as the login relay reaches it.
    """
    return _origin_route(*_session_origin(server_url, stored))


# --- Authentication requests ---------------------------------------------------


def _auth_call(route, method, path, authorization, timeout):
    base, proxy = route
    url = urlsplit(base)
    if url.scheme not in ("https", "http") or not url.hostname or url.username or url.password or url.query:
        raise ValueError("Unexpected session endpoint")
    if authorization.startswith("Refresh ") and not etebase_transport.grant_route_ok(base):
        # The grant never crosses a network in clear text (see grant_route_ok).
        raise ValueError("Unexpected session endpoint")
    if url.scheme == "https" and proxy is not None:
        # CONNECT tunnel, as the login relay uses: the proxy sees only host and
        # port, and TLS is still verified against the server's own name.
        proxy_host, proxy_port, proxy_headers = proxy
        conn = http.client.HTTPSConnection(proxy_host, proxy_port, timeout=timeout, context=https_context())
        conn.set_tunnel(url.hostname, url.port, proxy_headers)
    elif url.scheme == "https":
        conn = http.client.HTTPSConnection(url.hostname, url.port, timeout=timeout, context=https_context())
    elif proxy is None:
        conn = http.client.HTTPConnection(url.hostname, url.port, timeout=timeout)
    else:
        raise ValueError("Unexpected session route")
    headers = {"Authorization": authorization, "Accept": "application/msgpack"}
    try:
        # No redirects are followed: the credential goes to this origin only.
        conn.request(method, url.path.rstrip("/") + _AUTH_API + path, headers=headers)
        with conn.getresponse() as response:
            return response.status, response.read(_MAX_REPLY + 1)
    finally:
        conn.close()


def _token_refused(route, token):
    """Confirm at the HTTP layer that the server answers this token with 401.

    An unreachable server or a 5xx is a temporary failure (ConnectionError),
    never a confirmation either way.
    """
    try:
        status, _ = _auth_call(route, "GET", "whoami/", f"Token {token}", _TIMEOUT)
    except (OSError, http.client.HTTPException) as exc:
        raise ConnectionError("Could not confirm the session refusal") from exc
    if status >= 500:
        raise ConnectionError(f"Could not confirm the session refusal (HTTP {status})")
    return status == 401


def _refresh(route, grant):
    status, body = _auth_call(route, "POST", "refresh_session/", f"Refresh {grant}", _TIMEOUT)
    if status >= 500:
        # Keep the grant; the caller reports a temporary failure.
        raise ConnectionError(f"Session renewal failed (HTTP {status})")
    if status != 200:
        raise _GrantRejected(clear=status == 401)
    try:
        data = msgpack.unpackb(body, raw=False) if len(body) <= _MAX_REPLY else None
    except (ValueError, msgpack.UnpackException):
        data = None
    token = data.get("token") if isinstance(data, dict) else None
    new_grant = data.get("refreshToken") if isinstance(data, dict) else None
    if not (isinstance(token, str) and token and isinstance(new_grant, str) and new_grant):
        raise ConnectionError("Unexpected session renewal reply")
    return token, new_grant


def _logout(route, authorization):
    """One logout request: "ended" (2xx), "credential_rejected" (401) or None (unconfirmed).

    A 401 means only that the credential this Bridge held no longer works; it is
    never reported as a revocation. A 401 from a proxy or auth gateway in front
    of a self-hosted server reads the same (accepted).
    """
    try:
        status, _ = _auth_call(route, "POST", "logout/", authorization, _LOGOUT_TIMEOUT)
    except Exception:  # noqa: BLE001 - never log credentials or details
        logger.warning("Could not confirm a Bridge session sign-out on the server")
        return None
    if 200 <= status < 300:
        return "ended"
    if status == 401:
        return "credential_rejected"
    logger.warning("Could not confirm a Bridge session sign-out on the server (HTTP %s)", status)
    return None


def pending_logout(server_url, stored, grant, *, now=None):
    """What a later server logout of this signed-out session needs, or None if nothing can be ended.

    Only the origin and one credential: the grant where it may travel (so a
    copied grant dies too, even after the token expired), else the token.
    Never the saved session, which holds the account keys. An unreadable
    session gives None and never blocks the local sign-out.
    """
    if not isinstance(stored, str):
        return None
    grant = grant if isinstance(grant, str) and grant else None
    try:
        # All of it guarded: a malformed session or URL must never block the local sign-out.
        server, relayed = _session_origin(server_url, stored)
        if not isinstance(server, str):
            return None
        token = session_token(stored)
        grant = session_key.unseal(grant, session_key.GRANT) if grant is not None else None
        if grant is not None and (relayed or etebase_transport.grant_route_ok(server)):
            authorization = f"Refresh {grant}"
        elif token:
            # Remote plain http never carries the grant; the token logout still ends the session.
            authorization = f"Token {token}"
        else:
            return None
    except Exception:  # noqa: BLE001
        logger.warning("Could not read a signed-out Bridge session")
        return None
    now = time.time() if now is None else now
    return {"server": server, "relay": relayed, "authorization": authorization, "until": int(now) + _PENDING_FOR}


def _valid_pending(record, now):
    return (
        isinstance(record, dict)
        and isinstance(record.get("server"), str)
        and isinstance(record.get("relay"), bool)
        and isinstance(record.get("authorization"), str)
        and record["authorization"].startswith(("Refresh ", "Token "))
        and type(record.get("until")) is int
        # Further ahead than a new record can be: the clock moved back, or not ours.
        and record["until"] <= now + _PENDING_FOR
    )


def _attempt(record):
    try:
        route = _origin_route(record["server"], record["relay"])
    except Exception:  # noqa: BLE001
        logger.warning("Could not confirm a Bridge session sign-out on the server")
        return None
    return _logout(route, record["authorization"])


def _drop_pending(creds_path, keys):
    """Remove these saved sign-outs only; one another process already removed is fine."""
    from .radicale.creds import CREDENTIALS_LOCK, Credentials

    with CREDENTIALS_LOCK:
        creds = Credentials(creds_path)
        present = [key for key in keys if key in creds.pending_logouts()]
        if present:
            for key in present:
                creds.remove_pending_logout(key)
            creds.save()


def logout_on_server(server_url, stored, grant, *, pending=None, creds_path=None):
    """Server logout of a signed-out session: the thread (``outcome`` set once answered), or None.

    ``pending`` is ``(id, record)`` from ``pending_logout``, already saved in
    ``creds_path``. Its attempt runs in a daemon thread: the caller waits at
    most ``LOGOUT_WAIT``, a stalled attempt never holds a CLI process open, and
    the retry loop owns the rest. An answer, even a late one, removes that
    record and no other. Without it, a best-effort attempt in a non-daemon
    thread, so a CLI process still sends it before exiting.
    """
    record = pending[1] if pending is not None else pending_logout(server_url, stored, grant)
    if record is None:
        return None

    def run():
        outcome = _attempt(record)
        if pending is not None and outcome is not None:
            try:
                _drop_pending(_creds_path(creds_path), [pending[0]])
            except Exception as exc:  # noqa: BLE001 - the next retry pass gets the same answer
                logger.warning("Could not clear a finished server sign-out (%s)", bounded_exception_class(exc))
                # The record is still on disk: report it as pending, not as done.
                outcome = None
        # Published only once the record is gone (or there is none to keep).
        thread.outcome = outcome

    thread = threading.Thread(target=run, name="silentsuite-server-logout", daemon=pending is not None)
    thread.outcome = None
    thread.start()
    return thread


def retry_pending_logouts(creds_path=None, *, clock=time.time):
    """One pass over the saved unconfirmed sign-outs, read fresh (a CLI sign-out's too).

    Expired or malformed records are dropped before any request; every other
    record still inside its 7 days when its turn comes gets one attempt, and an
    answer removes it. A failing record never stops the others.
    """
    from .radicale.creds import CREDENTIALS_LOCK, Credentials

    path = _creds_path(creds_path)
    with CREDENTIALS_LOCK:
        pending = Credentials(path).pending_logouts()
    now = clock()
    valid = {key: record for key, record in pending.items() if _valid_pending(record, now)}
    live = {key: record for key, record in valid.items() if record["until"] > now}
    if len(live) < len(pending):
        try:
            _drop_pending(path, pending.keys() - live.keys())
            if len(valid) < len(pending):
                logger.warning("Dropped %d invalid saved server sign-outs", len(pending) - len(valid))
        except Exception as exc:  # noqa: BLE001 - the next pass drops them; the others are still due
            logger.warning("Could not drop old saved server sign-outs (%s)", bounded_exception_class(exc))
    done = []
    for key, record in live.items():
        try:
            # Read the time again: a stalled earlier request can outlast this record's cutoff.
            if record["until"] <= clock() or _attempt(record) is not None:
                done.append(key)
        except Exception as exc:  # noqa: BLE001
            logger.warning("Server sign-out retry failed (%s)", bounded_exception_class(exc))
    if done:
        _drop_pending(path, done)


def start_logout_retries(creds_path=None):
    """Retry unconfirmed server sign-outs now, then hourly, until the returned event is set."""
    stop = threading.Event()

    def loop():
        while not stop.is_set():
            try:
                retry_pending_logouts(creds_path)
            except Exception as exc:  # noqa: BLE001 - a failed pass (busy or unreadable file) waits for the next
                logger.warning("Server sign-out retry failed (%s)", bounded_exception_class(exc))
            stop.wait(_RETRY_EVERY)

    threading.Thread(target=loop, name="silentsuite-server-logout-retry", daemon=True).start()
    return stop


# --- Renewal ------------------------------------------------------------------


def _creds_path(creds_path):
    return creds_path if isinstance(creds_path, str) else config.CREDS_FILE


@contextlib.contextmanager
def renewal_lock(creds_path=None):
    """Serialize renewals, sign-ins and sign-outs that write a saved session.

    A separate lock file: the commit goes through ``Credentials.save``, which
    takes the credentials file lock itself. Callers must not hold
    CREDENTIALS_LOCK while waiting here (lock order: this file, then
    CREDENTIALS_LOCK, then the credentials file lock).
    """
    path = _creds_path(creds_path)
    os.makedirs(os.path.dirname(path) or ".", mode=0o700, exist_ok=True)
    with config.exclusive_profile_file_lock(
        path + ".renewal", ConnectionError("Bridge session renewal is busy; retry shortly"), timeout=_LOCK_WAIT,
    ):
        yield


def optional_renewal_lock(creds_path):
    """The renewal lock for a credentials file; nothing for an in-memory store."""
    return renewal_lock(creds_path) if isinstance(creds_path, str) else contextlib.nullcontext()


def _saved(username, server_url, path):
    """(credentials, saved session, grant) of this account on this server, or a None session."""
    from .local_cache import cache_server_identity
    from .radicale.creds import CREDENTIALS_LOCK, Credentials

    with CREDENTIALS_LOCK:
        creds = Credentials(path)
        stored = creds.get_etebase(username)
        if stored is None or cache_server_identity(creds.get_server_url(username)) != cache_server_identity(server_url):
            # Signed out, removed, or another server: never adopt or renew.
            return creds, None, None
        return creds, stored, creds.get_refresh_token(username)


def renew(username, server_url, failed_token, *, binding=None, creds_path=None):
    """Return the saved session to use after ``failed_token`` got HTTP 401, or None.

    None means the existing sign-in-again path. Network errors, timeouts and
    5xx from the renewal request propagate as ConnectionError and keep the grant.
    ``binding`` is the caller's ``session_binding``: a different saved token is
    adopted only while it still matches.
    """
    from .radicale.creds import CredentialsConflictError

    path = _creds_path(creds_path)

    def read():
        return _saved(username, server_url, path)

    with renewal_lock(path):
        creds, stored, grant = read()
        if stored is None:
            return None
        if session_token(stored) != failed_token:
            # Adopt another holder's renewal only. A new sign-in changes the
            # binding; the caller's request must not be re-sent under it
            # (the same check as the cached session in etesync_cache).
            if binding is not None and creds.session_binding(username) == binding:
                return stored
            return None
        if not grant:
            return None
        route = _session_route(server_url, stored)
        if not etebase_transport.grant_route_ok(route[0]):
            # Remote plain http: no renewal, the user signs in again.
            return None
        try:
            token, new_grant = _refresh(route, session_key.unseal(grant, session_key.GRANT))
        except _GrantRejected as rejected:
            if rejected.clear:
                creds, current, current_grant = read()
                if current == stored and current_grant == grant:
                    creds.update_session(username, stored, None)
                    with contextlib.suppress(CredentialsConflictError):
                        creds.save()
            return None
        renewed = with_session_token(stored, token)
        creds, current, current_grant = read()
        if current == stored and current_grant == grant:
            creds.update_session(username, renewed, new_grant)
            try:
                # Other save errors propagate: the file may already hold the
                # new pair, so that session must not be logged out.
                creds.save()
                # As saved, so a cached account still matches the file.
                return creds.get_etebase(username)
            except CredentialsConflictError:
                pass
        # The saved account changed meanwhile: the new server session belongs
        # to nobody, so end it instead of storing it.
        _logout(route, f"Token {token}")
        return None


def _sdk_error():
    from etebase import etebase_python

    return etebase_python.Error


class RenewingAccount:
    """An SDK account that renews its session after a 401 and re-sends that request once.

    Managers obtained from it (``get_*_manager``) are rebuilt from the current
    SDK account, so a call made after a renewal uses the new token.
    """

    # The SDK call that ends the session never renews it.
    _NO_RENEWAL = frozenset({"logout"})

    def __init__(self, account, username, server_url, stored_session, *, session_binding, creds_path=None,
                 on_renewed=None):
        self._account = account
        self._username = username
        self._server_url = server_url
        self._stored = stored_session
        # The sign-in this account belongs to; renewals keep it, a new sign-in does not.
        self._binding = session_binding
        self._creds_path = creds_path
        self._on_renewed = on_renewed
        self._lock = threading.RLock()

    @property
    def stored_session(self):
        return self._stored

    def adopt(self, stored):
        """Switch to a saved session that renewed this one (same account and server)."""
        with self._lock:
            if stored == self._stored:
                return
            self._account = etebase_transport.restore(_sdk_account(), _sdk_client(), self._server_url, stored)
            self._stored = stored
            if self._on_renewed is not None:
                self._on_renewed(stored)

    def renew_after_401(self, failed_token):
        """Renew after a confirmed HTTP 401 for ``failed_token``; True when a retry may follow."""
        with self._lock:
            if session_token(self._stored) != failed_token:
                # This object already moved on; retry with its current session.
                return True
            stored = renew(
                self._username, self._server_url, failed_token, binding=self._binding, creds_path=self._creds_path,
            )
            if stored is None:
                return False
            self.adopt(stored)
            return True

    def _renew_after_sdk_error(self, error, used):
        from .local_cache import is_session_refused

        if not is_session_refused(error):
            return False
        if used != self._stored:
            return True
        token = session_token(used)
        if token is None:
            return False
        _, stored, grant = _saved(self._username, self._server_url, _creds_path(self._creds_path))
        if stored is None or (stored == used and not grant):
            # Nothing to renew with or adopt: the refusal stands, without a
            # network request, and the user is asked to sign in again.
            return False
        # A failure to confirm is temporary (ConnectionError) and keeps the grant.
        if not _token_refused(_session_route(self._server_url, used), token):
            # Not a 401 to this token (for example the same text on another status).
            return False
        return self.renew_after_401(token)

    def _call(self, build, name, args, kwargs):
        used = self._stored
        try:
            return getattr(build(self._account), name)(*args, **kwargs)
        except _sdk_error() as error:
            if name in self._NO_RENEWAL or not self._renew_after_sdk_error(error, used):
                raise
        return getattr(build(self._account), name)(*args, **kwargs)

    def __getattr__(self, name):
        return _member(self, lambda account: account, name)


class _Manager:
    """A manager of the owner's current SDK account, built once per account."""

    def __init__(self, owner, build):
        self._owner = owner
        self._build_from = build
        self._cached = (None, None)
        self._lock = threading.Lock()

    def _build(self, account):
        with self._lock:
            built_for, target = self._cached
            if built_for is not account:
                target = self._build_from(account)
                self._cached = (account, target)
            return target

    def __getattr__(self, name):
        return _member(self._owner, self._build, name)


def _member(owner, build, name):
    value = getattr(build(owner._account), name)
    if not callable(value):
        return value
    if name.startswith("get_") and name.endswith("_manager"):
        return lambda *args, **kwargs: _Manager(owner, lambda account: getattr(build(account), name)(*args, **kwargs))
    return lambda *args, **kwargs: owner._call(build, name, args, kwargs)


def _sdk_account():
    from etebase import Account

    return Account


def _sdk_client():
    from etebase import Client

    return Client


def token_request(account, send, endpoint_of=None):
    """Send one raw ``Token`` request; after its HTTP 401, renew and re-send it once.

    ``send(endpoint)`` raises ``scheduler_busy._Refused`` for an unexpected
    status. A second 401 is raised to the caller's existing refusal path.
    """
    endpoint_of = endpoint_of or scheduler_busy.session_endpoint
    endpoint = endpoint_of(account)
    try:
        return send(endpoint)
    except scheduler_busy._Refused as refused:
        if refused.status != 401 or not isinstance(account, RenewingAccount):
            raise
        if not account.renew_after_401(endpoint[1]):
            raise
    return send(endpoint_of(account))
