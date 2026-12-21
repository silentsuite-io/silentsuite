from django.contrib.auth import get_user_model
from django.core.management.base import BaseCommand, CommandError
from django.db import transaction

from etebase_server.django.models import HostedAccount


class Command(BaseCommand):
    help = "One-time pre-enrollment inventory. Run with registrations paused, before configuring the plan endpoint."

    def add_arguments(self, parser):
        parser.add_argument("--apply-count", type=int)

    @transaction.atomic
    def handle(self, *args, **options):
        users = get_user_model().objects.order_by("pk")
        count = users.count()
        self.stdout.write(f"Sync accounts: {count}. Recorded: {HostedAccount.objects.count()}.")
        if options["apply_count"] is None:
            return
        if count != options["apply_count"] or HostedAccount.objects.exists():
            raise CommandError("Inventory changed or already initialized.")
        rows = (HostedAccount(user_id=pk, legacy=True) for pk in users.values_list("pk", flat=True).iterator())
        HostedAccount.objects.bulk_create(rows, batch_size=500)
        if count != HostedAccount.objects.count() or users.filter(hostedaccount=None).exists():
            raise CommandError("Inventory changed while initializing.")
