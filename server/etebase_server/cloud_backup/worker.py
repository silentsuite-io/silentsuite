"""One backup job at a time: check a new connection, or make a backup. Network calls run outside transactions.

A job holds a ticket. Every request to the user's cloud and every database write is tied to it, so a job whose
connection was replaced or removed sends nothing more and stores nothing.

Log the fixed code of a failure only, never an address, name, path or exception text.
"""

import hashlib
import json
import logging
import os
import re
import secrets
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timedelta
from io import BytesIO
from tempfile import TemporaryFile
from threading import Event, Thread
from uuid import UUID, uuid4

from django.conf import settings
from django.db import DatabaseError, close_old_connections, connection, transaction
from django.db.models import Exists, OuterRef, Q
from django.db.models.functions import Now
from django.utils import timezone

from etebase_server.django.models import DeletionOperation, HostedAccount
from etebase_server.fastapi import hosted
from etebase_server.fastapi.exceptions import HttpError
from etebase_server.hosted_caldav.keys import read_keyring
from etebase_server.myauth.models import get_typed_user_model

from . import control, gdrive
from .models import BackupConfig, BackupFile, BackupUser, PendingRevoke
from .sealing import open_moved, open_sealed, public_key, seal
from .snapshot import TooLarge, write_backup
from .webdav import BASE_SECONDS, BYTES_PER_SECOND, CloudError, WebDav

User = get_typed_user_model()
logger = logging.getLogger("etebase_server.cloud_backup")

LEASE = timedelta(seconds=120)
RENEW_SECONDS = 30
# The supervisor kills a job that takes longer.
RUN_SECONDS = 3600
CHECK_SECONDS = 120
# After these only the user can start the next try. Repeating a refused login would get our address,
# which all users share, blocked by their clouds.
FINAL = frozenset((
    "unauthorized", "not_found", "forbidden", "redirect", "invalid", "tls", "private_address", "full", "too_large",
    "plan", "expired",
))
RETRY_AFTER = (timedelta(minutes=15), timedelta(hours=1), timedelta(hours=4), timedelta(hours=24))
MAX_RETRY_AFTER_SECONDS = 3600
# Deletes that may fail in one clean-up before the rest is left for the next run.
FAILED_DELETES = 3
# Unfinished uploads we remember in order to delete them. Beyond that the oldest are forgotten.
LEFTOVERS = 10
# How long to try to give back a permission for a Google account. Then we only forget it.
REVOKE_FOR = timedelta(hours=24)


class Fenced(Exception):
    """The connection was replaced or removed, or the lease was lost. This job must not do anything more."""


@dataclass(frozen=True)
class Ticket:
    user_id: int
    generation: UUID
    lease_id: UUID
    planned: datetime  # The time this job was due.
    check: bool
    google: bool = False


def claim(checks_only=False):
    """Take one due job, connection checks first."""
    due = BackupConfig.objects.filter(
        Q(lease_until=None) | Q(lease_until__lte=Now()), next_run_at__lte=timezone.now(), user__is_active=True
    )
    names = control.only()
    if names is not None:
        due = due.filter(user__username__in=names)
    if checks_only:
        due = due.filter(checked=False)
    with transaction.atomic():
        row = due.select_for_update(skip_locked=True, of=("self",)).order_by("checked", "next_run_at").first()
        if row is None or not User.objects.select_for_update(skip_locked=True).filter(pk=row.pk, is_active=True).exists():
            return None
        ticket = Ticket(row.pk, row.generation, uuid4(), row.next_run_at, not row.checked, row.kind == "gdrive")
        BackupConfig.objects.filter(pk=row.pk).update(lease_id=ticket.lease_id, lease_until=Now() + LEASE)
    return ticket


def _mine(ticket):
    return BackupConfig.objects.filter(
        pk=ticket.user_id, generation=ticket.generation, lease_id=ticket.lease_id, lease_until__gt=Now(),
        user__is_active=True,
    )


def held(ticket):
    return _mine(ticket).exists()


@contextmanager
def _locked(ticket):
    """The connection's row for a write, locked so that it cannot be replaced or removed meanwhile."""
    with transaction.atomic():
        row = _mine(ticket).select_for_update(of=("self",)).first()
        if row is None:
            raise Fenced
        yield row


