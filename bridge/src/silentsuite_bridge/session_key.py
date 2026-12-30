"""Storage key for saved account sessions and their refresh grants.

A stored session is sealed under a random key kept outside the data folder: the
operating system credential store, or an operator-provided key file on headless
installs. See docs/security/bridge-session-storage-key.md for the migration and
failure rules. A new desktop install starts with the switch on; with it off nothing
here touches the credential store.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import logging
import os
import sys
import threading

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from . import config

logger = logging.getLogger("silentsuite-bridge.session-key")

SETTING = "sessionKeyProtection"
KEY_FILE_ENV = "SILENTSUITE_SESSION_KEY_FILE"
SERVICE_PREFIX = "io.silentsuite.bridge.session.v1."
_ACCOUNT = "bridge"
_MARKER = "ssk1"
_AAD = b"SilentSuite.bridge-session.v1\0"
# What a sealed value holds. Bound into the seal, so a session moved into the grant
# field never opens there and is never sent to a server as a grant.
SESSION = "session"
GRANT = "grant"
_KEY_SIZE = 32
_UNAVAILABLE = (
    "Session key protection is on, but the credential store is unavailable; sessions stay in the older format"
)
_UNREADABLE = (
    "The settings file cannot be read, so the sign-in key setting is unknown; saved sessions keep their format"
)
_STILL_SEALED = "Session key protection is off, but saved sessions stay sealed until the credential store is available"

# With the switch off, signing out an older-format session never asks the credential store.
_LEFTOVER = "sign out of that account while session key protection is on and the same credential store is available"

_lock = threading.RLock()
_keys: dict[str, bytes] = {}
_unavailable = False


class SessionKeyError(Exception):
    """Fixed message safe for status and logs. Never includes a path, key or session."""


class SessionKeyLocked(SessionKeyError):  # noqa: N818
    def __init__(self):
        super().__init__("Unlock the operating system credential store")


class SessionKeyMissing(SessionKeyError):  # noqa: N818
    def __init__(self):
        super().__init__("The saved session cannot be opened on this computer; Sign in again")


def reset_cache() -> None:
    """Forget keys held in memory (tests)."""
    global _unavailable
    with _lock:
        _keys.clear()
        _unavailable = False


def _switch() -> bool | None:
    """The switch, or None when the settings cannot be read.

    Unreadable is not off: a typo in settings.json must never write sealed
    sessions back in the older format and delete their keys.
    """
    if os.environ.get(KEY_FILE_ENV):
        return True
    try:
        return config.read_settings_strict().get(SETTING) is True
    except (config.SettingsFileError, OSError):
        return None


def _desktop() -> bool:
    """Whether someone can unlock a credential store here. Servers and containers choose for themselves."""
    return sys.platform in ("darwin", "win32") or bool(os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY"))


def _seal_first_sign_in(session: str, creds_path: str, username: str) -> str | None:
    """Turn the switch on with the first sign-in of a new desktop install, or None to leave it off.

    Only without a credentials file, which every earlier sign-in leaves behind, and without a saved
    choice. The key is saved and read back first, so a store that does not work changes nothing.
    """
    if not _desktop() or os.path.exists(creds_path):
        return None
    try:
        if SETTING in config.read_settings_strict():
            return None
        sealed = seal(session, creds_path, username)
    except (SessionKeyError, config.SettingsFileError, OSError):
        reset_cache()  # The switch stays off, so the store's failure is nothing to report.
        return None
    try:
        config.save_settings({SETTING: True})
    except config.SettingsDurabilityError:
        pass  # Saved. If a power loss undoes it, the next start restores the older format.
    except (config.SettingsFileError, OSError):
        _delete(sealed.split(".")[1])
        return None
    return sealed


def enabled() -> bool:
    return _switch() is True


def status() -> str:
    """'off', 'on' or 'unavailable' (switch on, but the last key access failed)."""
    if not enabled():
        return "off"
    return "unavailable" if _unavailable else "on"


def is_sealed(session) -> bool:
    return isinstance(session, str) and session.startswith(_MARKER + ".")


def key_id(creds_path: str, username: str) -> str:
    # Stable per profile and account, so an interrupted migration reuses its key.
    material = os.path.abspath(creds_path).encode("utf-8") + b"\0" + username.encode("utf-8")
    return hashlib.sha256(material).hexdigest()[:32]


class _KeyFile:
    def __init__(self, path: str):
        self.path = os.path.realpath(path)
        data_dir = os.path.realpath(config.DATA_DIR)
        try:
            inside = os.path.commonpath([self.path, data_dir]) == data_dir
        except ValueError:  # Different Windows drives.
            inside = False
        if inside:
            # A copy of the data folder would carry the key with it.
            raise SessionKeyLocked()

    def get(self, _kid: str) -> bytes:
        try:
            with open(self.path, "rb") as stream:
                key = base64.b64decode(stream.read().strip(), validate=True)
        except (OSError, ValueError, binascii.Error):
            raise SessionKeyLocked() from None
        if len(key) != _KEY_SIZE:
            raise SessionKeyLocked()
        return key

    def create(self, kid: str) -> bytes:
        return self.get(kid)

    def delete(self, _kid: str) -> None:
        # The operator owns the file; one key serves every account.
        return None


class _Keychain:
    def __init__(self):
        from . import external_host_store

        try:
            self.backend = external_host_store._native_backend()
        except Exception:
            raise SessionKeyLocked() from None

    def _read(self, kid: str) -> bytes | None:
        try:
            value = self.backend.get_password(SERVICE_PREFIX + kid, _ACCOUNT)
        except Exception:
            raise SessionKeyLocked() from None
        if value is None:
            return None
        try:
            key = base64.b64decode(value, validate=True)
        except (ValueError, binascii.Error):
            raise SessionKeyMissing() from None
        if len(key) != _KEY_SIZE:
            raise SessionKeyMissing()
        return key

    def get(self, kid: str) -> bytes:
        key = self._read(kid)
        if key is None:
            raise SessionKeyMissing()
        return key

    def create(self, kid: str) -> bytes:
        key = self._read(kid)
        if key is not None:
            return key  # Adopt a key an interrupted migration already saved.
        key = os.urandom(_KEY_SIZE)
        try:
            self.backend.set_password(SERVICE_PREFIX + kid, _ACCOUNT, base64.b64encode(key).decode("ascii"))
        except Exception:
            raise SessionKeyLocked() from None
        if self._read(kid) != key:
            raise SessionKeyLocked()
        return key

    def delete(self, kid: str) -> None:
        if self._read(kid) is None:
            return
        try:
            self.backend.delete_password(SERVICE_PREFIX + kid, _ACCOUNT)
        except Exception:
            raise SessionKeyLocked() from None


def _store():
    path = os.environ.get(KEY_FILE_ENV)
    return _KeyFile(path) if path else _Keychain()


def _key(kid: str, *, create: bool, fresh: bool = False) -> bytes:
    """The account's key. ``create`` and ``fresh`` always ask the store.

    Another Bridge process can delete the key (sign-out) and create a new one
    (sign-in). A key only this process still remembers must not seal anything.
    """
    global _unavailable
    with _lock:
        if kid in _keys and not create and not fresh:
            return _keys[kid]
        try:
            store = _store()
            key = store.create(kid) if create else store.get(kid)
        except SessionKeyError as exc:
            if create or isinstance(exc, SessionKeyLocked):
                _unavailable = True
            raise
        # Cache only a key that was saved and read back.
        _keys[kid] = key
        _unavailable = False
        return key


def _aad(kid: str, kind: str) -> bytes:
    return _AAD + f"{kind}\0{kid}".encode("ascii")


def _open(key: bytes, kid: str, blob: bytes, kind: str) -> str:
    return AESGCM(key).decrypt(blob[:12], blob[12:], _aad(kid, kind)).decode("utf-8")


def _seal(key: bytes, kid: str, value: str, kind: str) -> str:
    nonce = os.urandom(12)
    blob = nonce + AESGCM(key).encrypt(nonce, value.encode("utf-8"), _aad(kid, kind))
    # Prove the stored value opens before anyone writes it.
    if _open(key, kid, blob, kind) != value:
        raise SessionKeyLocked()
    return ".".join((_MARKER, kid, base64.urlsafe_b64encode(blob).decode("ascii")))


def seal(session: str, creds_path: str, username: str) -> str:
    """Seal ``session`` under the account's key, creating the key if needed."""
    kid = key_id(creds_path, username)
    return _seal(_key(kid, create=True), kid, session, SESSION)


