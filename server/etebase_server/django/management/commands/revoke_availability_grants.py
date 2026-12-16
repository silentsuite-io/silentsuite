from django.conf import settings
from django.core.management.base import BaseCommand, CommandError

from etebase_server.django.models import stoken_write_transaction
from etebase_server.outbound_caldav.models import Grant


class Command(BaseCommand):
    help = (
        "Count availability-only shares before a downgrade. To revoke them, stop admission "
        "on every instance, disable outbound CalDAV and run with --apply during maintenance."
    )

    def add_arguments(self, parser):
        parser.add_argument("--apply", action="store_true", help="Permanently revoke all availability-only shares.")

    def handle(self, *args, **options):
        grants = Grant.objects.filter(mode="scheduler", access_level="read_only")
        if not options["apply"]:
            self.stdout.write(f"Availability-only grants: {grants.count()}")
            return
        if settings.ETEBASE_OUTBOUND_CALDAV_ENABLED:
            raise CommandError("Disable outbound CalDAV before revoking availability-only grants.")
        # Serialize with grant creation and copy commits. Availability has no booking destination.
        with stoken_write_transaction():
            before = grants.count()
            grants.delete()
            after = grants.count()
            if after:
                raise CommandError(f"Revocation rolled back. Remaining grants: {after}")
        self.stdout.write(f"Availability-only grants before: {before}, after: {after}")
