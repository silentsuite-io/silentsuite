"""Credential storage for SilentSuite Bridge.

Stores Etebase session tokens and server URLs in a JSON file.
Credentials are created during the browser-based auth flow.

Forked and adapted from etesync-dav (AGPL-3.0).
"""

import hashlib
import json
import logging
import os
import re
import secrets
import tempfile
import threading
from copy import deepcopy
from functools import wraps

from .. import config, session_key

logger = logging.getLogger("silentsuite-bridge.creds")
CREDENTIALS_LOCK = threading.RLock()
REPORT_GENERATION = re.compile(r"[0-9a-f]{32}")


class CredentialsConflictError(OSError):
    """Another writer changed the same account."""


class InvalidCredentialsError(OSError):
    """The credentials file cannot be read as a credential document."""


def credentials_locked(function):
    @wraps(function)
    def locked(*args, **kwargs):
        with CREDENTIALS_LOCK:
            return function(*args, **kwargs)

    return locked


def _pending_logouts(content):
    section = content.get("pendingServerLogout")
    return dict(section) if isinstance(section, dict) else {}


class Credentials:
    """JSON-based credential store for Etebase sessions."""

    def __init__(self, filename=None):
        self.filename = os.path.abspath(filename or config.CREDS_FILE)
        self._identity = None
        self.valid = True
        self.content = {"users": {}}
        self._baseline = deepcopy(self.content)
        self.load()

    @staticmethod
    def _file_identity(stat):
        return stat.st_dev, stat.st_ino, stat.st_mtime_ns, stat.st_size

    def _read(self):
        try:
            with open(self.filename, encoding="utf-8") as stream:
                identity = self._file_identity(os.fstat(stream.fileno()))
                content = json.load(stream)
        except FileNotFoundError:
            return {"users": {}}, None
        except ValueError:
            raise InvalidCredentialsError("Invalid bridge credentials file") from None

        users = content.get("users", {}) if isinstance(content, dict) else None
        pending = content.get("pendingCacheCleanup", []) if isinstance(content, dict) else None
        if (
            not isinstance(users, dict)
            or not all(isinstance(entry, dict) for entry in users.values())
            or not isinstance(pending, list)
            or not all(isinstance(user, str) for user in pending)
        ):
            raise InvalidCredentialsError("Invalid bridge credentials file")
        return content, identity

    def _set_snapshot(self, content, identity):
        self.valid = True
        self.content = content
        self._baseline = deepcopy(content)
        self._identity = identity

    def load(self):
        """Reload after an atomic replacement or removal."""
        try:
            identity = self._file_identity(os.stat(self.filename))
        except FileNotFoundError:
            identity = None
        if identity != self._identity:
            try:
                self._set_snapshot(*self._read())
            except InvalidCredentialsError:
                logger.warning("Invalid bridge credentials file; accounts are unavailable")
                self._set_snapshot({"users": {}}, identity)
                self.valid = False

    def save(self):
        """Merge independent account changes and refuse stale same-account writes.

        Returns False when the new file is in place but its folder sync failed,
        so a power loss could still bring back the previous file.
        """
        directory = os.path.dirname(self.filename)
        os.makedirs(directory, mode=0o700, exist_ok=True)
        with config.exclusive_profile_file_lock(
            self.filename, CredentialsConflictError("Bridge credentials are busy; retry the operation")
        ):
            current, _ = self._read()
            self._merge_accounts(current)
            synced = self._write(current, directory)
            self._set_snapshot(current, self._file_identity(os.stat(self.filename)))
        return synced

    def _merge_accounts(self, current):
        before = self._baseline.get("users", {})
        edited = self.content.get("users", {})
        existing = current.setdefault("users", {})
        before_pending = set(self._baseline.get("pendingCacheCleanup", []))
        edited_pending = set(self.list_cache_cleanups())
        existing_pending = current.get("pendingCacheCleanup", [])
        touched = dict.fromkeys((*edited, *before, *self.list_cache_cleanups(), *before_pending))
        for username in touched:
            dirty = before.get(username) != edited.get(username)
            cleanup_changed = (username in before_pending) != (username in edited_pending)
            if not (dirty or cleanup_changed):
                continue
            if (
                before.get(username) != existing.get(username)
                or (username in before_pending) != (username in existing_pending)
            ):
                raise CredentialsConflictError("Bridge account changed in another process; retry the operation")
            if dirty:
                if username in edited:
                    existing[username] = edited[username]
                else:
                    existing.pop(username, None)
            if cleanup_changed:
                if username in edited_pending:
                    existing_pending.append(username)
                else:
                    existing_pending.remove(username)
                current["pendingCacheCleanup"] = existing_pending
        before_logouts, edited_logouts = _pending_logouts(self._baseline), _pending_logouts(self.content)
        if before_logouts != edited_logouts:
            # Saved sign-outs are only added (new random id) or removed, never
            # edited, so ids merge without conflicts. Each holds one server
            # credential of a signed-out session (session_renewal.pending_logout).
            merged = _pending_logouts(current)
            for key in before_logouts.keys() - edited_logouts.keys():
                merged.pop(key, None)
            for key in edited_logouts.keys() - before_logouts.keys():
                merged[key] = edited_logouts[key]
            if merged:
                current["pendingServerLogout"] = merged
            else:
                current.pop("pendingServerLogout", None)

    def _write(self, content, directory):
        fd, tmp_path = tempfile.mkstemp(dir=directory or ".", suffix=".tmp")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                json.dump(content, f)
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp_path, self.filename)
        except BaseException:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
            raise
        try:
            config._fsync_directory(directory)
        except OSError:
            # The replacement is already visible, so callers must see it as
            # committed even if the filesystem cannot confirm durability.
            logger.warning("Could not sync the credentials directory")
            return False
        return True  # Also where folders cannot be synced (Windows): nothing failed.

    def get_server_url(self, username):
        """Resolve the account's endpoint, including credentials from older versions."""
        user = self.content.get("users", {}).get(username, {})
        server_url = user.get("serverUrl")
        return config.ETEBASE_STARTUP_SERVER_URL if server_url is None else server_url

    def get_etebase(self, username):
        """Get stored Etebase session for a user, as saved (see session_key.unseal)."""
        users = self.content.get("users", {})
        if username not in users:
            return None

        return users[username].get("storedSession", None)

    def set_etebase(self, username, stored_session, server_url=None, refresh_token=None):
        """Store the session of a new sign-in and its refresh grant, if the server gave one."""
        if server_url is None:
            server_url = config.ETEBASE_SERVER_URL

        users = self.content.setdefault("users", {})
        if username not in users:
            users[username] = {}
        users[username]["storedSession"] = session_key.protect(
            stored_session, self.filename, username, replaced=users[username].get("storedSession"),
        )
        users[username]["serverUrl"] = server_url
        users[username]["reportGeneration"] = secrets.token_hex(16)
        # A new sign-in is a new binding; a renewal (update_session) keeps it.
        users[username].pop("sessionBinding", None)
        self._set_refresh_token(users[username], refresh_token)

    def get_refresh_token(self, username):
        """The refresh grant saved with the user's session, as saved (see session_key.unseal), or None."""
        value = self.content.get("users", {}).get(username, {}).get("refreshToken")
        return value if isinstance(value, str) and value else None

    def update_session(self, username, stored_session, refresh_token):
        """Replace a renewed session and its grant; keep reportGeneration and the binding.

        Renewal rotates the token of the same server session, so reports and
        connected-calendar bindings of this sign-in stay valid.
        """
        user = self.content["users"][username]
        user["sessionBinding"] = self.session_binding(username)
        user["storedSession"] = session_key.seal_like(stored_session, user["storedSession"])
        self._set_refresh_token(user, refresh_token)

    def session_binding(self, username):
        """Identity of the user's sign-in that survives session renewal.

        Before the first renewal it is the hash of the saved session, as
        bindings written by earlier versions expect.
        """
        user = self.content.get("users", {}).get(username, {})
        binding = user.get("sessionBinding")
        if isinstance(binding, str):
            return binding
        stored = user.get("storedSession")
        return hashlib.sha256(stored.encode()).hexdigest() if isinstance(stored, str) else None

    @staticmethod
    def _set_refresh_token(user, refresh_token):
        if refresh_token:
            user["refreshToken"] = session_key.seal_like(refresh_token, user["storedSession"], session_key.GRANT)
        else:
            user.pop("refreshToken", None)

    def report_generation(self, username):
        value = self.content.get("users", {}).get(username, {}).get("reportGeneration")
        if isinstance(value, str) and REPORT_GENERATION.fullmatch(value):
            return value
        return None

    def initialize_report_generation(self, username):
        """Give a legacy credential slot a durable reporting identity."""
        if self.get_etebase(username) and self.report_generation(username) is None:
            self.content["users"][username]["reportGeneration"] = secrets.token_hex(16)
            self.save()
        return self.report_generation(username)

    def get_password_hash(self, username):
        """Get the locally stored password hash for CalDAV auth."""
        users = self.content.get("users", {})
        if username not in users:
            return None

        return users[username].get("passwordHash", None)

    def set_password_hash(self, username, password_hash):
        """Store the password hash for CalDAV auth."""
        users = self.content.setdefault("users", {})
        if username not in users:
            users[username] = {}
        users[username]["passwordHash"] = password_hash

    def get_password_salt(self, username):
        """Get the password salt for PBKDF2 auth."""
        users = self.content.get("users", {})
        if username not in users:
            return None

        return users[username].get("passwordSalt", None)

    def set_password_salt(self, username, salt_hex):
        """Store the password salt for PBKDF2 auth."""
        users = self.content.setdefault("users", {})
        if username not in users:
            users[username] = {}
        users[username]["passwordSalt"] = salt_hex

    def has_dedicated_dav_password(self, username):
        """Recognize accounts that use a bridge-generated DAV password."""
        return self.content.get("users", {}).get(username, {}).get("dedicatedDavPassword") is True

    def set_dav_password(self, username, salt_hex, password_hash):
        """Replace the local password verifier without retaining the old one."""
        self.set_password_salt(username, salt_hex)
        self.set_password_hash(username, password_hash)
        self.content["users"][username]["dedicatedDavPassword"] = True

    def delete(self, username):
        """Remove a user's credentials."""
        users = self.content.get("users", {})
        users.pop(username, None)

    def mark_cache_cleanup(self, username):
        """Persist cache deletion intent independently of account credentials."""
        pending = self.content.setdefault("pendingCacheCleanup", [])
        if username not in pending:
            pending.append(username)

    def clear_cache_cleanup(self, username):
        """Clear a completed cache deletion intent."""
        pending = self.content.get("pendingCacheCleanup", [])
        self.content["pendingCacheCleanup"] = [
            candidate for candidate in pending if candidate != username
        ]

    def list_cache_cleanups(self):
        """List accounts whose local cache still requires deletion."""
        return list(self.content.get("pendingCacheCleanup", []))

    def add_pending_logout(self, record):
        """Keep an unconfirmed server sign-out for the retry loop; returns its id."""
        key = secrets.token_hex(16)
        self.content["pendingServerLogout"] = {**_pending_logouts(self.content), key: record}
        return key

    def remove_pending_logout(self, key):
        logouts = _pending_logouts(self.content)
        logouts.pop(key, None)
        self.content["pendingServerLogout"] = logouts

    def pending_logouts(self):
        """Saved unconfirmed server sign-outs by id (records unchecked)."""
        return _pending_logouts(self.content)

    def list_users(self):
        """List all stored usernames."""
        return list(self.content.get("users", {}).keys())