def seal_like(value, saved_session, kind: str = SESSION):
    """Give ``value`` the form of ``saved_session``: sealed under the same key, or unchanged.

    A renewal and a refresh grant follow the session they belong to, whatever
    the switch says now; only a sign-in or a start changes the form.
    """
    if not value or is_sealed(value) or not is_sealed(saved_session):
        return value
    unseal(saved_session)  # The key in memory is now the one that opens it.
    kid = saved_session.split(".")[1]
    return _seal(_key(kid, create=False), kid, value, kind)


def unseal(value: str, kind: str = SESSION) -> str:
    """Return the stored session or grant; a value without the marker is returned unchanged."""
    if not is_sealed(value):
        return value
    try:
        _, kid, encoded = value.split(".")
        if len(kid) != 32 or any(c not in "0123456789abcdef" for c in kid):
            raise ValueError
        blob = base64.urlsafe_b64decode(encoded.encode("ascii"))
    except (ValueError, binascii.Error):
        raise SessionKeyMissing() from None
    for fresh in (False, True):  # Again with the store's key: another process may have replaced it.
        try:
            return _open(_key(kid, create=False, fresh=fresh), kid, blob, kind)
        except (InvalidTag, ValueError):
            continue
    raise SessionKeyMissing()


def protect(session: str, creds_path: str, username: str, replaced=None) -> str:
    """Seal a new session when the switch is on or this is a new desktop install; else keep the older format.

    With unreadable settings it takes the form of the session it replaces.
    """
    if not session or is_sealed(session):
        return session
    want = _switch()
    if want is None:
        logger.warning(_UNREADABLE)
        want = is_sealed(replaced)
    if not want:
        first = None if replaced else _seal_first_sign_in(session, creds_path, username)
        return first or session
    try:
        return seal(session, creds_path, username)
    except SessionKeyError:
        logger.warning(_UNAVAILABLE)
        return session