@contextmanager
def _ending(ticket):
    """The last write of a job. Gives the lease back."""
    with _locked(ticket) as row:
        # A password change or "Back up now" during the job asked for another run.
        asked = row.next_run_at if row.next_run_at != ticket.planned else None
        row.last_attempt_at = timezone.now()
        yield row
        if asked and row.next_run_at:
            row.next_run_at = min(asked, row.next_run_at)
        row.lease_id = row.lease_until = None
        row.save()


@contextmanager
def _kept(ticket):
    """Extend the lease while the job runs. A job that lost it finds out at its next request."""
    done = Event()

    def renew():
        while not done.wait(RENEW_SECONDS):
            try:
                if not _mine(ticket).update(lease_until=Now() + LEASE):
                    return
            except DatabaseError:
                pass  # The rest of the lease is left for another try.
            finally:
                connection.close()

    thread = Thread(target=renew, daemon=True)
    thread.start()
    try:
        yield
    finally:
        done.set()
        thread.join()


class _Job:
    def __init__(self, ticket):
        self.ticket = ticket
        self.config = _mine(ticket).select_related("user").first()
        if self.config is None:
            raise Fenced
        if not control.allowed(self.config.user):
            raise CloudError("plan")
        ring = read_keyring(settings.ETEBASE_CLOUD_BACKUP_KEYRING)
        self.public_key = public_key(ring)
        self.login = login = open_sealed(
            ring, self.config.key_version, self.config.user_id, self.config.generation, self.config.sealed,
        )
        if ticket.google:
            client = control.google()
            if client is None:
                raise CloudError("internal")  # The operator turned Google Drive off.
            self.cloud = gdrive.GoogleDrive(
                client, gdrive.client_secret(), login.get("refreshToken"), self.config.folder_id, self.guard
            )
            return
        self.cloud = WebDav(
            login["url"], login["username"], login["password"], nextcloud=login["nextcloud"],
            allow_private=settings.ETEBASE_CLOUD_BACKUP_ALLOW_PRIVATE, guard=self.guard,
        )

    def guard(self):
        if not held(self.ticket):
            raise Fenced

    def ask(self, method, *args):
        """Send one request. All of them go through here, so a replaced or removed job sends nothing more.

        For Google Drive one call can be several requests, and the client also calls guard() before each."""
        self.guard()
        return method(*args)

    def delete(self, file):
        """Delete one of our own files. Returns False if this cloud lets us add files but not delete them."""
        if not self.config.can_delete:
            return False
        try:
            self.ask(self.cloud.delete, file.remote_id if self.ticket.google else file.name)
            return True
        except CloudError as error:
            if error.code != "forbidden":
                raise
        self.config.can_delete = False
        with _locked(self.ticket) as row:
            row.can_delete = False
            row.save(update_fields=["can_delete"])
        return False

    def remove(self, file):
        """Delete a file of our ledger and forget it."""
        if self.delete(file):
            with _locked(self.ticket):
                file.delete()


def process(ticket):
    """Do the claimed job and store how it ended."""
    retry_after = None
    try:
        with _kept(ticket):
            job = _Job(ticket)
            if ticket.check:
                _check(job)
            else:
                _run(job)
        return
    except Fenced:
        return
    except CloudError as error:
        code, retry_after = error.code, error.retry_after
    except HttpError as error:
        if error.code == "hosted_unavailable" and os.environ.get("BACKUP_FAILURE_EMAIL_ENABLED") == "true":
            # A plan lookup outage should retry without counting as a failed backup.
            return fail(ticket, "internal", plan_unavailable=True)
        code = "internal"
    except TooLarge:
        code = "too_large"
    except Exception:
        code = "internal"  # The exception can hold a path or a name.
    fail(ticket, code, retry_after)


def fail(ticket, code, retry_after=None, *, plan_unavailable=False):
    try:
        close_old_connections()  # The failure may have been the database connection.
        with _ending(ticket) as row:
            row.state, row.error, row.damaged = "error", code, 0
            attempt = row.attempts + 1
            if not plan_unavailable:
                row.attempts = attempt
            if code in FINAL:
                row.next_run_at = None
            else:
                wait = RETRY_AFTER[min(attempt, len(RETRY_AFTER)) - 1]
                asked = timedelta(seconds=min(retry_after or 0, MAX_RETRY_AFTER_SECONDS))
                row.next_run_at = timezone.now() + max(wait, asked)
            if not ticket.check and code != "plan" and not plan_unavailable and row.attempts >= 3:
                transaction.on_commit(lambda: _notify_failure(row))
    except (Fenced, DatabaseError):
        return  # Without a database the lease runs out, and the job is taken again.
    logger.warning("cloud_backup=%s", code)


