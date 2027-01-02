"""Backup jobs against a real WebDAV server in this process. Processes and kill times: test_worker_processes.py."""

import hashlib
import json
import re
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone as dt_timezone
from io import StringIO
from threading import Barrier
from time import sleep
from unittest.mock import Mock
from uuid import uuid4

import pytest
from django.core.management import call_command
from django.db import connection, connections
from django.db.models.functions import Now
from django.utils import timezone

from etebase_server.django.models import CollectionItem, DeletionOperation, HostedAccount
from etebase_server.fastapi import hosted
from etebase_server.fastapi.test_list_limits import _add_collection, _add_item, _uid
from etebase_server.fastapi.test_request_body_limits import _settings_probe

from . import control, sealing, test_owner, test_snapshot, webdav, worker
from .models import BackupConfig, BackupFile, BackupUser

pytestmark = pytest.mark.django_db(transaction=True)
private_logs = test_owner.private_logs
enabled = test_owner.enabled
client = test_owner.client
account = test_owner.account
user_factory = test_owner.user_factory
user_salt = test_owner.user_salt
signing_key = test_owner.signing_key
login_pubkey = test_owner.login_pubkey
encryption_pubkey = test_owner.encryption_pubkey

FOLDER = "/private-folder/"
OTHER = "/private-other/"


class Cloud:
    """An account with a folder on the test server."""

    def __init__(self, dav, account):
        self.dav, self.account = dav, account
        self.collection = _add_collection(account.user)

    def connect(self, folder=FOLDER, **options):
        reply = self.account.connect(url=f"http://127.0.0.1:{self.dav.port}{folder}", **options)
        assert reply.status_code == 204

    def change(self):
        """Something new to back up."""
        _add_item(self.collection, _uid("item"))

    def step(self):
        """Do the next job, as if its time had come. Returns the requests it sent."""
        BackupConfig.objects.filter(next_run_at__gt=timezone.now()).update(next_run_at=timezone.now())
        ticket = worker.claim()
        assert ticket
        return self.watch(lambda: worker.process(ticket))

    def watch(self, action):
        before = len(self.dav.requests)
        action()
        return [method for method, _, _ in self.dav.requests[before:]]

    def backup(self):
        self.change()
        return self.step()

    @property
    def row(self):
        return self.account.row

    @property
    def outcome(self):
        return self.row.state, self.row.error

    @property
    def files(self):
        """Our backups in the folder, oldest first."""
        listed = list(self.row.files.order_by("pk").values_list("name", flat=True))
        stored = [path.rpartition("/")[2] for path in self.dav.files]
        return sorted((name for name in stored if "backup" in name), key=listed.index)


@pytest.fixture
def cloud(dav, account):
    return Cloud(dav, account)


@pytest.fixture
def connected(cloud):
    cloud.connect(keep=2)
    assert cloud.step() == ["PUT", "GET", "DELETE"]
    assert cloud.outcome == ("active", "")
    return cloud


def answer_once(dav, method, action):
    """Run something while the server holds a request of this method, then answer as usual."""
    def reply(handler):
        del dav.answers[method]
        try:
            action()
        finally:
            connection.close()  # This is a thread of the test server.
        dav.requests.pop()
        handler._serve()
    dav.answers[method] = reply


# Checks and ordinary runs


def test_check_then_first_backup(cloud):
    cloud.connect()
    assert cloud.step() == ["PUT", "GET", "DELETE"]
    assert not cloud.dav.files
    assert all(path.startswith(FOLDER + "silentsuite-check-") for _, path, _ in cloud.dav.requests)
    row = cloud.row
    assert (row.state, row.checked, row.can_delete, row.last_success_at) == ("active", True, True, None)
    assert row.lease_id is row.lease_until is None

    started = timezone.now()
    assert cloud.step() == ["PUT", "GET"]
    [(path, data)] = cloud.dav.files.items()
    test_snapshot.parse(data)
    file = BackupFile.objects.get()
    assert path == FOLDER + file.name
    assert (file.state, file.damaged, file.size) == ("verified", 0, len(data))
    assert file.sha256 == hashlib.sha256(data).hexdigest()
    row = cloud.row
    assert (row.state, row.error, row.attempts, row.last_size) == ("active", "", 0, len(data))
    assert started <= row.last_success_at <= timezone.now() and row.last_attempt_at
    assert timedelta(hours=23) < row.next_run_at - timezone.now() < timedelta(days=1)
    assert row.lease_id is row.lease_until is None
    assert cloud.account.view()["config"]["fileCount"] == 1
    assert worker.claim() is None


