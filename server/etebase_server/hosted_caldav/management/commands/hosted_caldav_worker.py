"""Supervisor for the isolated Linux worker container."""

import multiprocessing
import time

from django.core.management.base import BaseCommand, CommandError


def _run(deadline, maintenance, renew, generation):
    # Spawned processes must initialize Django before importing hosted models.
    import django

    django.setup()
    from django.db import close_old_connections
    from django.db.models.functions import Now

    from ... import config, renewal, worker
    from ...models import DeploymentGate

    gate = DeploymentGate.objects.filter(pk=1, enabled=True, generation=generation)
    next_tick = 0
    while multiprocessing.parent_process().is_alive():
        deadline.value = time.monotonic() + 50
        try:
            close_old_connections()
            # A missing heartbeat on first launch doesn't invalidate this group.
            if not gate.exists():
                return
            if renew:
                # A provider step can outlast the entire renewal window. This
                # child never polls providers or extends their heartbeat.
                started = time.monotonic()
                busy = renewal.run_once(generation)
                time.sleep(max(0, started + 0.1 - time.monotonic()) if busy else 1)
                continue
            if time.monotonic() >= next_tick:
                if not config.configured():
                    return
                if maintenance:
                    worker.cleanup(generation)
                if not gate.update(heartbeat=Now()):
                    return
                next_tick = time.monotonic() + 30
            ticket = worker.claim(generation, start_before=deadline.value - 25)
            if ticket is None:
                time.sleep(1)
            else:
                worker.process(ticket)
        except Exception:
            # Don't propagate tracebacks containing provider data. A failed claim expires by DB time.
            time.sleep(2)


class Command(BaseCommand):
    help = "Run the isolated hosted calendar worker or manage its admission gate."
    requires_system_checks = []

    def add_arguments(self, parser):
        from ... import operator

        operator.add_arguments(parser)

    def handle(self, *args, **options):
        from django.db import DatabaseError, close_old_connections

        from ... import config, operator, renewal
        from ...models import DeploymentGate

        if operator.handle_command(options, self.stdout):
            return
        gate = DeploymentGate.objects.filter(pk=1, enabled=True)
        generation = gate.values_list("generation", flat=True).first()
        if generation is None or not config.configured():
            raise CommandError("Hosted calendar worker is disabled.")
        context = multiprocessing.get_context("spawn")
        children = {}
        count = 5 if renewal.configured() else 4
        try:
            while True:
                for index in range(count):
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
                    try:
                        close_old_connections()
                        if not gate.filter(generation=generation).exists():
                            return
                    except DatabaseError:
                        # Keep supervising the other children during an outage.
                        continue
                    deadline = context.Value("d", time.monotonic() + 50, lock=False)
                    process = context.Process(target=_run, args=(deadline, index == 0, index == 4, generation))
                    process.start()
                    children[index] = process, deadline
                time.sleep(0.25)
        finally:
            for process, _ in children.values():
                if process.is_alive():
                    process.kill()
                process.join()
