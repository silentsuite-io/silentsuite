"""Backups to Google Drive, against a local server that follows Google's documented rules. Nothing goes to Google."""

import base64
import hashlib
import json
import secrets
from datetime import timedelta
from http.server import BaseHTTPRequestHandler
from io import BytesIO
from threading import Thread
from urllib.parse import parse_qs, urlsplit

import pytest
from django.core.management import call_command
from django.core.management.base import CommandError
from django.db import connection
from django.db.migrations.executor import MigrationExecutor
from django.utils import timezone

from etebase_server.fastapi.test_list_limits import _add_collection, _add_item, _uid
from etebase_server.hosted_caldav.keys import read_keyring
from etebase_server.hosted_caldav.parsing.external_dav_parse import ProviderError

from . import gdrive, owner, sealing, test_owner, test_worker, webdav, worker
from .conftest import _Server
from .management.commands import cloud_backup_worker
from .models import BackupConfig, BackupFile, BackupUser, PendingRevoke
from .webdav import CloudError

pytestmark = pytest.mark.django_db(transaction=True)
enabled = test_owner.enabled
client = test_owner.client
account = test_owner.account
user_factory = test_owner.user_factory
user_salt = test_owner.user_salt
signing_key = test_owner.signing_key
login_pubkey = test_owner.login_pubkey
encryption_pubkey = test_owner.encryption_pubkey
private_logs = test_owner.private_logs

CLIENT_ID = "synthetic-client-id"
CLIENT_SECRET = "synthetic-client-secret"
REDIRECT = "https://app.example.org/google-drive-callback"


class FakeGoogle:
    """The token server and Drive. Short names stand for the kinds of requests in `requests`."""

    def __init__(self):
        self.requests, self.seen = [], []  # Names, and (host, path, headers) for each.
        self.codes, self.grants, self.access = {}, {}, {}  # Code, refresh token and access token to what they mean.
        self.files, self.sessions = {}, {}
        self.answers = {}  # Name to a function that answers instead. It returns True to go on as usual.
        self.secrets = {CLIENT_SECRET}
        self.revoked = []  # Google accounts, in order.

    def new(self, kind):
        value = f"{kind}-{secrets.token_hex(12)}"
        self.secrets.add(value)
        return value

    def consent(self, who="private-google-user", scope=gdrive.SCOPE, offline=True):
        """What the browser gets when somebody agrees: the target to connect."""
        code, verifier = self.new("code"), self.new("verifier") + "v" * 20
        challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest())
        self.codes[code] = {"who": who, "scope": scope, "offline": offline, "challenge": challenge}
        return {"kind": "gdrive", "code": code, "codeVerifier": verifier}

    def fail(self, name, status, reason=None, times=None, **headers):
        """Refuse requests of this kind, always or only some times."""
        left = [times]

        def reply(handler, _):
            if left[0] is not None:
                if left[0] == 0:
                    return True
                left[0] -= 1
            error = reason if name in ("token", "revoke") else {"code": status, "errors": [{"reason": reason}]}
            handler.reply(status, {"error": error}, headers)

        self.answers[name] = reply

    def during(self, name, action):
        """Run something once while Google holds a request of this kind. It is then answered as usual."""
        def reply(*_):
            del self.answers[name]
            try:
                action()
            finally:
                connection.close()  # This is a thread of the test server.
            return True
        self.answers[name] = reply

    def end(self, who):
        """Every permission this Google account gave to the project ends, as after a revocation."""
        self.grants = {token: owner for token, owner in self.grants.items() if owner != who}
        self.access = {token: owner for token, owner in self.access.items() if owner != who}

    def content(self, name=None):
        return {i: f for i, f in self.files.items() if f["type"] != "folder" and name in (None, f["name"])}

    @property
    def folders(self):
        return [i for i, f in self.files.items() if f["type"] == "folder" and f["name"] == "SilentSuite Backups"]