def test_own_folder_on_nextcloud_is_created_once(cloud):
    cloud.connect("", nextcloud=True)
    assert cloud.step() == ["MKCOL", "PUT", "GET", "DELETE"]
    assert cloud.step() == ["PUT", "GET"]
    assert all(path.startswith("/remote.php/webdav/SilentSuite-Backups/") for path in cloud.dav.files)


def test_failed_check_is_repeated_before_any_backup(cloud):
    cloud.connect("", nextcloud=True)
    cloud.dav.answer("PUT", 503)
    assert cloud.step() == ["MKCOL", "PUT"]
    assert cloud.outcome == ("error", "unreachable")
    del cloud.dav.answers["PUT"]
    assert cloud.step() == ["MKCOL", "DELETE", "PUT", "GET", "DELETE"]
    assert cloud.outcome == ("active", "")


def test_check_reads_back_what_it_wrote(cloud):
    cloud.connect()
    cloud.dav.answers["GET"] = lambda handler: handler.reply(200, b"x" * 32)
    cloud.step()
    assert cloud.outcome == ("error", "internal") and not cloud.row.checked
    assert not cloud.dav.files and not BackupFile.objects.exists()


def test_file_of_a_failed_check_is_deleted_by_the_next_one(cloud):
    cloud.connect()
    cloud.dav.answer("GET", 503)
    assert cloud.step() == ["PUT", "GET"]
    [left] = cloud.dav.files
    assert cloud.account.view()["config"]["fileCount"] == 0
    # Also when the user connects the same folder again. A folder that will not delete it now is no obstacle.
    cloud.connect(password="new private password")
    cloud.dav.answer("DELETE", 503)
    assert cloud.step() == ["DELETE", "PUT", "GET"]
    del cloud.dav.answers["GET"], cloud.dav.answers["DELETE"]
    assert cloud.step() == ["DELETE", "DELETE", "PUT", "GET", "DELETE"]
    assert FOLDER + "silentsuite-check-" in left and not cloud.dav.files and not BackupFile.objects.exists()
    assert cloud.outcome == ("active", "")


def test_unchanged_data_is_not_uploaded_again(connected):
    connected.step()
    first = connected.row.last_success_at
    assert connected.step() == ["HEAD"]
    assert connected.outcome == ("active", "") and connected.row.last_success_at > first
    assert len(connected.files) == 1
    assert connected.backup() == ["PUT", "GET"]
    assert len(connected.files) == 2


@pytest.mark.parametrize("versions", [1, 7])
def test_daily_week_preserves_the_last_state_after_a_gap(connected, versions):
    assert connected.account.send("PATCH", body={"keep": 7}).status_code == 204
    connected.step()
    for _ in range(versions - 1):
        connected.backup()
    previous = connected.row.files.latest("pk")
    connected.row.files.update(created_at=timezone.now() - timedelta(days=20))
    connected.backup()
    assert connected.row.files.count() == 2
    assert connected.row.files.filter(pk=previous.pk).exists()


def test_daily_week_expires_old_versions_but_keeps_the_latest(connected):
    assert connected.account.send("PATCH", body={"keep": 7}).status_code == 204
    connected.step()
    connected.backup()
    latest = connected.row.files.latest("pk")
    connected.row.files.update(created_at=timezone.now() - timedelta(days=8))
    assert connected.step() == ["HEAD", "DELETE"]
    assert connected.row.files.get() == latest
    assert connected.step() == ["HEAD"]


@pytest.mark.parametrize("change", ["deleted", "shorter", "405", "410"])
def test_newest_file_is_gone(connected, change):
    connected.step()
    [path] = connected.dav.files
    if change == "deleted":
        del connected.dav.files[path]
    elif change == "shorter":
        connected.dav.files[path] = b"short"
    else:
        connected.dav.answer("HEAD", int(change))
    assert connected.step() == ["HEAD", "PUT", "GET"]
    assert connected.outcome == ("active", "") and BackupFile.objects.count() == 2


def test_only_our_oldest_files_are_deleted_and_only_after_the_check(connected):
    foreign = {FOLDER + "silentsuite-backup-20200101T000000Z-aaaaaa.ssbackup": b"foreign", FOLDER + "photo.jpg": b""}
    connected.dav.files.update(foreign)
    connected.step()
    connected.backup()
    second = list(connected.row.files.order_by("pk"))[1]
    assert connected.backup() == ["PUT", "GET", "DELETE"]
    assert connected.backup() == ["PUT", "GET", "DELETE"]
    assert second not in connected.row.files.all() and connected.row.files.count() == 2
    ours = {FOLDER + name for name in connected.row.files.values_list("name", flat=True)}
    assert set(connected.dav.files) == ours | set(foreign)
    # A smaller number applies at the next run, also when there is nothing new.
    assert connected.account.send("PATCH", body={"keep": 1}).status_code == 204
    assert connected.step() == ["HEAD", "DELETE"]
    assert connected.row.files.count() == 1


