"""Writes one account's backup file from the running server's database: write_backup.py <user name> <file>"""

import json
import sys

import django

django.setup()

from django.contrib.auth import get_user_model  # noqa: E402

from etebase_server.cloud_backup.snapshot import write_backup  # noqa: E402

# The largest file the restore tool is known to open; roundtrip.test.ts makes one of nearly that size.
MAX_BYTES = 256 * 1024 * 1024

user = get_user_model().objects.get(username=sys.argv[1])
with open(sys.argv[2], "wb") as stream:
    size, sha256, counts = write_backup(user, stream, MAX_BYTES)
print(json.dumps({"size": size, "sha256": sha256, **counts}))