class _Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def reply(self, status, answer=None, headers=None):
        data = b"" if answer is None else json.dumps(answer).encode()
        self.send_response(status)
        self.send_header("Content-Length", str(len(data)))
        for name, value in (headers or {}).items():
            self.send_header(name.replace("_", "-"), value)
        self.end_headers()
        self.wfile.write(data)

    def name(self, path):
        if self.command == "PUT":
            return "ask" if self.headers["Content-Range"].startswith("bytes */") else "piece"
        if path.startswith(gdrive.FILES + "/") and not path.endswith("/generateIds"):
            return {"GET": "look", "DELETE": "delete"}[self.command]
        return {
            ("POST", "/token"): "token", ("POST", "/revoke"): "revoke", ("GET", "/drive/v3/about"): "about",
            ("GET", gdrive.FILES + "/generateIds"): "id", ("POST", gdrive.FILES): "folder",
            ("POST", gdrive.UPLOAD): "start",
        }[self.command, path]

    def _serve(self):
        google = self.server.google
        parts = urlsplit(self.path)
        body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        name = self.name(parts.path)
        host = gdrive.TOKEN_HOST if name in ("token", "revoke") else gdrive.DRIVE_HOST
        assert self.headers["X-Host"] == host
        google.requests.append(name)
        google.seen.append((host, self.path, dict(self.headers)))
        if name in google.answers and not google.answers[name](self, body):
            return
        query = {key: values[0] for key, values in parse_qs(parts.query).items()}
        if name in ("token", "revoke"):
            return getattr(self, name)(google, {key: values[0] for key, values in parse_qs(body.decode()).items()})
        if name in ("piece", "ask"):
            return self.piece(google, google.sessions.get(query["upload_id"]), body)
        who = google.access.get(self.headers["Authorization"].removeprefix("Bearer "))
        if who is None:
            return self.reply(401, {"error": {"code": 401, "errors": [{"reason": "authError"}]}})
        if name == "about":
            assert query == {"fields": "user(permissionId)"}  # Never an address or a name.
            return self.reply(200, {"user": {"permissionId": "id-of-" + who}})
        if name == "id":
            return self.reply(200, {"ids": [google.new("file")]})
        if name in ("folder", "start"):
            return self.create(google, who, name, json.loads(body))
        file_id = parts.path.rpartition("/")[2]
        file = google.files.get(file_id)
        if file is None or file["who"] != who:
            return self.reply(404, {"error": {"code": 404, "errors": [{"reason": "notFound"}]}})
        if name == "delete":
            del google.files[file_id]
            return self.reply(204)
        fields = {
            "id": file_id, "size": str(len(file["data"])), "sha256Checksum": hashlib.sha256(file["data"]).hexdigest(),
            "md5Checksum": hashlib.md5(file["data"]).hexdigest(), **file.get("says", {}),
            "trashed": file["trashed"] or any(google.files[p]["trashed"] for p in file["parents"] if p in google.files),
        }
        asked = query["fields"].split(",")
        return self.reply(200, {key: value for key, value in fields.items() if key in asked and value is not None})

    def token(self, google, form):
        if (form["client_id"], form["client_secret"]) != (CLIENT_ID, CLIENT_SECRET):
            return self.reply(401, {"error": "invalid_client"})
        if form["grant_type"] == "refresh_token":
            who = google.grants.get(form["refresh_token"])
            if who is None:
                return self.reply(400, {"error": "invalid_grant", "error_description": "private"})
            answer = {"scope": gdrive.SCOPE}
        else:
            assert form["grant_type"] == "authorization_code" and form["redirect_uri"] == REDIRECT
            code = google.codes.pop(form["code"], None)  # Works once.
            challenge = base64.urlsafe_b64encode(hashlib.sha256(form["code_verifier"].encode()).digest())
            if code is None or code["challenge"] != challenge:
                return self.reply(400, {"error": "invalid_grant"})
            who, answer = code["who"], {"scope": code["scope"]}
            if code["offline"]:
                answer["refresh_token"] = google.new("refresh")
                google.grants[answer["refresh_token"]] = who
        answer["access_token"] = google.new("access")
        google.access[answer["access_token"]] = who
        self.reply(200, {**answer, "expires_in": 3599, "token_type": "Bearer"})

    def revoke(self, google, form):
        who = google.grants.get(form["token"]) or google.access.get(form["token"])
        if who is None:
            return self.reply(400, {"error": "invalid_token"})
        google.end(who)
        google.revoked.append(who)
        self.reply(200, {})

    def create(self, google, who, name, data):
        if data["id"] in google.files:
            return self.reply(409)
        file = {
            "who": who, "name": data["name"], "parents": data.get("parents", []), "trashed": False, "data": b"",
            "type": "folder" if data["mimeType"].endswith(".folder") else "file",
        }
        if name == "folder":
            assert file["type"] == "folder" and not file["parents"]
            google.files[data["id"]] = file
            return self.reply(200, {"id": data["id"]})
        assert file["type"] == "file"
        if not all(parent in google.files for parent in file["parents"]):
            return self.reply(404)
        upload = google.new("upload")
        google.sessions[upload] = {"id": data["id"], "file": file, "data": b""}
        size = int(self.headers["X-Upload-Content-Length"])
        google.sessions[upload]["size"] = size
        address = f"https://{gdrive.DRIVE_HOST}{gdrive.UPLOAD}?uploadType=resumable&upload_id={upload}"
        self.reply(200, headers={"Location": address})

    def piece(self, google, session, body):
        assert "Authorization" not in self.headers
        if session is None:
            return self.reply(404)
        if body:
            start, end = self.headers["Content-Range"].removeprefix("bytes ").partition("/")[0].split("-")
            assert int(start) == len(session["data"]) and int(end) == int(start) + len(body) - 1
            session["data"] += body
        assert self.headers["Content-Range"].endswith(f"/{session['size']}")
        if len(session["data"]) == session["size"]:
            google.files[session["id"]] = {**session["file"], "data": session["data"]}
            return self.reply(200, {"id": session["id"]})
        got = len(session["data"])
        self.reply(308, headers={"Range": f"bytes=0-{got - 1}"} if got else {})

    do_GET = do_POST = do_PUT = do_DELETE = _serve  # noqa: N815


@pytest.fixture
def google(monkeypatch, caplog):
    fake = FakeGoogle()
    monkeypatch.setattr(gdrive, "PAUSE_SECONDS", 0)
    with _Server(("127.0.0.1", 0), _Handler) as server:
        server.google = fake
        port = server.server_address[1]

        # Everything else about the guarded request stays: only the place it connects to is another one.
        def nearby(host, method, path, headers, body, deadline, guard):
            headers = {**headers, "X-Host": host}
            return webdav.request(
                "127.0.0.1", method, path, headers, body, deadline, port=port, tls=False, allow_private=True,
                guard=guard,
            )

        monkeypatch.setattr(gdrive, "request", nearby)
        thread = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        thread.start()
        try:
            yield fake
        finally:
            server.shutdown()
            thread.join()
    assert not any(value in record.getMessage() for record in caplog.get_records("call") for value in fake.secrets)
    # At rest there is no readable token, code or Google account.
    for model in (BackupConfig, BackupFile, PendingRevoke):
        for row in model.objects.values():
            tokens = [value for value in fake.secrets if not value.startswith("file-")]
            text = " ".join(str(bytes(v) if isinstance(v, (bytes, memoryview)) else v) for v in row.values())
            assert not any(word in text for word in [*tokens, "google-user", "id-of-"])