def test_damage_on_the_way_is_found(connected):
    connected.step()
    connected.backup()
    good = connected.files
    connected.dav.answers["GET"] = lambda handler: handler.reply(200, b"x" * 100)
    assert connected.backup() == ["PUT", "GET", "DELETE"]
    assert connected.outcome == ("error", "internal")
    assert connected.files == good and connected.row.files.count() == 2


def test_interrupted_upload_is_cleaned_up(connected):
    connected.step()
    success = connected.row.last_success_at

    def cut(handler):
        connected.dav.files[handler.path] = handler.rfile.read(20)
        handler.connection.close()
        handler.close_connection = True

    connected.dav.answers["PUT"] = cut
    connected.backup()
    assert connected.outcome == ("error", "unreachable") and connected.row.last_success_at == success
    partial = connected.row.files.get(state="uploading")
    assert FOLDER + partial.name in connected.dav.files
    assert connected.account.view()["config"]["fileCount"] == 1
    del connected.dav.answers["PUT"]
    assert connected.step() == ["DELETE", "PUT", "GET"]
    assert connected.dav.requests[-3][1] == FOLDER + partial.name
    assert connected.outcome == ("active", "")
    assert set(connected.row.files.values_list("state", flat=True)) == {"verified"}
    assert len(connected.files) == 2


def leave_unfinished(cloud):
    """An upload that failed after the server had stored the file."""
    cloud.dav.answer("GET", 503)
    cloud.backup()
    del cloud.dav.answers["GET"]
    file = cloud.row.files.get(state="uploading")
    assert FOLDER + file.name in cloud.dav.files
    return file


@pytest.mark.parametrize("status", [503, 423, 409])
def test_unfinished_file_that_cannot_be_deleted_now_stops_no_backup(connected, status):
    connected.step()
    file, success = leave_unfinished(connected), connected.row.last_success_at
    connected.dav.answer("DELETE", status)
    assert connected.step() == ["DELETE", "PUT", "GET"]
    assert connected.outcome == ("active", "") and connected.row.last_success_at > success
    assert connected.row.files.get(state="uploading") == file
    del connected.dav.answers["DELETE"]
    assert connected.step() == ["DELETE", "HEAD"]
    assert FOLDER + file.name not in connected.dav.files
    assert [f.state for f in connected.row.files.all()] == ["verified"] * 2


def test_refused_login_during_the_clean_up_stops_the_run(connected):
    leave_unfinished(connected)
    connected.dav.answer("DELETE", 401)
    assert connected.step() == ["DELETE"]
    assert connected.outcome == ("error", "unauthorized") and connected.row.next_run_at is None


def test_unfinished_files_are_not_remembered_without_limit(connected):
    connected.step()
    files = [test_owner.add_file(connected.account, f"silentsuite-check-{n:06}", "uploading") for n in range(14)]
    connected.dav.answer("DELETE", 503)
    connected.change()
    assert connected.step() == ["DELETE"] * worker.FAILED_DELETES + ["PUT", "GET"]
    assert connected.outcome == ("active", "")
    kept = connected.row.files.filter(state="uploading").order_by("pk")
    assert list(kept) == files[-worker.LEFTOVERS:]


@pytest.mark.parametrize("status", [503, 401])
def test_failed_clean_up_of_old_copies_is_no_failed_backup(connected, status):
    connected.step()
    connected.backup()
    success, old = connected.row.last_success_at, connected.files
    connected.dav.answer("DELETE", status)
    assert connected.backup() == ["PUT", "GET", "DELETE"]
    assert connected.outcome == ("active", "") and connected.row.last_success_at > success
    assert connected.row.attempts == 0 and connected.row.next_run_at > timezone.now() + timedelta(hours=23)
    assert connected.files[:2] == old and connected.row.files.filter(state="verified").count() == 3
    # The next run makes up for it, also without anything new.
    del connected.dav.answers["DELETE"]
    newest = connected.files[1:]
    assert connected.step() == ["HEAD", "DELETE"]
    assert connected.files == newest and connected.row.files.count() == 2


def test_folder_without_the_right_to_delete(cloud):
    cloud.dav.answer("DELETE", 403)
    cloud.connect(keep=1)
    assert cloud.step() == ["PUT", "GET", "DELETE"]
    assert cloud.outcome == ("active", "") and not cloud.row.can_delete
    for _ in range(3):
        assert cloud.backup() == ["PUT", "GET"]
        assert cloud.outcome == ("active", "")
    assert len(cloud.files) == 3


