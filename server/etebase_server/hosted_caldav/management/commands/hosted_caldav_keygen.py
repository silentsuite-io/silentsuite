import base64
import json
import os
import secrets

from django.core.management.base import BaseCommand, CommandError

from ...keys import KeyUnavailable, read_keyring


class Command(BaseCommand):
    help = (
        "Create a new private keyring file. For rotation, --extend an existing ring to add a reader, "
        "install it on every replica, then copy with --extend and --activate VERSION to switch writers. "
        "Back up keyrings separately from the database."
    )
    requires_system_checks = []

    def add_arguments(self, parser):
        parser.add_argument("destination")
        parser.add_argument("--extend", metavar="EXISTING")
        parser.add_argument("--activate", type=int, metavar="VERSION")

    def handle(self, *args, **options):
        activate = options["activate"]
        if options["extend"]:
            try:
                ring = read_keyring(options["extend"])
            except KeyUnavailable:
                raise CommandError("Cannot load the existing keyring.") from None
            active, keys = ring.active, ring.keys
        else:
            active, keys = 1, {}
        if activate is None:
            version = max(keys, default=0) + 1
            if version > 2147483647:
                raise CommandError("No version available.")
            keys[version] = secrets.token_bytes(32)
        elif activate not in keys:
            raise CommandError("Unknown version.")
        else:
            active = activate
        encoded = {version: base64.b64encode(key).decode("ascii") for version, key in keys.items()}
        data = json.dumps({"active": active, "keys": encoded}).encode("ascii")
        if len(data) > 65536:
            raise CommandError("Keyring capacity reached.")
        try:
            fd = os.open(options["destination"], os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            with os.fdopen(fd, "wb") as stream:
                stream.write(data)
                stream.flush()
                os.fsync(stream.fileno())
        except OSError:
            raise CommandError("Cannot create a new private keyring file.") from None