@pytest.fixture
def configured(enabled, tmp_path):
    secret = tmp_path / "google-secret"
    secret.write_text(CLIENT_SECRET + "\n")
    secret.chmod(0o600)
    enabled.ETEBASE_CLOUD_BACKUP_GOOGLE_CLIENT_ID = CLIENT_ID
    enabled.ETEBASE_CLOUD_BACKUP_GOOGLE_REDIRECT_URI = REDIRECT
    enabled.ETEBASE_CLOUD_BACKUP_GOOGLE_CLIENT_SECRET_FILE = str(secret)
    return enabled


class Drive:
    """An account that backs up to the fake Google Drive."""

    def __init__(self, google, account):
        self.google, self.account = google, account
        self.collection = _add_collection(account.user)

    def put(self, target, **options):
        digest = owner.proof_digest(owner.GoogleTarget(**target))
        proof = self.account.proof(test_owner.TARGET, target=digest)
        return self.account.send("PUT", body={**proof, "target": target, **options})

    def connect(self, who="private-google-user", scope=gdrive.SCOPE, offline=True, **options):
        assert self.put(self.google.consent(who, scope, offline), **options).status_code == 204

    def step(self):
        """Do this account's next job, as if its time had come. Returns the requests it sent."""
        mine = BackupConfig.objects.filter(pk=self.account.user.pk)
        BackupConfig.objects.exclude(pk=self.account.user.pk).update(next_run_at=timezone.now() + timedelta(days=1))
        mine.update(next_run_at=timezone.now())
        ticket = worker.claim()
        assert ticket and ticket.google
        return self.watch(lambda: worker.process(ticket))

    def watch(self, action):
        before = len(self.google.requests)
        action()
        return self.google.requests[before:]

    def backup(self):
        _add_item(self.collection, _uid("item"))
        return self.step()

    @property
    def row(self):
        return self.account.row

    @property
    def outcome(self):
        return self.row.state, self.row.error

    @property
    def ids(self):
        return list(self.row.files.filter(state="verified").order_by("pk").values_list("remote_id", flat=True))


@pytest.fixture
def drive(google, configured, account):
    return Drive(google, account)


CHECK = ["token", "about", "id", "folder"]
UPLOAD = ["look", "id", "start", "piece", "look"]


@pytest.fixture
def connected(drive):
    drive.connect(keep=2)
    assert drive.step() == CHECK
    assert drive.outcome == ("active", "")
    return drive


def revoke_all(google):
    """Let the worker give back what is due. Returns the requests."""
    before = len(google.requests)
    while worker.revoke_next():
        pass
    return google.requests[before:]


def opened(row, configured):
    ring = read_keyring(configured.ETEBASE_CLOUD_BACKUP_KEYRING)
    return sealing.open_sealed(ring, row.key_version, row.pk, row.generation, row.sealed)


# When it is offered


def test_needs_all_settings(account, configured, google, tmp_path):
    drive = Drive(google, account)
    answer = account.view()
    assert answer["kinds"] == ["webdav", "gdrive"]
    assert answer["google"] == {"clientId": CLIENT_ID, "redirectUri": REDIRECT}
    for name in ("CLIENT_ID", "REDIRECT_URI"):
        setting = "ETEBASE_CLOUD_BACKUP_GOOGLE_" + name
        value = getattr(configured, setting)
        setattr(configured, setting, "")
        assert account.view()["kinds"] == ["webdav"] and account.view()["google"] is None
        test_owner.refused(drive.put(google.consent()), 400, "unsupported_kind")
        setattr(configured, setting, value)
    assert not BackupConfig.objects.exists()

    # The secret is only for the worker. The server neither needs it nor notices that it is missing.
    secret = tmp_path / "google-secret"
    secret.chmod(0o644)
    for path in (str(secret), str(tmp_path / "missing"), ""):
        configured.ETEBASE_CLOUD_BACKUP_GOOGLE_CLIENT_SECRET_FILE = path
        with pytest.raises(CommandError) as caught:
            call_command("cloud_backup_worker", once=True)
        assert str(caught.value) == "Cannot load the Google client secret."
    assert account.view()["google"]
    drive.connect()
    assert not google.requests


def test_off_by_default(account, settings):
    assert not settings.ETEBASE_CLOUD_BACKUP_GOOGLE_CLIENT_ID and not settings.ETEBASE_CLOUD_BACKUP_GOOGLE_REDIRECT_URI
    assert not settings.ETEBASE_CLOUD_BACKUP_GOOGLE_CLIENT_SECRET_FILE
    assert account.view()["kinds"] == ["webdav"] and account.view()["google"] is None


def test_the_signed_digest_matches_the_shared_vectors():
    vectors = [v for v in json.loads(test_owner.VECTORS.read_text())["vectors"] if v["target"]["kind"] == "gdrive"]
    assert len(vectors) >= 2
    for vector in vectors:
        assert owner.proof_digest(owner.GoogleTarget(**vector["target"])).hex() == vector["sha256"], vector["name"]


