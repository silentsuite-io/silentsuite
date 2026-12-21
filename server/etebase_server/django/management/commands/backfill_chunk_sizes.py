"""Populate encrypted chunk lengths before enabling hosted storage limits."""

from django.core.management.base import BaseCommand, CommandError

from etebase_server.django.models import CollectionItemChunk


class Command(BaseCommand):
    help = "Record missing chunk lengths in small batches without holding the sync write lock."

    def handle(self, *args, **options):
        missing = CollectionItemChunk.objects.filter(byte_size=None)
        updated = failed = last = 0
        while batch := list(missing.filter(pk__gt=last).order_by("pk")[:500]):
            last = batch[-1].pk
            ready = []
            for chunk in batch:
                try:
                    chunk.byte_size = chunk.chunkFile.size
                except (OSError, ValueError):
                    failed += 1
                else:
                    ready.append(chunk)
            updated += missing.bulk_update(ready, ["byte_size"])
        self.stdout.write(f"Recorded {updated} chunk size(s).")
        if failed or missing.exists():
            raise CommandError("Chunk sizes are incomplete. Check storage and retry before enabling limits.")