def test_right_to_delete_is_lost_later(connected):
    connected.step()
    connected.backup()
    connected.dav.answer("DELETE", 403)
    assert connected.backup() == ["PUT", "GET", "DELETE"]
    assert connected.outcome == ("active", "") and not connected.row.can_delete
    assert connected.backup() == ["PUT", "GET"]
    assert len(connected.files) == 4
    # "Back up now" tries again, whether or not the user has given the right back.
    connected.account.send("POST", "run/")
    assert connected.step() == ["HEAD", "DELETE"] and not connected.row.can_delete
    del connected.dav.answers["DELETE"]
    assert connected.step() == ["HEAD"]
    BackupUser.objects.update(run_requested_at=None)
    connected.account.send("POST", "run/")
    assert connected.step() == ["HEAD", "DELETE", "DELETE"] and connected.row.can_delete
    assert len(connected.files) == 2


# Failures


@pytest.mark.parametrize("status,code", [
    (401, "unauthorized"), (403, "forbidden"), (404, "not_found"), (409, "not_found"), (301, "redirect"),
    (413, "too_large"), (507, "full"),
])
def test_final_errors_wait_for_the_user(connected, status, code):
    connected.step()
    good, success = connected.files, connected.row.last_success_at
    connected.dav.answer("PUT", status)
    assert connected.backup() == ["PUT"]
    assert connected.outcome == ("error", code)
    assert connected.row.next_run_at is None and connected.row.last_success_at == success
    assert connected.files == good
    BackupConfig.objects.update(lease_until=None)
    assert worker.claim() is None
    # One more try when the user asks for it.
    connected.account.send("POST", "run/")
    assert connected.step() == ["DELETE", "PUT"]
    assert connected.outcome == ("error", code) and worker.claim() is None


def test_refused_login_is_not_repeated_within_a_check(cloud):
    cloud.connect("", nextcloud=True)
    cloud.dav.answer("MKCOL", 401)
    assert cloud.step() == ["MKCOL"]
    assert cloud.outcome == ("error", "unauthorized") and cloud.row.next_run_at is None


def test_retries_slow_down(connected):
    connected.dav.answer("PUT", 503)
    for minutes in (15, 60, 240, 1440, 1440):
        connected.step()
        wait = connected.row.next_run_at - timezone.now()
        assert timedelta(minutes=minutes, seconds=-30) < wait <= timedelta(minutes=minutes)
        assert connected.outcome == ("error", "unreachable")
    connected.account.send("POST", "run/")
    for retry_after, minutes in ((1800, 30), (86400, 60), (5, 240)):
        connected.dav.answer("PUT", 429, Retry_After=str(retry_after))
        connected.step()
        wait = connected.row.next_run_at - timezone.now()
        assert timedelta(minutes=minutes, seconds=-30) < wait <= timedelta(minutes=minutes)
    del connected.dav.answers["PUT"]
    connected.step()
    assert connected.outcome == ("active", "") and connected.row.attempts == 0


def test_unexpected_errors(connected, monkeypatch, enabled):
    def broken(*args):
        raise RuntimeError("private-user at /tmp/private")

    with monkeypatch.context() as patch:
        patch.setattr(worker, "write_backup", broken)
        assert connected.step() == []
    assert connected.outcome == ("error", "internal") and connected.row.next_run_at
    enabled.ETEBASE_CLOUD_BACKUP_KEYRING += "-missing"
    assert connected.step() == []
    assert connected.outcome == ("error", "internal")


def test_accounts_that_may_not_use_backups(connected, monkeypatch):
    monkeypatch.setattr(control, "allowed", lambda user: False)
    assert connected.step() == []
    assert connected.outcome == ("error", "plan") and connected.row.next_run_at is None


def test_stored_address_that_is_no_longer_accepted(connected, enabled):
    enabled.ETEBASE_CLOUD_BACKUP_ALLOW_PRIVATE = False
    assert connected.step() == []
    assert connected.outcome == ("error", "invalid") and connected.row.next_run_at is None


def test_too_large(connected, enabled, monkeypatch):
    connected.step()
    good, size = connected.files, connected.row.last_size
    connected.change()
    enabled.ETEBASE_CLOUD_BACKUP_MAX_BYTES = size
    assert connected.step() == []
    assert connected.outcome == ("error", "too_large") and connected.row.next_run_at is None
    enabled.ETEBASE_CLOUD_BACKUP_MAX_BYTES = 1 << 20
    # Also when the transfer could take longer than one run may.
    size = 1 << 20
    longest = 2 * (webdav.BASE_SECONDS + size / webdav.BYTES_PER_SECOND) + 300
    real = worker.write_backup
    monkeypatch.setattr(worker, "write_backup", lambda *args: (size, *real(*args)[1:]))
    monkeypatch.setattr(worker, "RUN_SECONDS", longest - 1)
    connected.account.send("POST", "run/")
    assert connected.step() == []
    assert connected.outcome == ("error", "too_large") and connected.files == good


