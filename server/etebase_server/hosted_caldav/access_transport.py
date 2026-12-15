"""One fixed service endpoint. Provider URLs and credentials never enter this process."""

import http.client
import json
import os
import re
import ssl
import stat
import subprocess
import sys
from urllib.parse import urlsplit


def _lookup(host, path, principal):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o600 or info.st_uid != os.geteuid():
            return None
        raw = stream.read(66)
    if not re.fullmatch(rb"[0-9a-f]{64}\n?", raw):
        return None
    client = http.client.HTTPSConnection(host, timeout=3, context=ssl.create_default_context())
    try:
        client.request(
            "POST", "/internal/calendar-access", json.dumps({"principal": str(principal)}),
            {"Content-Type": "application/json", "Authorization": "Bearer " + raw[:64].decode("ascii")},
        )
        response = client.getresponse()
        if response.status != 200:
            return None
        body = response.read(1025)
        if len(body) > 1024:
            return None
        pairs = json.loads(body.decode("utf-8"), object_pairs_hook=tuple)
        if type(pairs) is tuple and len(pairs) == 1 and pairs[0][0] == "allowed" and type(pairs[0][1]) is bool:
            return pairs[0][1]
    finally:
        client.close()
    return None


def verify(owner_id):
    from django.conf import settings

    from etebase_server.outbound_caldav.config import https_origin

    origin = https_origin(settings.ETEBASE_HOSTED_CALDAV_ACCESS_ORIGIN)
    path = settings.ETEBASE_HOSTED_CALDAV_ACCESS_TOKEN_FILE
    if not origin or not os.path.isabs(path) or type(owner_id) is not int or not 0 < owner_id < 2**53:
        return None
    target = urlsplit(origin)
    if target.port not in (443, None):
        return None
    # Socket timeouts alone cannot bound DNS or a slow stream of response bytes.
    try:
        result = subprocess.run(
            [sys.executable, "-I", "-S", __file__], env={}, timeout=4,
            input=json.dumps([target.hostname, path, owner_id]).encode(),
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=True,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    return {b"1": True, b"0": False}.get(result.stdout)


if __name__ == "__main__":
    decision = _lookup(*json.load(sys.stdin))
    sys.stdout.write({True: "1", False: "0", None: ""}[decision])
