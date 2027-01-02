"""Backup files in the user's Google Drive.

The permission is drive.file: it reaches only files that this client made. The worker exchanges the code from the
browser itself, so the client secret and the permission exist in no other process. Every address is fixed here,
and every request goes through the same guarded HTTPS function as those to a WebDAV server.
"""

import hashlib
import json
import os
import re
import stat
from time import monotonic, sleep
from urllib.parse import urlencode

from django.conf import settings

from etebase_server.hosted_caldav.keys import KeyUnavailable
from etebase_server.hosted_caldav.parsing.external_dav_parse import _retry_after

from .webdav import _BLOCK, BASE_SECONDS, BYTES_PER_SECOND, CloudError, _accept, request

SCOPE = "https://www.googleapis.com/auth/drive.file"
TOKEN_HOST = "oauth2.googleapis.com"
DRIVE_HOST = "www.googleapis.com"
FILES = "/drive/v3/files"
UPLOAD = "/upload/drive/v3/files"
FOLDER_NAME = "SilentSuite Backups"
PIECE = 8 << 20  # Google wants a multiple of 256 KiB.
# Interruptions of an upload without any progress in between, before the run gives up.
INTERRUPTIONS = 4
PAUSE_SECONDS = 2
_ANSWER_MAX = 64 << 10
_ID = re.compile(r"[A-Za-z0-9_-]{1,128}")
_REASONS = {
    "storageQuotaExceeded": "full", "activeItemCreationLimitExceeded": "full",
    "rateLimitExceeded": "unreachable", "userRateLimitExceeded": "unreachable", "dailyLimitExceeded": "unreachable",
}


def client_secret():
    """Like the keyring, a file that only the worker can read."""
    try:
        with open(settings.ETEBASE_CLOUD_BACKUP_GOOGLE_CLIENT_SECRET_FILE, "rb") as stream:
            info = os.fstat(stream.fileno())
            secret = stream.read(1024).decode("ascii").strip()
    except (OSError, ValueError):
        raise KeyUnavailable from None
    if not stat.S_ISREG(info.st_mode) or info.st_mode & 0o077 or not re.fullmatch(r"[\x21-\x7e]+", secret):
        raise KeyUnavailable
    return secret


def _open(host, method, path, headers, body=None, guard=None):
    deadline = monotonic() + BASE_SECONDS + len(body or b"") / BYTES_PER_SECOND
    return request(host, method, path, headers, body, deadline, guard=guard)


def _post_form(path, fields):
    headers = {"Content-Type": "application/x-www-form-urlencoded"}
    return _open(TOKEN_HOST, "POST", path, headers, urlencode(fields).encode())


def _json(response):
    try:
        answer = json.loads(response.read(_ANSWER_MAX))
    except (ValueError, RecursionError):
        answer = None
    return answer if isinstance(answer, dict) else {}


def _check(response, *statuses):
    """Like _accept. Google also answers 403 when the storage is full and when there are too many requests."""
    if response.status == 403:
        try:
            reason = _json(response)["error"]["errors"][0]["reason"]
        except (KeyError, IndexError, TypeError):
            reason = None
        code = _REASONS.get(reason, "forbidden") if isinstance(reason, str) else "forbidden"
        raise CloudError(code, _retry_after(response.getheader("Retry-After")))
    _accept(response, *statuses)


def revoke(token):
    """End the permission this token stands for, with every other token the same Google account gave our project."""
    with _post_form("/revoke", {"token": token}) as response:
        # 400: the permission has already ended.
        _accept(response, 200, 400)