def test_limits():
    assert (worker.RUN_SECONDS, worker.CHECK_SECONDS, worker.LEASE) == (3600, 120, timedelta(seconds=120))
    # The default size fits in one run.
    assert 2 * (webdav.BASE_SECONDS + 268435456 / webdav.BYTES_PER_SECOND) + 300 <= worker.RUN_SECONDS


def test_server_refuses_a_size_that_no_run_could_finish():
    largest = int(((worker.RUN_SECONDS - 300) / 2 - webdav.BASE_SECONDS) * webdav.BYTES_PER_SECOND)
    show = "import etebase_server.settings as s; print(s.ETEBASE_CLOUD_BACKUP_MAX_BYTES)"
    accepted = _settings_probe({"ETEBASE_CLOUD_BACKUP_MAX_BYTES": str(largest)}, show)
    assert accepted.returncode == 0 and accepted.stdout.strip() == str(largest)
    refused = _settings_probe({"ETEBASE_CLOUD_BACKUP_MAX_BYTES": str(largest + 1)}, show)
    assert refused.returncode != 0
    assert f"ETEBASE_CLOUD_BACKUP_MAX_BYTES must be a whole number of bytes from 1048576 to {largest}" in refused.stderr


@pytest.mark.parametrize("days,late,expected", [
    (1, timedelta(minutes=5), 1), (1, timedelta(days=1), 2), (1, timedelta(days=3, hours=2), 4),
    (7, timedelta(days=8), 14), (30, timedelta(0), 30),
])
def test_next_slot_is_in_the_future(days, late, expected):
    planned = datetime(2026, 12, 25, 9, 30, tzinfo=dt_timezone.utc)
    assert worker._next_slot(planned, days, planned + late) == planned + timedelta(days=expected)


def test_no_series_of_runs_after_an_outage(connected):
    planned = timezone.now() - timedelta(days=3, hours=2)
    BackupConfig.objects.update(next_run_at=planned)
    connected.step()
    assert connected.row.next_run_at == planned + timedelta(days=4)
    assert worker.claim() is None


# Missing data


@pytest.fixture
def with_content(connected):
    """Two complete backups of an account with a stored file."""
    test_snapshot.add_chunk(connected.collection.main_item, b"content")
    connected.step()
    connected.backup()
    assert connected.row.files.filter(damaged=0).count() == 2
    return connected


def test_missing_data_is_no_success_and_deletes_no_complete_backup(with_content, enabled, tmp_path):
    cloud, good, success = with_content, with_content.files, with_content.row.last_success_at
    size, media = cloud.row.last_size, enabled.MEDIA_ROOT
    enabled.MEDIA_ROOT = str(tmp_path / "wrong")
    assert cloud.backup() == ["PUT", "GET"]
    row = cloud.row
    assert (row.state, row.error, row.damaged, row.last_success_at, row.last_size) == (
        "error", "damaged", 1, success, size
    )
    assert row.attempts == 0 and timedelta(hours=23) < row.next_run_at - timezone.now() < timedelta(days=1)
    assert cloud.files[:2] == good and len(cloud.files) == 3
    # Unchanged damaged data is not uploaded again, and still no success.
    assert cloud.step() == ["HEAD"]
    assert cloud.row.error == "damaged" and cloud.row.last_success_at == success
    # Damaged backups replace each other only.
    assert cloud.backup() == ["PUT", "GET"]
    assert cloud.backup() == ["PUT", "GET", "DELETE"]
    assert cloud.files[:2] == good and len(cloud.files) == 4
    assert list(cloud.row.files.order_by("pk").values_list("damaged", flat=True)) == [0, 0, 1, 1]

    enabled.MEDIA_ROOT = media
    assert cloud.backup() == ["PUT", "GET", "DELETE", "DELETE", "DELETE"]
    assert cloud.outcome == ("active", "") and cloud.row.damaged == 0 and cloud.row.last_success_at > success
    assert list(cloud.row.files.values_list("damaged", flat=True)) == [0, 0]
    assert cloud.files[0] == good[1]


def test_complete_run_deletes_damaged_backups_first(with_content, enabled, tmp_path):
    cloud, media = with_content, enabled.MEDIA_ROOT
    enabled.MEDIA_ROOT = str(tmp_path / "wrong")
    cloud.backup()
    enabled.MEDIA_ROOT = media
    cloud.account.send("PATCH", body={"keep": 3})
    good = [name for name in cloud.files if cloud.row.files.get(name=name).damaged == 0]
    assert cloud.backup() == ["PUT", "GET", "DELETE"]
    assert cloud.files[:2] == good and len(cloud.files) == 3


