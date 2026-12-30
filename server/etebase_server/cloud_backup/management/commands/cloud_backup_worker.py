"""Supervisor of the backup worker. Its child processes do the jobs, so a stuck one can be killed."""

import multiprocessing
import os
import signal
import sys
import time
from threading import Thread

from django.core.management.base import BaseCommand, CommandError

IDLE_SECONDS = 2
LOOK_SECONDS = 2
SWEEP_SECONDS = 3600


def _child(jobs, checks_only):
    # A spawned process must set up Django before importing models.
    import django

    django.setup()
    from django.db import close_old_connections

    from ... import worker

    def end_with_parent():
        multiprocessing.parent_process().join()
        os._exit(1)

    Thread(target=end_with_parent, daemon=True).start()
    failing = False
    while True:
        try:
            close_old_connections()
            ticket = worker.claim(checks_only)
            failing = False
            if ticket is not None:
                jobs.send(ticket)
                try:
                    worker.process(ticket)
                finally:
                    jobs.send(None)
                continue
            if worker.revoke_next():
                continue
        except Exception:
            # Usually the database. A traceback could hold a user's data. Say it once, not at every try.
            if not failing:
                worker.logger.error("cloud_backup=cannot_claim")
            failing = True
        time.sleep(IDLE_SECONDS)


class _Slot:
    def __init__(self, context, checks_only):
        self.jobs, writer = context.Pipe(duplex=False)
        self.process = context.Process(target=_child, args=(writer, checks_only))
        self.process.start()
        writer.close()
        self.ticket = None
        self.deadline = 0

    def refresh(self):
        """Read which job the child has now."""
        from ... import worker

        try:
            while self.jobs.poll():
                self.ticket = self.jobs.recv()
                if self.ticket:
                    limit = worker.CHECK_SECONDS if self.ticket.check else worker.RUN_SECONDS
                    self.deadline = time.monotonic() + limit
        except (EOFError, OSError):
            pass  # The child has ended.

    def kill(self):
        self.process.kill()
        self.process.join()


class Command(BaseCommand):
    help = "Make the automatic backups that are due. Needs the backup keyring."
    requires_system_checks = []

    def add_arguments(self, parser):
        parser.add_argument("--children", type=int, default=3, help="processes; the first only checks new connections")
        parser.add_argument("--once", action="store_true", help="do what is due in this process and stop")
        parser.add_argument("--purge", action="store_true", help="delete all stored logins and stop")
        parser.add_argument(
            "--public-key", action="store_true", help="print the value for ETEBASE_CLOUD_BACKUP_PUBLIC_KEY and stop"
        )

    def handle(self, *args, **options):
        from django.conf import settings

        from etebase_server.hosted_caldav.keys import KeyUnavailable, read_keyring

        from ... import control, gdrive, sealing, worker

        # Works with the feature turned off, when it is needed most.
        if options["purge"]:
            self.stdout.write(f"Deleted {worker.purge()} stored connections.")
            return
        if not options["public_key"] and not control.enabled():
            raise CommandError("Automatic backups are not enabled on this server.")
        try:
            ring = read_keyring(settings.ETEBASE_CLOUD_BACKUP_KEYRING)
        except KeyUnavailable:
            raise CommandError("Cannot load the backup keyring.") from None
        if control.google() and not options["public_key"]:
            try:
                gdrive.client_secret()
            except KeyUnavailable:
                raise CommandError("Cannot load the Google client secret.") from None
        if options["public_key"]:
            self.stdout.write(str(sealing.public_key(ring)))
        elif options["once"]:
            worker.sweep()
            while ticket := worker.claim():
                worker.process(ticket)
            while worker.revoke_next():
                pass
        elif options["children"] < 2:
            raise CommandError("At least 2 children: the first one only checks new connections.")
        else:
            _supervise(options["children"])


def _supervise(count):
    from django.db import DatabaseError, close_old_connections

    from ... import worker

    # Without a handler the first process of a container ignores this signal.
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    context = multiprocessing.get_context("spawn")
    slots = []
    next_look = next_sweep = 0
    try:
        for index in range(count):
            slots.append(_Slot(context, index == 0))
        while True:
            now = time.monotonic()
            looking = now >= next_look
            if looking:
                next_look = now + LOOK_SECONDS
            if now >= next_sweep:
                next_sweep = now + SWEEP_SECONDS
                try:
                    close_old_connections()
                    worker.sweep()
                except DatabaseError:
                    pass
            for index, slot in enumerate(slots):
                slot.refresh()
                code = None
                if not slot.process.is_alive():
                    code = "internal"
                elif slot.ticket and time.monotonic() >= slot.deadline:
                    code = "timeout"
                elif not (looking and slot.ticket and _lost(slot.ticket)):
                    continue
                slot.kill()
                slot.refresh()  # It may have finished just before.
                if code and slot.ticket:
                    worker.fail(slot.ticket, code)
                if code == "internal":
                    time.sleep(1)  # A child that cannot start must not be started in a tight loop.
                slots[index] = _Slot(context, index == 0)
            time.sleep(0.25)
    finally:
        for slot in slots:
            slot.kill()


def _lost(ticket):
    """Whether the connection was replaced or removed. Killing the child also ends an upload under way."""
    from django.db import DatabaseError, close_old_connections

    from ... import worker

    if ticket.google and ticket.check:
        # It may have just received a permission that it still has to give back. It sends nothing large, and stops
        # by itself at its next request.
        return False
    try:
        close_old_connections()
        return not worker.held(ticket)
    except DatabaseError:
        return False
