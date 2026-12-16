"""Supervisor for the isolated Linux worker container."""

import multiprocessing
import time

from django.core.management.base import BaseCommand, CommandError


def _run(deadline, maintenance):
    # Spawned processes must initialize Django before importing hosted models.
    import django

    django.setup()
    from django.db import close_old_connections
    from django.db.models.functions import Now

    from ... import config, worker
    from ...models import DeploymentGate

    next_tick = 0
    while multiprocessing.parent_process().is_alive():
        deadline.value = time.monotonic() + 50
        try:
            close_old_connections()
            if time.monotonic() >= next_tick:
                if not config.configured():
                    return
                if maintenance:
                    worker.cleanup()
                if not DeploymentGate.objects.filter(pk=1, enabled=True).update(heartbeat=Now()):
                    return
                next_tick = time.monotonic() + 30
            ticket = worker.claim()
            if ticket is None:
                time.sleep(1)
            else:
                worker.process(ticket)
        except Exception:
            # Don't propagate tracebacks containing provider data. A failed claim expires by DB time.
            time.sleep(2)


class Command(BaseCommand):
    help = "Run the isolated hosted calendar worker, or fence admission and queued jobs with --rollback."
    requires_system_checks = []

    def add_arguments(self, parser):
        parser.add_argument("--rollback", action="store_true", help="Stop admission and fence all existing work.")

    def handle(self, *args, **options):
        from ... import config, worker
        from ...models import DeploymentGate

        if options["rollback"]:
            worker.rollback()
            self.stdout.write("Hosted calendar admission disabled.")
            return
        if not config.configured() or not DeploymentGate.objects.filter(pk=1, enabled=True).exists():
            raise CommandError("Hosted calendar worker is disabled.")
        context = multiprocessing.get_context("spawn")
        children = {}
        try:
            while True:
                for index in range(4):
                    if index in children:
                        process, deadline = children[index]
                        if process.is_alive() and deadline.value > time.monotonic():
                            continue
                        if process.is_alive():
                            # Provider signal timers are per exchange. Enforce the shorter
                            # whole-job deadline externally, even if a syscall is stuck.
                            process.kill()
                        process.join()
                        if process.exitcode == 0:
                            return
                    deadline = context.Value("d", time.monotonic() + 50, lock=False)
                    process = context.Process(target=_run, args=(deadline, index == 0))
                    process.start()
                    children[index] = process, deadline
                time.sleep(0.25)
        finally:
            for process, _ in children.values():
                if process.is_alive():
                    process.kill()
                process.join()