def test_data_missing_for_a_moment_is_read_again(with_content, enabled, tmp_path, monkeypatch):
    real, media, results = worker.write_backup, enabled.MEDIA_ROOT, []

    def purged_meanwhile(*args):
        enabled.MEDIA_ROOT = media if results else str(tmp_path / "wrong")
        results.append(real(*args))
        return results[-1]

    monkeypatch.setattr(worker, "write_backup", purged_meanwhile)
    assert with_content.backup()[:2] == ["PUT", "GET"]
    assert [counts["damaged"] for _, _, counts in results] == [1, 0]
    assert with_content.outcome == ("active", "")
    # The second file replaced the first one completely.
    [size, sha256, _] = results[-1]
    stored = with_content.dav.files[FOLDER + with_content.files[-1]]
    assert (len(stored), hashlib.sha256(stored).hexdigest()) == (size, sha256)


def test_lasting_damage_is_read_twice_only(with_content, enabled, tmp_path, monkeypatch):
    real, calls = worker.write_backup, []
    monkeypatch.setattr(worker, "write_backup", lambda *args: calls.append(1) or real(*args))
    enabled.MEDIA_ROOT = str(tmp_path / "wrong")
    with_content.backup()
    assert len(calls) == 2


# A connection that is replaced or removed during a job


@pytest.mark.parametrize("disconnect", [False, True], ids=["replaced", "disconnected and connected again"])
@pytest.mark.parametrize("folder", [OTHER, FOLDER], ids=["other folder", "same folder"])
@pytest.mark.parametrize("during", ["PUT", "GET", "HEAD", "DELETE"])
def test_replaced_during_a_run(connected, during, folder, disconnect):
    connected.step()
    connected.backup()

    def replace():
        if disconnect:
            assert connected.account.send("DELETE").status_code == 204
        connected.connect(folder, keep=5)
        after.append((BackupConfig.objects.values().get(), list(BackupFile.objects.values())))

    after = []
    answer_once(connected.dav, during, replace)
    sent = connected.step() if during == "HEAD" else connected.backup()
    assert sent[-1] == during  # Nothing more was sent.
    assert after == [(BackupConfig.objects.values().get(), list(BackupFile.objects.values()))]
    assert connected.outcome == ("checking", "") and connected.row.keep == 5
    assert not any(path.startswith(OTHER) for _, path, _ in connected.dav.requests)
    # The new connection starts as usual, after deleting what the old one left in the same folder.
    leftover = ["DELETE"] * connected.row.files.filter(state="uploading").count()
    assert connected.step() == leftover + ["PUT", "GET", "DELETE"]
    assert connected.outcome == ("active", "")


@pytest.mark.parametrize("during", ["MKCOL", "PUT", "GET", "DELETE"])
def test_removed_during_a_check(cloud, during):
    cloud.connect("", nextcloud=True)
    answer_once(cloud.dav, during, lambda: cloud.account.send("DELETE"))
    order = ["MKCOL", "PUT", "GET", "DELETE"]
    assert cloud.step() == order[:order.index(during) + 1]
    assert not BackupConfig.objects.exists()


def test_removed_while_connecting_for_an_upload(connected, monkeypatch):
    files = dict(connected.dav.files)
    connect = webdav.socket.create_connection

    def slow(*args, **options):
        connected.account.send("DELETE")
        return connect(*args, **options)

    monkeypatch.setattr(webdav.socket, "create_connection", slow)
    assert connected.backup() == []  # Connected, but sent nothing.
    assert connected.dav.files == files
    assert not BackupConfig.objects.exists()


def test_replaced_before_the_result_of_a_failure(connected):
    def replace():
        connected.connect(OTHER)
        connected.dav.answer("PUT", 401)

    answer_once(connected.dav, "PUT", replace)
    assert connected.step() == ["PUT"]
    assert connected.outcome == ("checking", "") and connected.row.next_run_at


def test_lost_lease_stops_the_job(connected):
    BackupConfig.objects.update(next_run_at=timezone.now())
    ticket = worker.claim()
    BackupConfig.objects.update(lease_until=Now())
    second = worker.claim()
    assert second.lease_id != ticket.lease_id
    assert connected.watch(lambda: worker.process(ticket)) == []
    worker.fail(ticket, "timeout")
    assert connected.outcome == ("active", "") and worker.held(second) and not worker.held(ticket)
    assert connected.watch(lambda: worker.process(second)) == ["PUT", "GET"]


