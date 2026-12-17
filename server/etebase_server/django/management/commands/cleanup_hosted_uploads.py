from django.core.management.base import BaseCommand

from etebase_server.fastapi.hosted_uploads import expire


class Command(BaseCommand):
    help = "Reclaim a bounded batch of expired unlinked hosted uploads."

    def handle(self, *args, **options):
        expire()