def _notify_failure(row):
    """Best effort. Only a later failed run can repeat this incident."""
    if os.environ.get("BACKUP_FAILURE_EMAIL_ENABLED") != "true":
        return
    try:
        token = os.environ.get("BACKUP_FAILURE_TOKEN", "")
        if not re.fullmatch("[0-9a-f]{64}", token) or not hosted.enabled() or not control.enabled():
            return
        peer, _, access_token = hosted.plan_peer()
        if token in (access_token, os.environ.get("CALENDAR_ACCESS_TOKEN"), os.environ.get("HOSTED_PLAN_TOKEN")):
            return
        # The lease has been released. Check that this is still the latest result for an active hosted owner.
        current = BackupConfig.objects.filter(
            pk=row.pk, generation=row.generation, checked=True, state="error", attempts=row.attempts,
            last_attempt_at=row.last_attempt_at, last_success_at=row.last_success_at, user__is_active=True,
            pk__in=HostedAccount.objects.filter(legacy=False).values("pk"),
        ).exclude(pk__in=DeletionOperation.objects.values("principal"))
        names = control.only()
        if names is not None:
            current = current.filter(user__username__in=names)
        if not current.exists():
            return
        incident = hashlib.sha256(f"{row.generation}:{row.last_success_at}".encode()).hexdigest()
        try:
            peer.request(
                "POST", "/internal/backup-failure", json.dumps({"principal": str(row.pk)}),
                {"Authorization": f"Bearer {token}", "Content-Type": "application/json", "X-Backup-Incident": incident},
            )
            if peer.getresponse().status == 204:
                return
        finally:
            peer.close()
    except Exception:
        pass  # Never log a token, account, response or exception text.
    logger.warning("cloud_backup=notification_failed")


def _random():
    return secrets.token_hex(6)


def _check(job):
    """Show that we can write, read back and delete in the folder, before any backup goes there."""
    if job.ticket.google:
        _sign_in(job)
        _find_folder(job)
    else:
        if job.cloud.address.make_folder:
            job.ask(job.cloud.make_folder)
        _delete_leftovers(job, failures=1)  # A check has little time.
        data = secrets.token_bytes(32)
        name = f"silentsuite-check-{_random()}"
        job.remove(_upload(job, name, BytesIO(data), len(data), hashlib.sha256(data).hexdigest()))
    with _ending(job.ticket) as row:
        row.state, row.error, row.damaged, row.attempts = "active", "", 0, 0
        row.checked = True
        row.next_run_at = timezone.now()


def _sign_in(job):
    """Exchange the code for the permission, store it sealed, and find out which Google account it is for."""
    drive = job.cloud
    if "code" in job.login:
        job.ask(drive.exchange, job.login["code"], job.login["codeVerifier"])
        try:
            if not drive.refresh_token or drive.scopes != {gdrive.SCOPE}:
                raise CloudError("unauthorized")
            # At once, because the code does not work again.
            with _locked(job.ticket) as row:
                row.key_version, row.sealed = job.public_key.version, seal(
                    job.public_key, row.pk, row.generation, {"kind": "gdrive", "refreshToken": drive.refresh_token}
                )
                row.save(update_fields=["key_version", "sealed"])
        except (Fenced, CloudError):
            _give_back(job)
            raise
    if not job.config.target_digest:
        digest = job.ask(drive.account_digest)
        with _locked(job.ticket) as row:
            row.target_digest = digest
            if digest != row.previous_digest:
                # Another account than before. What we uploaded there stays there.
                row.files.all().delete()
                row.last_success_at = row.last_size = row.folder_id = drive.folder_id = None
            row.save(update_fields=["target_digest", "last_success_at", "last_size", "folder_id"])