def forget(creds_path: str, username: str, session=None) -> None:
    """Delete an account's key after its credentials entry is gone. Never raises."""
    if not is_sealed(session) and not enabled():
        return
    _delete(session.split(".")[1] if is_sealed(session) else key_id(creds_path, username))


def _delete(kid: str) -> None:
    with _lock:
        _keys.pop(kid, None)
        try:
            _store().delete(kid)
        except SessionKeyError:
            logger.warning("Could not delete the session key; %s", _LEFTOVER)


def _sessions(creds):
    """(username, saved session) of every account that has one."""
    found = ((user, creds.get_etebase(user)) for user in creds.list_users())
    return [(user, session) for user, session in found if isinstance(session, str) and session]


def migrate(creds) -> None:
    """Bring every stored session in line with the switch (see the design note).

    Keys are saved and read back before ``creds.save()`` writes any sealed entry;
    keys of entries turned back to the older format are deleted only after it,
    and kept when its folder sync failed.
    Raises an ``OSError`` when another process holds the renewal lock or changed
    an account; nothing is written then.
    """
    from .radicale.creds import CREDENTIALS_LOCK
    from .session_renewal import renewal_lock

    want = _switch()
    if want is None:
        logger.warning(_UNREADABLE)
        return
    if all(is_sealed(session) == want for _, session in _sessions(creds)):
        return
    # A renewal in another process compares the saved session with the one it read.
    # Rewriting it meanwhile would discard the renewed session, after the server
    # already replaced the old one.
    with renewal_lock(creds.filename), CREDENTIALS_LOCK:
        creds.load()
        changed = warned = False
        retired = []
        for username, session in _sessions(creds):
            entry = creds.content["users"][username]
            if is_sealed(session) == want:
                continue
            grant = creds.get_refresh_token(username)
            try:
                if want:
                    converted = seal(session, creds.filename, username)
                    grant = seal_like(grant, converted, GRANT)
                else:
                    converted = unseal(session)
                    grant = unseal(grant, GRANT)
            except SessionKeyError:
                if not warned:
                    warned = True
                    logger.warning(_UNAVAILABLE if want else _STILL_SEALED)
                continue
            # Same sign-in in another form: connected calendars stay bound to it.
            entry["sessionBinding"] = creds.session_binding(username)
            entry["storedSession"] = converted
            if grant:
                entry["refreshToken"] = grant
            if not want:
                retired.append(session.split(".")[1])
            changed = True
        if not changed:
            return
        if not creds.save():
            # A power loss could bring back the sealed entries, which need their keys.
            if retired:
                logger.warning("The session key is kept because the saved change is not confirmed; %s", _LEFTOVER)
            return
        # Still under the renewal lock, so no sign-in elsewhere can adopt a key about to go.
        for kid in retired:
            _delete(kid)