def test_targets_that_are_refused(drive, google):
    good = google.consent()
    for change in ({"code": ""}, {"code": "with space"}, {"code": "x" * 513}, {"codeVerifier": "short"},
                   {"codeVerifier": "ü" * 50}, {"codeVerifier": "v" * 129}):
        test_owner.refused(drive.put({**good, **change}), 400, "invalid")
    proof = drive.account.proof(test_owner.TARGET, target=owner.proof_digest(owner.GoogleTarget(**good)))
    # A code that somebody else got is not the one that the password signed.
    other = {**good, "code": google.consent("attacker")["code"]}
    test_owner.refused(drive.account.send("PUT", body={**proof, "target": other}), 400, "wrong_target")
    for change in ({"code": 1}, {"extra": "x"}, {"refreshToken": "x"}):
        reply = drive.account.send("PUT", body={**proof, "target": {**good, **change}})
        test_owner.refused(reply, 400, "invalid_request")
    assert not BackupConfig.objects.exists() and not BackupUser.objects.exists()


def test_all_requests_go_through_the_guard(monkeypatch):
    asked = []

    def private(host):
        asked.append(host)
        raise ProviderError("unsupported")

    monkeypatch.setattr(webdav, "_resolve", private)
    monkeypatch.setattr(webdav.socket, "create_connection", lambda *args, **options: pytest.fail("Connected"))
    drive = gdrive.GoogleDrive({"clientId": "", "redirectUri": ""}, "", "token", "folder", lambda: None)
    with pytest.raises(CloudError) as caught:
        gdrive.revoke("token")
    assert caught.value.code == "private_address"
    with pytest.raises(CloudError):
        drive.size("file")
    drive._access_token = "token"
    for call in (lambda: drive.size("file"), lambda: drive._send("/upload", BytesIO(b"data"), 4)):
        with pytest.raises(CloudError):
            call()
    assert asked == ["oauth2.googleapis.com"] * 2 + ["www.googleapis.com"] * 2


# The check and ordinary runs


def test_check_exchanges_the_code_and_makes_our_folder(drive, google, configured):
    target = google.consent()
    assert drive.put(target).status_code == 204
    row = drive.row
    assert (row.kind, row.host, row.target_digest, row.state) == ("gdrive", "Google Drive", "", "checking")
    assert opened(row, configured) == target
    assert drive.step() == CHECK
    row = drive.row
    [refresh] = google.grants
    assert opened(row, configured) == {"kind": "gdrive", "refreshToken": refresh}
    assert google.folders == [row.folder_id] and len(row.target_digest) == 64 and row.checked
    config = drive.account.view()["config"]
    assert (config["kind"], config["host"], config["state"], config["fileCount"]) == (
        "gdrive", "Google Drive", "active", 0
    )

    assert drive.step() == ["token", *UPLOAD]
    [(file_id, stored)] = google.content().items()
    file = BackupFile.objects.get()
    test_worker.test_snapshot.parse(stored["data"])
    assert (stored["name"], stored["parents"]) == (file.name, [row.folder_id])
    assert (file.remote_id, file.state, file.sha256) == (
        file_id, "verified", hashlib.sha256(stored["data"]).hexdigest()
    )
    assert drive.outcome == ("active", "") and drive.row.last_success_at
    assert drive.account.view()["config"]["fileCount"] == 1
    assert not PendingRevoke.objects.exists()


def test_unchanged_data_is_not_uploaded_again(connected):
    connected.step()
    first = connected.row.last_success_at
    assert connected.step() == ["token", "look"]
    assert connected.outcome == ("active", "") and connected.row.last_success_at > first


@pytest.mark.parametrize("change", ["deleted", "in the trash", "other size", "folder in the trash", "folder deleted"])
def test_newest_file_or_folder_is_gone(connected, google, change):
    connected.step()
    [file_id], folder = connected.ids, connected.row.folder_id
    if change == "deleted":
        del google.files[file_id]
    elif change == "in the trash":
        google.files[file_id]["trashed"] = True
    elif change == "other size":
        google.files[file_id]["data"] = b"short"
    elif change == "folder in the trash":
        google.files[folder]["trashed"] = True
    else:
        del google.files[folder], google.files[file_id]
    moved = "folder" in change
    assert connected.step() == ["token", "look", "look", *(["id", "folder"] if moved else []), *UPLOAD[1:]]
    assert connected.outcome == ("active", "") and len(connected.ids) == 2
    assert (connected.row.folder_id != folder) == moved
    assert google.files[connected.ids[-1]]["parents"] == [connected.row.folder_id]


def test_only_files_of_the_ledger_are_deleted_and_only_after_the_check(connected, google):
    connected.step()
    # The same name and folder, but not ours.
    first = google.files[connected.ids[0]]
    google.files["foreign"] = dict(first)
    connected.backup()
    oldest = connected.ids[0]
    assert connected.backup() == ["token", *UPLOAD, "delete"]
    assert oldest not in google.files and google.files["foreign"] == first
    assert set(google.content()) == {*connected.ids, "foreign"} and len(connected.ids) == 2
    deleted = [path for _, path, _ in google.seen if path.startswith(f"{gdrive.FILES}/{oldest}")]
    assert deleted[-1] == f"{gdrive.FILES}/{oldest}"
    # Nothing was ever searched for or listed.
    assert not any(path.startswith(gdrive.FILES + "?") and "fields=id" not in path for _, path, _ in google.seen)


def test_file_that_cannot_be_deleted_is_kept(connected, google):
    connected.step()
    connected.backup()
    google.fail("delete", 403, "insufficientFilePermissions")
    connected.backup()
    assert connected.outcome == ("active", "") and not connected.row.can_delete and len(connected.ids) == 3