def _give_back(job):
    """The connection was replaced or removed during the exchange, or this is not the permission we asked for.

    Not revoked right here, because that would also end a newer permission for the same Google account.
    """
    drive = job.cloud
    drive.guard = lambda: None  # This one question belongs to the permission, not to the connection.
    try:
        digest = drive.account_digest()
    except CloudError:
        digest = ""
    PendingRevoke.objects.create(
        user_id=job.ticket.user_id, account_digest=digest, key_version=job.public_key.version,
        sealed=seal(job.public_key, job.ticket.user_id, job.ticket.generation, {"refreshToken": drive.revocable}),
    )


def _find_folder(job):
    """Make our folder in Google Drive unless it is there. The user may have deleted it, or renamed or moved it."""
    drive = job.cloud
    if job.ask(drive.has_folder):
        return
    drive.folder_id = job.ask(drive.new_id)
    # Stored first, so a folder whose creation is interrupted is found again.
    with _locked(job.ticket) as row:
        row.folder_id = drive.folder_id
        row.save(update_fields=["folder_id"])
    job.ask(drive.make_folder)


def _run(job):
    user, max_bytes = job.config.user, settings.ETEBASE_CLOUD_BACKUP_MAX_BYTES
    # The file has no name on disk, so nothing is left behind even when this process is killed.
    with TemporaryFile(dir=settings.ETEBASE_CLOUD_BACKUP_SPOOL_DIR or None) as spool:
        size, sha256, counts = write_backup(user, spool, max_bytes)
        if counts["damaged"]:
            # Files can be purged between reading the rows and the files. A new snapshot settles that.
            spool.seek(0)
            spool.truncate()
            size, sha256, counts = write_backup(user, spool, max_bytes)
        damaged = counts["damaged"]
        # An upload and a download at the slowest speed we accept must fit in the time of one run.
        if 2 * (BASE_SECONDS + size / BYTES_PER_SECOND) + 300 > RUN_SECONDS:
            raise TooLarge
        _delete_leftovers(job)
        newest = job.config.files.filter(state="verified").order_by("-pk").first()
        if newest is None or newest.sha256 != sha256 or not _still_there(job, newest):
            name = f"silentsuite-backup-{timezone.now():%Y%m%dT%H%M%SZ}-{_random()}.ssbackup"
            file = _upload(job, name, spool, size, sha256, damaged)
            with _locked(job.ticket):
                file.state = "verified"
                file.save(update_fields=["state"])
    try:
        _prune(job, damaged)
    except CloudError:
        pass  # The new copy is safe, so the run succeeded. The next one deletes what is still too much.
    with _ending(job.ticket) as row:
        now = timezone.now()
        row.attempts, row.damaged = 0, damaged
        if damaged:
            row.state, row.error = "error", "damaged"
        else:
            row.state, row.error = "active", ""
            row.last_success_at, row.last_size = now, size
        row.next_run_at = _next_slot(job.ticket.planned, row.interval_days, now)