class GoogleDrive:
    """The backup files in one folder. Every method raises CloudError and nothing else for remote failures.

    `guard` is called before every request and raises when this job must not send anything more.
    """

    def __init__(self, client, secret, refresh_token, folder_id, guard):
        self._client = client
        self._secret = secret
        self.refresh_token = refresh_token
        self.folder_id = folder_id
        self.guard = guard
        self._access_token = None  # Lives about an hour, and only here.
        self.scopes = set()

    # The permission

    def _token(self, refused, **fields):
        self.guard()
        fields = {"client_id": self._client["clientId"], "client_secret": self._secret, **fields}
        with _post_form("/token", fields) as response:
            answer = _json(response)
            if response.status == 200 and isinstance(answer.get("access_token"), str):
                self._access_token = answer["access_token"]
                return answer
            if response.status in (200, 408, 429) or response.status >= 500:
                raise CloudError("unreachable", _retry_after(response.getheader("Retry-After")))
            if answer.get("error") == "invalid_grant":
                raise CloudError(refused)
            if answer.get("error") == "admin_policy_enforced":
                raise CloudError("forbidden")
            raise CloudError("internal")  # Usually a wrong setting of the operator. A later try can work.

    def exchange(self, code, verifier):
        """Turn the code from the browser into the permission. Works once, within minutes."""
        answer = self._token(
            "expired", grant_type="authorization_code", code=code, code_verifier=verifier,
            redirect_uri=self._client["redirectUri"],
        )
        token, scopes = answer.get("refresh_token"), answer.get("scope")
        self.refresh_token = token if isinstance(token, str) else None
        self.scopes = set(scopes.split()) if isinstance(scopes, str) else set()

    @property
    def revocable(self):
        """After exchange(): the token that ends the permission. Without a refresh token the other one does."""
        return self.refresh_token or self._access_token

    def account_digest(self):
        """Tells whether two permissions are for the same Google account, without keeping who that is."""
        answer = self._call("GET", "/drive/v3/about?fields=user(permissionId)")
        try:
            account = answer["user"]["permissionId"]
        except (KeyError, TypeError):
            account = None
        if not isinstance(account, str) or not account:
            raise CloudError("internal")
        return hashlib.sha256(f"gdrive\n{account}".encode()).hexdigest()

    # Files

    def _call(self, method, path, data=None, headers=None, *, accept=(200,), result=_json):
        """One request. Returns `result` of the response."""
        headers, body = dict(headers or {}), None
        if data is not None:
            headers["Content-Type"] = "application/json; charset=UTF-8"
            body = json.dumps(data).encode()
        for last in (False, True):
            if self._access_token is None:
                self._token("unauthorized", grant_type="refresh_token", refresh_token=self.refresh_token)
            self.guard()
            headers["Authorization"] = "Bearer " + self._access_token
            with _open(DRIVE_HOST, method, path, headers, body, self.guard) as response:
                if response.status != 401 or last:
                    _check(response, *accept)
                    return result(response)
            # An access token can end before its time. Whether a new one is given shows if the permission still is.
            self._access_token = None

    def _path(self, file_id):
        if not _ID.fullmatch(file_id or ""):
            raise ValueError("Not a file id")
        return f"{FILES}/{file_id}"

    def _look(self, file_id, fields):
        """The file's metadata, or None if it is gone or in the trash."""
        path = f"{self._path(file_id)}?fields=trashed,{fields}"
        status, answer = self._call("GET", path, accept=(200, 404), result=lambda r: (r.status, _json(r)))
        return None if status == 404 or answer.get("trashed") is not False else answer

    def new_id(self):
        """An id for a file or folder that we are going to make. Known first, nothing we make can get lost."""
        try:
            [new] = self._call("GET", f"{FILES}/generateIds?count=1&space=drive&fields=ids")["ids"]
            self._path(new)
        except (KeyError, TypeError, ValueError):
            raise CloudError("internal") from None
        return new

    def has_folder(self):
        return bool(self.folder_id) and self._look(self.folder_id, "id") is not None

    def make_folder(self):
        """Create the folder with the id `folder_id`, in the user's top folder."""
        self._path(self.folder_id)
        data = {"id": self.folder_id, "name": FOLDER_NAME, "mimeType": "application/vnd.google-apps.folder"}
        self._call("POST", f"{FILES}?fields=id", data, accept=(200, 409))

    def put(self, file_id, name, stream):
        """Upload a seekable binary file from its start, in pieces that can be sent again."""
        size = stream.seek(0, 2)
        for last in (False, True):
            session = self._start(file_id, name, size)
            if session is None:
                return
            try:
                return self._send(session, stream, size)
            except CloudError as error:
                # Any other refusal means, in Google's words, that the upload has to start again.
                if last or error.code in ("unreachable", "full"):
                    raise

    def _start(self, file_id, name, size):
        """Returns the path to upload to, or None if an earlier upload is complete after all."""
        self._path(file_id)
        status, address = self._call(
            "POST", f"{UPLOAD}?uploadType=resumable",
            {"id": file_id, "name": name, "parents": [self.folder_id], "mimeType": "application/octet-stream"},
            {"X-Upload-Content-Type": "application/octet-stream", "X-Upload-Content-Length": str(size)},
            accept=(200, 409), result=lambda r: (r.status, r.getheader("Location", "")),
        )
        if status == 409:
            return None
        prefix = f"https://{DRIVE_HOST}"
        # A backup never goes to a host or place that only an answer names.
        if not re.fullmatch(re.escape(prefix + UPLOAD) + r"\?[\x21-\x7e]+", address):
            raise CloudError("internal")
        return address[len(prefix):]

    def _send(self, session, stream, size):
        offset = failures = 0
        lost = False
        while offset < size:
            if lost:
                sleep(PAUSE_SECONDS * failures)
                piece, span = b"", "*"  # Only asks how much has arrived.
            else:
                stream.seek(offset)
                piece = stream.read(PIECE)
                span = f"{offset}-{offset + len(piece) - 1}"
            try:
                arrived = self._send_piece(session, piece, f"bytes {span}/{size}", size)
            except CloudError as error:
                if error.code != "unreachable" or failures == INTERRUPTIONS:
                    raise
                failures += 1
                lost = True
                continue
            if arrived > offset:
                failures = 0
            elif not lost:
                failures += 1
                if failures > INTERRUPTIONS:
                    raise CloudError("unreachable")
            offset, lost = arrived, False

    def _send_piece(self, session, piece, span, size):
        """Returns how many bytes of the file Google has."""
        self.guard()
        # The address itself is the right to upload, so there is no token here that could end on the way.
        with _open(DRIVE_HOST, "PUT", session, {"Content-Range": span}, piece, self.guard) as response:
            if response.status != 308:
                _check(response, 200, 201)
                return size
            arrived = re.fullmatch(r"bytes=0-([0-9]{1,15})", response.getheader("Range", ""))
            return min(int(arrived[1]) + 1, size) if arrived else 0

    def matches(self, file_id, size, sha256, stream):
        """Compare the file with the size and checksum that Google computed. Nothing is downloaded."""
        stored = self._look(file_id, "size,sha256Checksum,md5Checksum")
        if stored is None or stored.get("size") != str(size):
            return False
        if stored.get("sha256Checksum"):
            return stored["sha256Checksum"] == sha256
        # Google gives the SHA-256 "if available".
        stream.seek(0)
        digest = hashlib.md5(usedforsecurity=False)
        while block := stream.read(_BLOCK):
            digest.update(block)
        return stored.get("md5Checksum") == digest.hexdigest()

    def size(self, file_id):
        """The size of the file, or None if it is gone or in the trash."""
        stored = self._look(file_id, "size")
        size = str(stored.get("size", "")) if stored else ""
        return int(size) if re.fullmatch(r"[0-9]{1,15}", size) else None

    def delete(self, file_id):
        """Delete the file, without the trash. One that is already gone counts as deleted."""
        self._call("DELETE", self._path(file_id), accept=(200, 204, 404))
