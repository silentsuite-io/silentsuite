"""The real worker command with its child processes, on PostgreSQL, against a real WebDAV server.

These tests kill, stop and starve actual processes. Job results are covered in test_worker.py.
"""

import os
import signal
import subprocess
import sys
from datetime import timedelta
from pathlib import Path
from threading import Event
from time import monotonic, sleep

import pytest
from django.db import connection
from django.utils import timezone

from . import test_owner, test_worker, worker
from .models import BackupConfig

pytestmark = [pytest.mark.postgres_only, pytest.mark.django_db(transaction=True)]
enabled = test_owner.enabled
client = test_owner.client
account = test_owner.account
user_factory = test_owner.user_factory
user_salt = test_owner.user_salt
signing_key = test_owner.signing_key
login_pubkey = test_owner.login_pubkey
encryption_pubkey = test_owner.encryption_pubkey
cloud = test_worker.cloud

SERVER = Path(__file__).parents[2]
# The real command, except that its supervisor kills sooner.
IMPATIENT = """
import sys, django
django.setup()
from django.core.management import call_command
from etebase_server.cloud_backup import worker
worker.CHECK_SECONDS = worker.RUN_SECONDS = 4
call_command("cloud_backup_worker")
"""


def until(condition, seconds=40):
    end = monotonic() + seconds
    while not (result := condition()):
        assert monotonic() < end, "This did not happen in time"
        sleep(0.1)
    return result


def alive(pid):
    try:
        return Path(f"/proc/{pid}/stat").read_text().rpartition(")")[2].split()[0] != "Z"
    except (FileNotFoundError, ProcessLookupError):
        return False


class Worker:
    def __init__(self, process, log):
        self.process, self.log = process, log

    @property
    def children(self):
        """The processes that do the jobs, without the helper that Python starts next to them."""
        found = []
        for pid in Path(f"/proc/{self.process.pid}/task/{self.process.pid}/children").read_text().split():
            try:
                if b"spawn_main" in Path(f"/proc/{pid}/cmdline").read_bytes():
                    found.append(int(pid))
            except FileNotFoundError:
                pass
        return found


@pytest.fixture
def start(enabled, client, tmp_path):
    started = []

    def run(*command):
        log = tmp_path / "worker.log"
        environment = {
            **os.environ,
            "ETEBASE_TEST_POSTGRES_DB": connection.settings_dict["NAME"],
            "DJANGO_MEDIA_ROOT": enabled.MEDIA_ROOT,
            "ETEBASE_CLOUD_BACKUP_ENABLED": "1",
            "ETEBASE_CLOUD_BACKUP_ALLOW_PRIVATE": "1",
            "ETEBASE_CLOUD_BACKUP_KEYRING": enabled.ETEBASE_CLOUD_BACKUP_KEYRING,
            "ETEBASE_CLOUD_BACKUP_SPOOL_DIR": str(tmp_path),
        }
        with log.open("wb") as output:
            process = subprocess.Popen(
                [sys.executable, *(command or ("manage.py", "cloud_backup_worker"))],
                cwd=SERVER, env=environment, stdout=output, stderr=subprocess.STDOUT,
            )
        started.append(Worker(process, log))
        return started[-1]

    yield run
    for item in started:
        children = item.children if item.process.poll() is None else []
        item.process.kill()
        item.process.wait()
        until(lambda: not any(map(alive, children)))
        text = item.log.read_text()
        # The code of a failure, and nothing else.
        assert all(line.startswith("cloud_backup=") for line in text.splitlines()), text


class Hanging:
    """Holds requests of one method for matching files until the client goes away."""

    def __init__(self, dav, method, word):
        self.held = []  # One event for each request, set when its connection has ended.

        def reply(handler):
            body = handler.rfile.read(int(handler.headers.get("Content-Length", 0)))
            if word not in handler.path:
                dav.files[handler.path] = body
                return handler.reply(201)
            gone = Event()
            self.held.append(gone)
            handler.connection.settimeout(60)
            try:
                handler.connection.recv(1)
            except OSError:
                pass
            gone.set()
            handler.close_connection = True

        dav.answers[method] = reply


def outcome():
    return BackupConfig.objects.values_list("state", "error").get()


def test_backups_run_and_stop_cleanly(cloud, start, tmp_path):
    running = start()
    cloud.connect(keep=2)
    until(lambda: cloud.row.last_success_at)
    assert outcome() == ("active", "") and len(cloud.files) == 1
    assert [method for method, _, _ in cloud.dav.requests] == ["PUT", "GET", "DELETE", "PUT", "GET"]
    # "Back up now" with new data.
    cloud.change()
    assert cloud.account.send("POST", "run/").status_code == 204
    until(lambda: len(cloud.files) == 2 and cloud.row.lease_id is None)
    children = running.children
    assert len(children) == 3
    running.process.send_signal(signal.SIGTERM)
    assert running.process.wait(timeout=20) == 0
    until(lambda: not any(map(alive, children)))
    # Nothing is left on the worker's disk.
    assert not [path for path in tmp_path.iterdir() if path.is_file() and path.name not in ("keyring", "worker.log")]