def _next_slot(planned, days, now):
    """The first planned time in the future, so an outage is not followed by a series of runs."""
    step = timedelta(days=days)
    return planned + step * max(1, (now - planned) // step + 1)


def _still_there(job, file):
    try:
        return job.ask(job.cloud.size, file.remote_id if job.ticket.google else file.name) == file.size
    except CloudError as error:
        if error.code in ("not_found", "forbidden"):
            return False  # The user deleted it, or the server refuses the question. An upload settles both.
        raise


def _upload(job, name, stream, size, sha256, damaged=0):
    remote_id = None
    if job.ticket.google:
        _find_folder(job)
        remote_id = job.ask(job.cloud.new_id)
    # Stored first, so the next job finds and deletes what an interrupted upload left behind.
    with _locked(job.ticket) as row:
        file = row.files.create(name=name, size=size, sha256=sha256, damaged=damaged, remote_id=remote_id)
    if job.ticket.google:
        job.ask(job.cloud.put, remote_id, name, stream)
        good = job.ask(job.cloud.matches, remote_id, size, sha256, stream)
    else:
        job.ask(job.cloud.put, name, stream)
        good = job.ask(job.cloud.matches, name, size, sha256)
    if not good:
        job.remove(file)
        raise CloudError("internal")
    return file


def _clean_up(job, files, failures=FAILED_DELETES):
    """Delete files of our ledger. One that cannot be deleted right now stays in it for the next run."""
    for file in files:
        try:
            job.remove(file)
        except CloudError as error:
            # Anything else, such as a refused login, also applies to every other request.
            if error.code not in ("unreachable", "not_found"):
                raise
            failures -= 1
            if not failures:
                return


def _delete_leftovers(job, failures=FAILED_DELETES):
    unfinished = job.config.files.filter(state="uploading").order_by("-pk")
    _clean_up(job, unfinished, failures)
    with _locked(job.ticket):
        BackupFile.objects.filter(pk__in=[file.pk for file in unfinished.all()[LEFTOVERS:]]).delete()


def _prune(job, damaged):
    """Delete the oldest copies above the user's limit. A run with missing data deletes no complete copy."""
    schedule = BackupConfig.objects.values_list("interval_days", "keep").filter(pk=job.ticket.user_id).first()
    if schedule is None:
        raise Fenced
    interval, keep = schedule
    files = list(job.config.files.filter(state="verified").order_by("pk"))
    incomplete = [file for file in files if file.damaged]
    complete = [file for file in files if not file.damaged]
    candidates = incomplete if damaged else incomplete + complete
    remove = candidates[:max(0, len(candidates) - keep)]
    # An old upload can still be yesterday’s state. Age it from the next version, not its upload.
    if (interval, keep) == (1, 7):
        cutoff = timezone.now() - timedelta(days=7)
        remaining = candidates[len(remove):]
        for file, newer in zip(remaining, remaining[1:]):
            if newer.created_at <= cutoff and file.created_at <= cutoff:
                remove.append(file)
    _clean_up(job, remove)


def revoke_next():
    """Give back one permission for a Google account that we no longer use. Returns False if none is due."""
    now = timezone.now()
    google = BackupConfig.objects.filter(kind="gdrive")
    # A new connection that has not shown yet which account it is for. Its check tells within seconds.
    undecided = Q(target_digest="", next_run_at__isnull=False)
    with transaction.atomic():
        row = (
            PendingRevoke.objects.filter(next_try_at__lte=now)
            .exclude(user_id__in=google.filter(undecided).values("pk"), created_at__gt=now - REVOKE_FOR)
            .select_for_update(skip_locked=True).order_by("next_try_at").first()
        )
        if row is None:
            return False
        row.attempts += 1
        end = row.created_at + REVOKE_FOR
        row.next_try_at = now + RETRY_AFTER[min(row.attempts, len(RETRY_AFTER)) - 1]
        if now < end:
            row.next_try_at = min(row.next_try_at, end)
        row.save(update_fields=["attempts", "next_try_at"])
    # Google ends every permission this account gave us, not only this one. So one that is still in use, also by
    # another user, stays, and so does one that we cannot tell apart from the user's present connection.
    present = Q(target_digest=row.account_digest) if row.account_digest else Q(pk=row.user_id)
    try:
        if not google.filter(present | Q(pk=row.user_id) & undecided).exists():
            ring = read_keyring(settings.ETEBASE_CLOUD_BACKUP_KEYRING)
            # A code that was never exchanged gave us nothing to end, and soon stops working.
            token = open_moved(ring, row.key_version, row.user_id, row.sealed).get("refreshToken")
            if token:
                gdrive.revoke(token)
    except Exception:
        logger.warning("cloud_backup=cannot_revoke")  # The exception can hold a path.
        if now < end:
            return True
    row.delete()
    return True


def sweep():
    """Delete what is left of accounts that an older server image deleted without knowing these tables."""
    orphan = ~Exists(User.objects.filter(pk=OuterRef("user_id")))
    BackupConfig.objects.filter(orphan).delete()
    BackupUser.objects.filter(orphan).delete()
    BackupFile.objects.filter(~Exists(BackupConfig.objects.filter(pk=OuterRef("config_id")))).delete()


def purge():
    """Delete every stored login and the lists of uploaded files. The files in the users' clouds stay.

    This also works without the keyring, so permissions for Google accounts are forgotten and not given back.
    """
    with transaction.atomic():
        count = BackupConfig.objects.count()
        BackupConfig.objects.all().delete()
        BackupFile.objects.all().delete()
        PendingRevoke.objects.all().delete()
    return count
