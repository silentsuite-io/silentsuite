from django.core.management.base import BaseCommand, CommandError
from django.db import transaction

from ...keys import KeyUnavailable, load_keyring, seal, unseal
from ...models import Discovery, Operation, Resource, Source

SEALED_MODELS = (Source, Discovery, Resource, Operation)


class Command(BaseCommand):
    help = (
        "After switching all writers and draining old requests, re-encrypt hosted calendar rows. "
        "Keep the old readers until verification succeeds and retain old keys for backup recovery."
    )

    def add_arguments(self, parser):
        parser.add_argument("--batch-size", type=int, default=16)

    def handle(self, *args, **options):
        limit = options["batch_size"]
        if not 1 <= limit <= 100:
            raise CommandError("Choose a batch size between 1 and 100.")
        try:
            ring = load_keyring()
            for model in SEALED_MODELS:
                rows = model.objects.exclude(key_version=ring.active).order_by("pk")
                if model in (Resource, Operation):
                    rows = rows.select_related("source")
                # Commit only complete batches. Resume after an interruption by
                # selecting the remaining old versions, never rewriting active rows.
                remaining = rows
                while True:
                    with transaction.atomic():
                        batch = list(remaining.select_for_update(of=("self",))[:limit])
                        if not batch:
                            break
                        for row in batch:
                            seal(row, unseal(row, ring=ring), ring=ring)
                            row.save(update_fields=["key_version", "nonce", "ciphertext"])
                        remaining = rows.filter(pk__gt=batch[-1].pk)
            if load_keyring() != ring or any(
                model.objects.exclude(key_version=ring.active).exists() for model in SEALED_MODELS
            ):
                raise CommandError("Keyring or writers changed during rotation. Keep old readers and retry.")
        except KeyUnavailable:
            raise CommandError("Cannot authenticate hosted calendar data. Keep all key versions.") from None
        self.stdout.write("Verified that no rows require an old key version.")