@pytest.mark.parametrize("again", [False, True], ids=["disconnected", "connected again"])
def test_upload_under_way_ends_when_the_connection_is_removed(cloud, start, again):
    hanging = Hanging(cloud.dav, "PUT", test_worker.FOLDER + "silentsuite-backup-")
    start()
    cloud.connect()
    [gone] = until(lambda: hanging.held)
    requests = len(cloud.dav.requests)
    assert cloud.account.send("DELETE").status_code == 204
    if again:
        cloud.connect(test_worker.OTHER)
    assert gone.wait(10)
    if again:
        until(lambda: cloud.row.last_success_at)
        assert outcome() == ("active", "") and cloud.row.files.get().state == "verified"
    else:
        sleep(3)
        assert not BackupConfig.objects.exists()
    later = [path for _, path, _ in cloud.dav.requests[requests:]]
    assert all(path.startswith(test_worker.OTHER) for path in later) and bool(later) == again


@pytest.mark.parametrize("job", ["check", "backup"])
def test_job_that_takes_too_long_is_killed(cloud, start, job):
    hanging = Hanging(cloud.dav, "PUT", f"silentsuite-{job}-")
    start("-c", IMPATIENT)
    cloud.connect()
    [gone] = until(lambda: hanging.held)
    assert gone.wait(15)
    until(lambda: outcome() == ("error", "timeout"))
    row = cloud.row
    assert row.checked == (job == "backup") and row.attempts == 1 and row.lease_id is None
    wait = row.next_run_at - timezone.now()
    assert timedelta(minutes=14) < wait <= timedelta(minutes=15)
    assert row.last_success_at is None
    # The next try, by a new process.
    del cloud.dav.answers["PUT"]
    BackupConfig.objects.update(next_run_at=timezone.now())
    until(lambda: cloud.row.last_success_at)
    assert len(cloud.files) == 1 and cloud.row.files.get().state == "verified"


def test_child_that_dies_is_replaced(cloud, start):
    hanging = Hanging(cloud.dav, "PUT", "silentsuite-backup-")
    running = start()
    cloud.connect()
    until(lambda: hanging.held)
    before = running.children
    for pid in before:
        os.kill(pid, signal.SIGKILL)
    until(lambda: outcome() == ("error", "internal"))
    assert cloud.row.attempts == 1 and cloud.row.lease_id is None
    del cloud.dav.answers["PUT"]
    BackupConfig.objects.update(next_run_at=timezone.now())
    until(lambda: cloud.row.last_success_at)
    until(lambda: len(running.children) == 3)
    assert not set(before) & set(running.children)


def test_children_that_cannot_claim_say_so_once(cloud, start):
    cloud.connect()

    def rename(old, new):
        with connection.cursor() as cursor:
            cursor.execute(f"ALTER TABLE {old} RENAME TO {new}")

    rename("cloud_backup_backupconfig", "hidden_backupconfig")
    try:
        running = start()
        until(lambda: running.log.read_text().count("cloud_backup=cannot_claim\n") == 3)  # Once for each child.
        sleep(5)
        assert running.log.read_text().count("cannot_claim") == 3
    finally:
        rename("hidden_backupconfig", "cloud_backup_backupconfig")
    until(lambda: cloud.row.last_success_at)
    assert running.log.read_text().count("cannot_claim") == 3


def test_a_new_connection_is_checked_while_all_backups_are_busy(cloud, start, user_factory, signing_key):
    hanging = Hanging(cloud.dav, "PUT", "silentsuite-backup-")
    clouds = [cloud]
    for name in ("bob-login", "eve-login"):
        user = user_factory(name)
        clouds.append(test_worker.Cloud(cloud.dav, test_owner.Account(cloud.account.client, user, signing_key)))
    start()
    for busy in clouds[:2]:
        busy.connect()
    until(lambda: len(hanging.held) == 2)
    clouds[2].connect()
    until(lambda: clouds[2].row.checked)
    sleep(3)
    # Its backup waits for a free process. The two uploads were not disturbed.
    assert clouds[2].row.lease_id is None and clouds[2].row.last_attempt_at
    assert len(hanging.held) == 2 and not any(gone.is_set() for gone in hanging.held)


def test_children_end_with_their_parent(cloud, start):
    hanging = Hanging(cloud.dav, "PUT", "silentsuite-backup-")
    running = start()
    cloud.connect()
    [gone] = until(lambda: hanging.held)
    children = running.children
    running.process.kill()
    assert gone.wait(10)
    until(lambda: not any(map(alive, children)), seconds=10)
    # The next worker takes the job again when the lease has run out, and removes the unfinished file.
    del cloud.dav.answers["PUT"]
    [unfinished] = cloud.row.files.all()
    BackupConfig.objects.update(lease_until=timezone.now() - timedelta(seconds=1))
    start()
    until(lambda: cloud.row.last_success_at)
    assert cloud.row.files.get().name != unfinished.name
    assert ("DELETE", test_worker.FOLDER + unfinished.name) in [request[:2] for request in cloud.dav.requests]
    assert worker.claim() is None