@pytest.mark.postgres_only  # SQLite in memory refuses a write while another thread uses the table.
def test_lease_is_extended_during_a_job(connected, monkeypatch):
    monkeypatch.setattr(worker, "RENEW_SECONDS", 0.2)

    def slow():
        BackupConfig.objects.update(lease_until=Now() + timedelta(seconds=1))
        sleep(2)

    answer_once(connected.dav, "PUT", slow)
    assert connected.step() == ["PUT", "GET"]
    assert connected.outcome == ("active", "")


def test_run_asked_for_during_a_run_is_not_lost(connected):
    # What a password change does. The running backup may still hold the old key.
    asked = timezone.now()

    def ask():
        BackupConfig.objects.update(next_run_at=asked)

    answer_once(connected.dav, "PUT", ask)
    connected.step()
    assert connected.outcome == ("active", "") and connected.row.next_run_at == asked
    assert connected.step() == ["HEAD"]


# Claiming


def test_which_job_is_next(connected, user_factory, signing_key, account):
    others = [test_owner.Account(account.client, user_factory(name), signing_key) for name in ("bob-login", "eve-login")]
    now = timezone.now()
    BackupConfig.objects.update(next_run_at=now - timedelta(hours=1))
    for other in others:
        assert other.connect().status_code == 204
    BackupConfig.objects.filter(pk=others[0].user.pk).update(next_run_at=now + timedelta(hours=1))
    # A check goes first, even when a backup has waited longer.
    first = worker.claim(checks_only=True)
    assert (first.user_id, first.check) == (others[1].user.pk, True)
    assert worker.claim(checks_only=True) is None
    second = worker.claim()
    assert (second.user_id, second.check) == (account.user.pk, False)
    assert worker.claim() is None
    # An expired lease means that the worker died.
    BackupConfig.objects.filter(pk=account.user.pk).update(lease_until=Now())
    assert worker.claim().user_id == account.user.pk


def test_disabled_account_gets_no_backups(connected):
    BackupConfig.objects.update(next_run_at=timezone.now())
    connected.account.user.is_active = False
    connected.account.user.save()
    assert worker.claim() is None


@pytest.mark.postgres_only
def test_a_job_is_claimed_once(connected):
    BackupConfig.objects.update(next_run_at=timezone.now())
    gate = Barrier(4)

    def claim(_):
        gate.wait(timeout=10)
        try:
            return worker.claim()
        finally:
            connections.close_all()

    with ThreadPoolExecutor(4) as pool:
        tickets = [ticket for ticket in pool.map(claim, range(4)) if ticket]
    assert len(tickets) == 1 and worker.held(tickets[0])


# The command


def test_once_does_everything_that_is_due(cloud):
    cloud.connect()
    call_command("cloud_backup_worker", once=True)
    assert cloud.outcome == ("active", "") and len(cloud.files) == 1
    requests = len(cloud.dav.requests)
    call_command("cloud_backup_worker", once=True)
    assert len(cloud.dav.requests) == requests


def test_purge_works_with_the_feature_off(connected, enabled):
    connected.step()
    files = dict(connected.dav.files)
    enabled.ETEBASE_CLOUD_BACKUP_ENABLED = False
    enabled.ETEBASE_CLOUD_BACKUP_KEYRING = ""
    out = StringIO()
    call_command("cloud_backup_worker", purge=True, stdout=out)
    assert out.getvalue() == "Deleted 1 stored connections.\n"
    assert not BackupConfig.objects.exists() and not BackupFile.objects.exists()
    assert connected.dav.files == files and CollectionItem.objects.exists()


def test_public_key_is_the_value_for_the_server(enabled):
    enabled.ETEBASE_CLOUD_BACKUP_ENABLED = False
    out = StringIO()
    call_command("cloud_backup_worker", public_key=True, stdout=out)
    assert out.getvalue().strip() == enabled.ETEBASE_CLOUD_BACKUP_PUBLIC_KEY
    assert sealing.parse_public_key(out.getvalue().strip())


@pytest.fixture
def notifications(connected, enabled, monkeypatch):
    enabled.ETEBASE_CLOUD_BACKUP_ALLOW_PRIVATE = False
    HostedAccount.objects.create(user=connected.account.user, legacy=False)
    monkeypatch.setenv("ETEBASE_HOSTED_PLAN_URL", "https://billing:8443/internal/hosted-access")
    monkeypatch.setenv("ETEBASE_HOSTED_PLAN_TOKEN", "a" * 64)
    monkeypatch.setenv("BACKUP_FAILURE_TOKEN", "b" * 64)
    monkeypatch.setenv("BACKUP_FAILURE_EMAIL_ENABLED", "true")
    monkeypatch.setattr(hosted, "_lookup", Mock(return_value="premium"))
    transport = Mock()
    monkeypatch.setattr(hosted, "HTTPSConnection", transport)
    dav = Mock()
    dav.put.side_effect = webdav.CloudError("unreachable")
    monkeypatch.setattr(worker, "WebDav", Mock(return_value=dav))
    return transport, dav


