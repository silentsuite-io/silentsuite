from django.core.management.base import BaseCommand, CommandError
from django.db import transaction

from etebase_server.outbound_caldav import grants_v2
from etebase_server.outbound_caldav.models import DavMapping, DavReceipt, GrantSource, Journal
from etebase_server.outbound_caldav.service import ShareError

from ...keys import KeyUnavailable, load_keyring, seal, unseal
from ...models import Discovery, Operation, Resource, Source

SHARE_MODELS = (GrantSource, DavMapping, DavReceipt, Journal)
SEALED_MODELS = (Source, Discovery, Resource, Operation, *SHARE_MODELS)


def _remaining(model, ring):
    # Native scope entries have no encrypted binding or key version.
    return model.objects.filter(key_version__isnull=False).exclude(key_version=ring.active)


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
                rows = _remaining(model, ring).order_by("pk")
                if model in (Resource, Operation):
                    rows = rows.select_related("source")
                if model in SHARE_MODELS:
                    rows = rows.select_related("grant")
                # Commit only complete batches. Resume after an interruption by
                # selecting the remaining old versions, never rewriting active rows.
                remaining = rows
                while True:
                    with transaction.atomic():
                        batch = list(remaining.select_for_update(of=("self",))[:limit])
                        if not batch:
                            break
                        for row in batch:
                            if model in SHARE_MODELS:
                                grants_v2.seal(row, grants_v2.unseal(row, ring=ring), ring=ring)
                            else:
                                seal(row, unseal(row, ring=ring), ring=ring)
                            # Re-encryption is not a source lifecycle transition.
                            model.objects.filter(pk=row.pk).update(
                                key_version=row.key_version, nonce=row.nonce, ciphertext=row.ciphertext,
                            )
                        remaining = rows.filter(pk__gt=batch[-1].pk)
            if load_keyring() != ring or any(
                _remaining(model, ring).exists() for model in SEALED_MODELS
            ):
                raise CommandError("Keyring or writers changed during rotation. Keep old readers and retry.")
        except (KeyUnavailable, ShareError):
            raise CommandError("Cannot authenticate hosted calendar data. Keep all key versions.") from None
        self.stdout.write("Verified that no rows require an old key version.")