@pytest.mark.parametrize("says,good", [
    ({}, True), ({"sha256Checksum": "0" * 64}, False), ({"size": "1"}, False), ({"size": None}, False),
    ({"sha256Checksum": None}, True), ({"sha256Checksum": None, "md5Checksum": "0" * 32}, False),
    ({"sha256Checksum": None, "md5Checksum": None}, False),
])
def test_the_stored_file_is_compared(connected, google, says, good):
    connected.step()
    connected.backup()
    kept = connected.ids

    def answer(handler, _):
        for file_id, file in google.content().items():
            if file_id not in kept:
                file["says"] = says
        return True

    google.answers["look"] = answer
    requests = connected.backup()
    if good:
        assert connected.outcome == ("active", "") and requests[-1] == "delete" and kept[0] not in google.files
    else:
        # The bad file goes. The good ones stay.
        assert connected.outcome == ("error", "internal") and connected.row.next_run_at
        assert requests == ["token", *UPLOAD, "delete"]
        assert connected.ids == kept == list(google.content()) and connected.row.files.count() == 2


# Uploads that are disturbed


@pytest.fixture
def pieces(monkeypatch):
    monkeypatch.setattr(gdrive, "PIECE", 100)


def cut(handler, _):
    handler.close_connection = True


def test_upload_in_pieces(connected, google, pieces):
    requests = connected.step()
    [file_id] = connected.ids
    size = len(google.files[file_id]["data"])
    assert size > 200 and requests.count("piece") == -(-size // 100) and "ask" not in requests
    assert connected.outcome == ("active", "")


@pytest.mark.parametrize("how", ["before it arrived", "after it arrived", "half arrived", "server error", "too many"])
def test_lost_piece_is_sent_again(connected, google, pieces, how):
    count = [0]

    def disturb(handler, body):
        count[0] += 1
        if count[0] != 2:
            return True
        [session] = google.sessions.values()
        if how == "server error":
            return handler.reply(503)
        if how == "too many":
            return handler.reply(403, {"error": {"errors": [{"reason": "userRateLimitExceeded"}]}})
        session["data"] += {"before it arrived": b"", "after it arrived": body, "half arrived": body[:50]}[how]
        cut(handler, body)

    google.answers["piece"] = disturb
    requests = connected.step()
    assert requests.count("ask") == 1 and requests.count("start") == 1
    assert connected.outcome == ("active", "") and len(google.content()) == 1


@pytest.mark.parametrize("name", ["piece", "ask"])
def test_upload_that_ended_starts_again_once(connected, google, pieces, name):
    if name == "ask":
        google.fail("piece", 503, times=1)
    google.fail(name, 404, times=1)
    requests = connected.step()
    assert requests.count("start") == 2 and connected.outcome == ("active", "") and len(google.content()) == 1
    google.fail("piece", 410)
    assert connected.backup().count("start") == 2
    assert connected.outcome[0] == "error" and len(google.content()) == 1


def test_lost_answer_to_the_last_piece(connected, google):
    def store(handler, body):
        [session] = google.sessions.values()
        google.files[session["id"]] = {**session["file"], "data": body}
        google.sessions.clear()
        cut(handler, body)

    google.answers["piece"] = store
    # The upload is unknown, so it starts again, and Google then says that the file is there.
    assert connected.step() == ["token", "look", "id", "start", "piece", "ask", "start", "look"]
    assert connected.outcome == ("active", "") and len(google.content()) == 1


def test_endless_interruptions_end_the_run(connected, google, pieces):
    google.fail("piece", 503)
    requests = connected.step()
    assert connected.outcome == ("error", "unreachable") and connected.row.next_run_at
    assert requests.count("piece") + requests.count("ask") <= 2 * gdrive.INTERRUPTIONS + 1
    # A server that takes nothing, without calling it an error.
    google.answers["piece"] = lambda handler, _: handler.reply(308)
    assert connected.step().count("piece") == gdrive.INTERRUPTIONS + 1
    assert connected.outcome == ("error", "unreachable")


def test_unfinished_upload_is_deleted_by_the_next_run(connected, google):
    connected.step()
    google.during("look", lambda: google.fail("look", 503))
    connected.backup()
    assert connected.outcome == ("error", "unreachable")
    left = connected.row.files.get(state="uploading")
    assert left.remote_id in google.files
    google.answers.clear()
    assert connected.step() == ["token", "delete", *UPLOAD]
    assert left.remote_id not in google.files and len(google.content()) == 2
    assert connected.outcome == ("active", "")


@pytest.mark.parametrize("address", [
    "https://attacker.example.org/upload/drive/v3/files?upload_id=1", "http://www.googleapis.com/upload/drive/v3/files?a=1",
    "https://www.googleapis.com@attacker.example.org/upload/drive/v3/files?a=1",
    "https://www.googleapis.com/other?upload_id=1", "",
])
def test_upload_goes_nowhere_else(connected, google, address):
    google.answers["start"] = lambda handler, _: handler.reply(200, headers={"Location": address})
    assert connected.step()[-1] == "start"
    assert connected.outcome == ("error", "internal")


# Refusals


@pytest.mark.parametrize("name", ["start", "piece"])
@pytest.mark.parametrize("status,reason,code,final", [
    (403, "storageQuotaExceeded", "full", True), (403, "domainPolicy", "forbidden", True),
    (403, None, "forbidden", True), (429, "rateLimitExceeded", "unreachable", False),
    (403, "userRateLimitExceeded", "unreachable", False), (500, None, "unreachable", False),
])
def test_refused_upload(connected, google, name, status, reason, code, final):
    google.fail(name, status, reason)
    google.answers["ask"] = google.answers[name]
    connected.step()
    assert connected.outcome == ("error", code) and (connected.row.next_run_at is None) == final


def test_waits_as_long_as_google_asks(connected, google):
    google.fail("start", 429, "rateLimitExceeded", Retry_After="1800")
    connected.step()
    assert timedelta(minutes=29) < connected.row.next_run_at - timezone.now() <= timedelta(minutes=30)


def test_ended_permission_waits_for_the_user(connected, google):
    google.end("private-google-user")
    assert connected.backup() == ["token"]
    assert connected.outcome == ("error", "unauthorized") and connected.row.next_run_at is None
    assert worker.claim() is None
    # Connecting again makes it work, with the files and the folder from before.
    folder = connected.row.folder_id
    connected.connect()
    assert connected.step() == ["token", "about", "look"]
    connected.step()
    assert connected.outcome == ("active", "") and google.folders == [folder]
    assert revoke_all(google) == [] and not google.revoked


def test_permission_that_ends_during_a_run(connected, google):
    # An access token that ended early is replaced once.
    google.during("start", lambda: google.access.clear())
    assert connected.step() == ["token", "look", "id", "start", "token", "start", "piece", "look"]
    assert connected.outcome == ("active", "")
    google.fail("start", 401)
    assert connected.backup()[-3:] == ["start", "token", "start"]
    assert connected.outcome == ("error", "unauthorized") and connected.row.next_run_at is None


@pytest.mark.parametrize("status,error,code,final", [
    (400, "invalid_grant", "unauthorized", True), (400, "admin_policy_enforced", "forbidden", True),
    (401, "invalid_client", "internal", False), (400, "private detail", "internal", False),
    (503, None, "unreachable", False), (429, None, "unreachable", False), (200, None, "unreachable", False),
])
def test_no_new_access_token(connected, google, status, error, code, final):
    google.fail("token", status, error)
    assert connected.step() == ["token"]
    assert connected.outcome == ("error", code) and (connected.row.next_run_at is None) == final


@pytest.mark.parametrize("why", ["used", "verifier"])
def test_code_that_no_longer_works(drive, google, why):
    target = google.consent()
    if why == "used":
        google.codes.clear()
    else:
        target["codeVerifier"] = "w" * 43
    assert drive.put(target).status_code == 204
    assert drive.step() == ["token"]
    assert drive.outcome == ("error", "expired") and drive.row.next_run_at is None
    assert not drive.row.checked and not PendingRevoke.objects.exists()


@pytest.mark.parametrize("scope,offline", [
    ("https://www.googleapis.com/auth/drive", True), (gdrive.SCOPE + " openid", True), ("", True), (gdrive.SCOPE, False),
])
def test_other_permission_than_asked_for_is_given_back(drive, google, configured, scope, offline):
    drive.connect(scope=scope, offline=offline)
    assert drive.step() == ["token", "about"]
    assert drive.outcome == ("error", "unauthorized") and drive.row.next_run_at is None
    assert "refreshToken" not in opened(drive.row, configured)
    assert revoke_all(google) == ["revoke"] and google.revoked == ["private-google-user"] and not google.grants


def test_check_goes_on_where_it_failed(drive, google):
    drive.connect()
    google.fail("about", 503)
    assert drive.step() == ["token", "about"]
    assert drive.outcome == ("error", "unreachable") and not drive.row.checked
    google.answers.clear()
    google.fail("folder", 503)
    # The code works only once, so the permission from the first try is used.
    assert drive.step() == ["token", "about", "id", "folder"]
    google.answers.clear()
    assert drive.step() == ["token", "look", "id", "folder"]
    assert drive.outcome == ("active", "") and len(google.folders) == 1


# Giving the permission back


def test_disconnecting_revokes(connected, google):
    connected.step()
    kept = dict(google.files)
    assert connected.account.send("DELETE").status_code == 204
    assert not BackupConfig.objects.exists() and not BackupFile.objects.exists()
    assert not google.revoked  # The server itself sends nothing.
    assert revoke_all(google) == ["revoke"]
    assert google.revoked == ["private-google-user"] and not google.grants
    assert not PendingRevoke.objects.exists() and google.files == kept
    assert not any("refresh-" in path for _, path, _ in google.seen)  # The token is not part of an address.


def test_deleting_the_user_revokes(connected, google):
    connected.step()
    connected.account.user.delete()
    for model in (BackupConfig, BackupFile, BackupUser):
        assert not model.objects.exists()
    revoke_all(google)
    assert google.revoked == ["private-google-user"] and not PendingRevoke.objects.exists()


@pytest.mark.parametrize("expires", [False, True])
def test_hosted_erasure_waits_for_drive_revocation(connected, google, expires, monkeypatch):
    from django.db import transaction
    from etebase_server.fastapi import erasure

    connected.step()
    kept = dict(google.files)
    pk = connected.account.user.pk

    def pending():
        with transaction.atomic():
            return erasure.backups(pk)

    assert BackupFile.objects.filter(config_id=pk).exists()
    assert pending()  # First drain the file inventory, leaving remote files alone.
    assert not BackupFile.objects.filter(config_id=pk).exists()
    assert pending()  # Deleting the connection queues its sealed permission.
    assert not BackupConfig.objects.filter(pk=pk).exists()
    row = PendingRevoke.objects.get(user_id=pk)
    assert not google.revoked
    if expires:
        deadline = row.created_at + timedelta(hours=24)
        monkeypatch.setattr(timezone, "now", lambda: deadline - timedelta(microseconds=1))
        assert pending()
        monkeypatch.setattr(timezone, "now", lambda: deadline)
    else:
        assert revoke_all(google) == ["revoke"]
        assert google.revoked == ["private-google-user"]
    assert not pending()
    assert not PendingRevoke.objects.filter(user_id=pk).exists()
    assert google.files == kept


def test_user_deleted_by_an_older_image(connected, google, settings):
    executor = MigrationExecutor(connection)
    nodes = [node for node in executor.loader.graph.leaf_nodes() if node[0] != "cloud_backup"]
    old = executor.loader.project_state(nodes).apps
    old.get_model(settings.AUTH_USER_MODEL).objects.get(pk=connected.account.user.pk).delete()
    assert revoke_all(google) == []
    call_command("cloud_backup_worker", once=True)
    assert google.revoked == ["private-google-user"]
    assert not BackupConfig.objects.exists() and not PendingRevoke.objects.exists()


def test_older_image_can_still_add_rows(account, user_factory, settings):
    executor = MigrationExecutor(connection)
    old = executor.loader.project_state([("cloud_backup", "0001_initial")]).apps
    row = old.get_model("cloud_backup", "BackupConfig").objects.create(
        user_id=account.user.pk, generation="0" * 32, kind="webdav", host="", target_digest="", key_version=1,
        sealed=b"", interval_days=1, keep=1,
    )
    old.get_model("cloud_backup", "BackupFile").objects.create(config=row, name="", size=1, sha256="", damaged=0)
    assert BackupFile.objects.get().remote_id is None


def test_changing_to_webdav_and_back(connected, google, dav):
    connected.step()
    assert connected.account.connect(url=f"http://127.0.0.1:{dav.port}/private-folder").status_code == 204
    assert not BackupFile.objects.exists() and connected.row.last_success_at is None
    assert connected.row.folder_id is None
    revoke_all(google)
    assert google.revoked == ["private-google-user"]
    requests = len(google.requests)
    call_command("cloud_backup_worker", once=True)
    assert connected.outcome == ("active", "") and len(dav.files) == 1 and len(google.requests) == requests
    connected.connect()
    assert not BackupFile.objects.exists() and not PendingRevoke.objects.exists()
    connected.step()
    assert connected.outcome == ("active", "")


def test_same_google_account_again(connected, google):
    connected.step()
    [old], ids, folder, success = google.grants, connected.ids, connected.row.folder_id, connected.row.last_success_at
    connected.connect(keep=1)
    # Until the new connection has shown whose it is, nothing is revoked.
    assert PendingRevoke.objects.exists() and revoke_all(google) == []
    assert connected.step() == ["token", "about", "look"]
    assert (connected.ids, connected.row.folder_id, connected.row.last_success_at) == (ids, folder, success)
    # Revoking the old permission would end the new one too.
    assert revoke_all(google) == [] and not PendingRevoke.objects.exists() and not google.revoked
    assert old in google.grants
    connected.backup()
    assert connected.outcome == ("active", "") and ids[0] not in google.files and google.folders == [folder]


def test_other_google_account(connected, google):
    connected.step()
    files = dict(google.files)
    connected.connect("private-second-google-user")
    connected.step()
    assert connected.row.last_success_at is None and not BackupFile.objects.exists()
    revoke_all(google)
    assert google.revoked == ["private-google-user"] and not PendingRevoke.objects.exists()
    connected.step()
    assert connected.outcome == ("active", "")
    assert files.items() <= google.files.items() and len(google.folders) == 2


def test_connecting_again_until_it_works_keeps_the_files(connected, google):
    connected.step()
    ids = connected.ids
    connected.connect()
    google.codes.clear()
    connected.step()
    assert connected.outcome == ("error", "expired")
    connected.connect()
    connected.connect()
    connected.step()
    assert connected.outcome == ("active", "") and connected.ids == ids
    assert revoke_all(google) == [] and not google.revoked and not PendingRevoke.objects.exists()


def test_failed_change_of_the_account_still_gives_the_old_one_back(connected, google):
    connected.connect("private-second-google-user")
    google.codes.clear()
    connected.step()
    assert connected.outcome == ("error", "expired")
    revoke_all(google)
    assert google.revoked == ["private-google-user"]


def test_google_account_that_two_users_share(connected, google, user_factory, signing_key):
    account = connected.account
    other = Drive(google, test_owner.Account(account.client, user_factory("bob-login"), signing_key))
    other.connect()
    other.step()
    account.send("DELETE")
    assert revoke_all(google) == [] and not google.revoked and not PendingRevoke.objects.exists()
    other.step()
    assert other.outcome == ("active", "")
    other.account.send("DELETE")
    revoke_all(google)
    assert google.revoked == ["private-google-user"] and not google.grants


def test_code_that_was_never_exchanged_needs_no_revocation(drive, google):
    drive.connect()
    drive.account.send("DELETE")
    assert revoke_all(google) == [] and not PendingRevoke.objects.exists()


def test_revocation_is_tried_for_a_day(connected, google):
    connected.account.send("DELETE")
    google.fail("revoke", 503)
    start = timezone.now()
    assert revoke_all(google) == ["revoke"]
    assert timedelta(minutes=14) < PendingRevoke.objects.get().next_try_at - start < timedelta(minutes=16)
    PendingRevoke.objects.update(next_try_at=start, attempts=3)
    revoke_all(google)
    row = PendingRevoke.objects.get()
    assert row.next_try_at == row.created_at + worker.REVOKE_FOR
    PendingRevoke.objects.update(next_try_at=start, created_at=start - worker.REVOKE_FOR)
    assert revoke_all(google) == ["revoke"]
    assert not PendingRevoke.objects.exists()


def test_worker_that_was_away_for_long_still_revokes(connected, google):
    connected.account.send("DELETE")
    long_ago = timezone.now() - timedelta(days=3)
    PendingRevoke.objects.update(created_at=long_ago, next_try_at=long_ago)
    call_command("cloud_backup_worker", once=True)
    assert google.revoked == ["private-google-user"] and not PendingRevoke.objects.exists()


def test_permission_that_has_already_ended(connected, google):
    google.end("private-google-user")
    connected.account.send("DELETE")
    assert revoke_all(google) == ["revoke"] and not PendingRevoke.objects.exists()


def test_operator_turns_google_off(connected, google, configured):
    configured.ETEBASE_CLOUD_BACKUP_GOOGLE_CLIENT_ID = ""
    configured.ETEBASE_CLOUD_BACKUP_GOOGLE_CLIENT_SECRET_FILE = ""
    assert connected.step() == []
    assert connected.outcome == ("error", "internal") and connected.row.next_run_at
    assert connected.account.view()["config"]["kind"] == "gdrive"
    # What was given can still be given back.
    connected.account.send("DELETE")
    revoke_all(google)
    assert google.revoked == ["private-google-user"]


def test_purge_forgets_permissions(connected, google):
    BackupConfig.objects.update(next_run_at=None)
    PendingRevoke.take_from(connected.row)
    call_command("cloud_backup_worker", purge=True)
    assert not BackupConfig.objects.exists() and not PendingRevoke.objects.exists() and google.requests == CHECK


# A connection that is replaced or removed during a job


@pytest.mark.parametrize("then", ["nothing", "same account", "other account", "webdav", "no user"])
def test_replaced_during_the_exchange(drive, google, configured, then):
    drive.connect()

    def replace():
        if then == "no user":
            return drive.account.user.delete()
        if then != "webdav":
            assert drive.account.send("DELETE").status_code == 204
        if then == "webdav":
            assert drive.account.connect().status_code == 204
        elif then != "nothing":
            drive.connect("private-google-user" if then == "same account" else "private-second-google-user")
        after.extend(BackupConfig.objects.values())

    after = []
    google.during("token", replace)
    assert drive.step() == ["token", "about"]  # Only to find out whose permission has to be given back.
    assert list(BackupConfig.objects.values()) == after
    assert not google.folders and not BackupFile.objects.exists()
    [received] = google.grants
    if "account" in then:
        assert revoke_all(google) == []  # Not before the new connection has shown whose it is.
        drive.step()
        assert drive.outcome == ("active", "")
    revoke_all(google)
    assert not PendingRevoke.objects.exists()
    assert google.revoked == ([] if then == "same account" else ["private-google-user"])
    if then == "same account":
        assert received in google.grants and "refreshToken" in opened(drive.row, configured)
    else:
        assert received not in google.grants
    if "account" in then:
        drive.step()
        assert drive.outcome == ("active", "")


@pytest.mark.parametrize("again", [False, True], ids=["removed", "replaced"])
def test_replaced_during_the_exchange_without_knowing_the_account(drive, google, again):
    drive.connect()

    def replace():
        drive.account.send("DELETE")
        if again:
            drive.connect()

    google.during("token", replace)
    google.fail("about", 503)
    assert drive.step() == ["token", "about"]
    google.answers.clear()
    if again:
        drive.step()
    revoke_all(google)
    # It may be the permission in use, so then it is only forgotten.
    assert google.revoked == ([] if again else ["private-google-user"]) and not PendingRevoke.objects.exists()
    assert not again or drive.outcome == ("active", "")


@pytest.mark.parametrize("during", ["about", "id", "folder"])
def test_removed_during_a_check(drive, google, during):
    drive.connect()
    google.during(during, lambda: drive.account.send("DELETE"))
    assert drive.step() == CHECK[:CHECK.index(during) + 1]
    assert not BackupConfig.objects.exists()
    revoke_all(google)
    assert google.revoked == ["private-google-user"] and not google.grants


@pytest.mark.parametrize("again", [False, True], ids=["removed", "replaced"])
@pytest.mark.parametrize("during", ["token", "look", "id", "start", "piece", "ask", "delete"])
def test_replaced_during_a_run(connected, google, pieces, during, again):
    connected.step()
    connected.backup()
    if during == "ask":
        google.fail("piece", 503, times=1)

    def replace():
        connected.account.send("DELETE")
        if again:
            connected.connect("private-second-google-user")
        after.extend([*BackupConfig.objects.values(), *BackupFile.objects.values()])

    after = []
    google.during(during, replace)
    assert connected.backup()[-1] == during  # Nothing more was sent.
    assert after == [*BackupConfig.objects.values(), *BackupFile.objects.values()] and len(after) == again


@pytest.mark.parametrize("last", ["id", "start"], ids=["for the upload", "for a piece"])
def test_removed_while_connecting(connected, google, monkeypatch, last):
    connect = webdav.socket.create_connection

    def slow(*args, **options):
        connected.account.send("DELETE")
        return connect(*args, **options)

    google.during(last, lambda: monkeypatch.setattr(webdav.socket, "create_connection", slow))
    assert connected.backup()[-1] == last  # Connected again, but sent nothing more.
    assert not google.content() and not BackupConfig.objects.exists()


def test_the_supervisor_lets_a_check_give_back_its_permission(connected):
    BackupConfig.objects.update(next_run_at=timezone.now())
    run = worker.claim()
    BackupConfig.objects.update(checked=False, lease_until=None)
    check = worker.claim()
    connected.account.send("DELETE")
    assert not worker.held(run) and not worker.held(check)
    assert cloud_backup_worker._lost(run) and not cloud_backup_worker._lost(check)