def test_failure_incident_retries_only_on_failed_runs_and_changes_after_recovery(connected, notifications):
    transport, dav = notifications
    peer = transport.return_value
    peer.getresponse.side_effect = [TimeoutError(), *(Mock(status=s) for s in (503, 429, 302, 400, 204, 204))]
    connected.step()
    connected.step()
    hosted._lookup.side_effect = hosted.unavailable()
    connected.step()
    hosted._lookup.side_effect = None
    assert connected.row.attempts == 2
    transport.assert_not_called()

    observed = []

    def committed(*args):
        row = connected.row
        observed.append((connection.in_atomic_block, row.attempts, row.lease_id))

    peer.request.side_effect = committed
    for count in range(1, 7):
        connected.step()
        assert observed[-1] == (False, count + 2, None)
        assert peer.request.call_count == peer.close.call_count == count
        assert connected.outcome == ("error", "unreachable")
    transport.assert_called_with("billing", 8443, timeout=5)
    first = peer.request.call_args
    assert all(call == first for call in peer.request.call_args_list)
    method, path, body, headers = first.args
    assert (method, path) == ("POST", "/internal/backup-failure")
    assert json.loads(body) == {"principal": str(connected.row.pk)}
    incident = headers["X-Backup-Incident"]
    assert re.fullmatch("[0-9a-f]{64}", incident)
    assert headers == {
        "Content-Type": "application/json", "Authorization": "Bearer " + "b" * 64, "X-Backup-Incident": incident,
    }

    dav.put.side_effect = None
    connected.step()
    assert connected.row.last_success_at and connected.row.attempts == 0
    connected.change()
    dav.put.side_effect = webdav.CloudError("unreachable")
    connected.step()
    connected.step()
    assert peer.request.call_count == 6
    connected.step()
    assert peer.request.call_count == 7
    assert peer.request.call_args.args[3]["X-Backup-Incident"] != incident


@pytest.mark.parametrize("reason", ["disabled", "self_host", "shared", "url", "setup", "plan", "deleting"])
def test_failure_notification_skips(connected, notifications, monkeypatch, reason):
    transport, _ = notifications
    BackupConfig.objects.update(attempts=2)
    if reason == "disabled":
        monkeypatch.delenv("BACKUP_FAILURE_EMAIL_ENABLED")
    elif reason == "self_host":
        monkeypatch.delenv("ETEBASE_HOSTED_PLAN_URL")
        monkeypatch.delenv("ETEBASE_HOSTED_PLAN_TOKEN")
    elif reason == "shared":
        monkeypatch.setenv("BACKUP_FAILURE_TOKEN", "a" * 64)
    elif reason == "url":
        monkeypatch.setenv("ETEBASE_HOSTED_PLAN_URL", "https://billing/internal/other")
    elif reason == "setup":
        BackupConfig.objects.update(checked=False)
    elif reason == "plan":
        hosted._lookup.return_value = "free"
    elif reason == "deleting":
        DeletionOperation.objects.create(
            operation_id=uuid4(), billing_id=uuid4(), principal=connected.row.pk,
            epoch=1, login_version=1, fingerprint="f" * 64, state="deleting",
        )
    connected.step()
    assert connected.row.attempts == 3
    transport.return_value.request.assert_not_called()


def test_disabled_notifications_preserve_plan_outage_backoff(connected, notifications, monkeypatch):
    monkeypatch.delenv("BACKUP_FAILURE_EMAIL_ENABLED")
    hosted._lookup.side_effect = hosted.unavailable()
    connected.step()
    connected.step()
    assert connected.row.attempts == 2
    assert connected.row.next_run_at >= timezone.now() + timedelta(minutes=59)
    notifications[0].return_value.request.assert_not_called()


@pytest.mark.parametrize("change", ["inactive", "replaced", "recovered", "excluded"])
def test_failure_notification_rechecks_owner_and_result(connected, notifications, change, settings):
    transport, _ = notifications
    BackupConfig.objects.update(attempts=3, state="error", error="unreachable")
    result = connected.row
    if change == "excluded":
        settings.ETEBASE_CLOUD_BACKUP_ONLY = "another@example.invalid"
    elif change == "inactive":
        worker.User.objects.filter(pk=result.pk).update(is_active=False)
    elif change == "replaced":
        BackupConfig.objects.update(generation=uuid4())
    else:
        BackupConfig.objects.update(attempts=0, state="active", last_success_at=timezone.now())
    worker._notify_failure(result)
    transport.return_value.request.assert_not_called()
