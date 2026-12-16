"""One-shot gate management for the isolated calendar worker."""

import json
import re
from datetime import timedelta

from django.core.management.base import CommandError
from django.db import connection, transaction
from django.db.migrations.executor import MigrationExecutor
from django.utils import timezone

from . import config, worker
from .models import DeploymentGate, Discovery, Job, Operation, Resource, Source


def add_arguments(parser):
    parser.allow_abbrev = False
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--status", action="store_true", help="Report the gate generation and heartbeat freshness.")
    modes.add_argument("--rollback", action="store_true", help="Stop admission and fence all existing work.")
    modes.add_argument("--enable-generation", metavar="N", help="Enable an empty installation at disabled generation N.")


def _enable(expected):
    # Leave room for both this transition and a subsequent rollback.
    if not re.fullmatch(r"[0-9]{1,19}", str(expected)) or int(expected) > 2**63 - 3:
        raise CommandError("Expected a nonnegative decimal generation.")
    if not config.configured():
        raise CommandError("Hosted calendar configuration is incomplete.")
    executor = MigrationExecutor(connection)
    executor.loader.check_consistent_history(connection)
    if executor.migration_plan(executor.loader.graph.leaf_nodes()):
        raise CommandError("Apply pending migrations before enabling hosted calendars.")

    with transaction.atomic():
        gate = DeploymentGate.objects.select_for_update().filter(pk=1).first()
        if not gate or gate.enabled or gate.heartbeat is not None or gate.generation != int(expected):
            raise CommandError("Expected a disabled gate at the requested generation with no heartbeat.")
        # Reopening retained provider data needs a separate recovery procedure.
        if any(model.objects.exists() for model in (Discovery, Job, Operation, Resource, Source)):
            raise CommandError("Hosted calendar storage must be empty.")
        gate.generation += 1
        gate.enabled = True
        gate.save(update_fields=["enabled", "generation"])


def handle_command(options, stdout):
    expected = options.get("enable_generation")
    status = options.get("status", False)
    rollback = options.get("rollback", False)
    # Programmatic call_command keyword arguments can bypass argparse's exclusion.
    if sum((status, rollback, expected is not None)) > 1:
        raise CommandError("Choose only one hosted calendar operation.")
    if status:
        gate = DeploymentGate.objects.filter(pk=1).first()
        if not gate:
            raise CommandError("Hosted calendar gate is missing.")
        now = timezone.now()
        fresh = gate.heartbeat is not None and now - timedelta(minutes=2) <= gate.heartbeat <= now
        stdout.write(json.dumps({
            "enabled": gate.enabled, "heartbeat_fresh": fresh, "generation": gate.generation,
        }, separators=(",", ":")))
    elif rollback:
        worker.rollback()
        stdout.write("Hosted calendar admission disabled.")
    elif expected is not None:
        _enable(expected)
        stdout.write("Hosted calendar admission enabled. Start the worker separately.")
    else:
        return False
    return True
