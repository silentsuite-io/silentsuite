"""Real Bridge DAV round trip through a TLS proxy that requires a client certificate.

Runs against tests/mtls (Caddy on https://localhost:8443/ with the self-hosting guide's
client authentication) in front of the synthetic server from sdk_continuity/server.sh
(plain HTTP on 127.0.0.1:8000, reached directly only to seed and to check the result).

The Bridge gets its identity as the guide describes for a desktop: a PKCS#12 file in
settings.json, owner-only. Its password comes from the documented one-run override,
because CI has no operating system credential store. The account is signed in through
the dashboard; an event written over CalDAV must reach the server, and an event written on
the server must appear over CalDAV.

Usage: MTLS_P12_PASSWORD=... python mtls_dav.py CERT_DIR WORK_DIR
(CERT_DIR from tests/mtls/certs.sh with the same random MTLS_P12_PASSWORD)
No secrets, no production servers: synthetic certificates and a throwaway account.
"""
import json
import os
import re
import secrets
import shutil
import signal
import subprocess
import sys
import time
import urllib.error
import urllib.request
from base64 import b64encode
from pathlib import Path

import etebase

UPSTREAM = "http://127.0.0.1:8000"
PROXY = "https://localhost:8443/"
PORT = 37358
CALENDAR = "Client certificate calendar"
EVENT = """BEGIN:VCALENDAR\r
VERSION:2.0\r
PRODID:-//SilentSuite//mTLS fixture//EN\r
BEGIN:VEVENT\r
UID:{uid}\r
DTSTAMP:20260101T000000Z\r
DTSTART:20260102T090000Z\r
DTEND:20260102T100000Z\r
SUMMARY:{uid}\r
END:VEVENT\r
END:VCALENDAR\r
"""


def fail(message):
    print(f"FAIL: {message}", file=sys.stderr)
    sys.exit(1)


def wait_for(label, probe, seconds=120):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        result = probe()
        if result:
            return result
        time.sleep(2)
    fail(f"timed out waiting for {label}")


class Dashboard:
    def __init__(self):
        # The Bridge listens on loopback only, over plain HTTP unless it was given a certificate.
        self.base = f"http://127.0.0.1:{PORT}"
        page = self.request("GET", "/.web/").decode()
        match = re.search(r"window\.SILENTSUITE_DASHBOARD_CSRF = (\"[^\"]+\");", page)
        if not match:
            fail("the dashboard page has no CSRF token")
        self.csrf = json.loads(match.group(1))

    def request(self, method, path, body=None, headers=None):
        request = urllib.request.Request(self.base + path, data=body, method=method, headers=headers or {})
        try:
            with urllib.request.urlopen(request, timeout=60) as response:
                return response.read()
        except urllib.error.HTTPError as error:
            fail(f"{method} {path} answered {error.code}: {error.read()[:300]!r}")

    def post(self, path, data=None):
        headers = {"X-SilentSuite-CSRF": self.csrf}
        body = None
        if data is not None:
            headers["Content-Type"] = "application/json"
            body = json.dumps(data).encode()
        return json.loads(self.request("POST", path, body, headers) or b"{}")

    def dav(self, method, path, user, password, body=None, depth=None):
        token = b64encode(f"{user}:{password}".encode()).decode()
        headers = {"Authorization": f"Basic {token}", "Content-Type": "text/calendar; charset=utf-8"}
        if depth is not None:
            headers.update({"Depth": depth, "Content-Type": "application/xml; charset=utf-8"})
        request = urllib.request.Request(self.base + path, data=body, method=method, headers=headers)
        try:
            with urllib.request.urlopen(request, timeout=60) as response:
                return response.status, response.read().decode()
        except urllib.error.HTTPError as error:
            return error.code, ""


def seed(username, password):
    client = etebase.Client("silentsuite-ci-mtls", UPSTREAM)
    account = etebase.Account.signup(client, etebase.User(username, f"{username}@example.invalid"), password)
    manager = account.get_collection_manager()
    calendar = manager.create("etebase.vevent", {"name": CALENDAR, "mtime": int(time.time() * 1000)}, b"")
    manager.upload(calendar, None)
    return account, calendar.uid


def server_events(account, collection_uid):
    manager = account.get_collection_manager()
    items = manager.get_item_manager(manager.fetch(collection_uid, None))
    found, stoken, done = set(), None, False
    while not done:
        page = items.list(etebase.FetchOptions().stoken(stoken))
        found |= {match for item in page.data if not item.deleted
                  for match in re.findall(r"UID:(\S+)", bytes(item.content).decode())}
        stoken, done = page.stoken, page.done
    return found


def main():
    cert_dir, work = Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve()
    data_dir = work / "bridge-data"
    data_dir.mkdir(parents=True)
    os.chmod(data_dir, 0o700)
    bundle = work / "device.p12"
    shutil.copyfile(cert_dir / "allowed.p12", bundle)
    os.chmod(bundle, 0o600)
    (data_dir / "settings.json").write_text(json.dumps({"clientCertServerUrl": PROXY, "clientPkcs12File": str(bundle)}))

    username, password = f"mtls{secrets.token_hex(4)}", secrets.token_urlsafe(18)
    account, collection_uid = seed(username, password)
    print("seeded a synthetic account with one calendar")

    env = {key: value for key, value in os.environ.items()
           if not key.startswith("SILENTSUITE_") and key.lower() != "no_proxy"}
    env.update({
        "SILENTSUITE_DATA_DIR": str(data_dir),
        # Trust the proxy's fixture CA for outbound TLS only.
        "SSL_CERT_FILE": str(cert_dir / "server-ca.pem"),
        "SILENTSUITE_BRIDGE_MTLS_PKCS12_PASSWORD": os.environ["MTLS_P12_PASSWORD"],
        # As the guide says: the Bridge's local relay must bypass any system proxy.
        "NO_PROXY": "127.0.0.1",
        "PYTHONUNBUFFERED": "1",
    })
    log_path = work / "bridge.log"
    with open(log_path, "wb") as log:
        bridge = subprocess.Popen([sys.executable, "-m", "silentsuite_bridge", "--no-tray"],
                                  env=env, stdout=log, stderr=subprocess.STDOUT)
    try:
        wait_for("the Bridge dashboard", _reachable)
        dashboard = Dashboard()
        if dashboard.post("/.web/api/accounts/client-certificate", {"serverUrl": PROXY}) != {"configured": True}:
            fail("the dashboard does not report the configured client certificate")
        if dashboard.post("/.web/api/accounts/client-certificate", {"serverUrl": UPSTREAM + "/"}) != {"configured": False}:
            fail("the dashboard reports a client certificate for another server")
        result = dashboard.post("/.web/api/accounts/login", {"email": username, "password": password, "serverUrl": PROXY})
        dav_password = result.get("davPassword")
        if not result.get("ok") or not dav_password:
            fail(f"dashboard sign-in through the proxy failed: {sorted(result)}")
        print("signed in through the proxy with the PKCS#12 identity")

        propfind = (b'<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:displayname/>'
                    b'<d:resourcetype/></d:prop></d:propfind>')

        def calendar_href():
            status, text = dashboard.dav("PROPFIND", f"/{username}/", username, dav_password, propfind, "1")
            if status != 207:
                return None
            for response in re.findall(r"<[^>]*response>(.*?)</[^>]*response>", text, re.S):
                if CALENDAR in response:
                    return re.search(r"<[^>]*href>([^<]+)</[^>]*href>", response).group(1)
            return None

        href = wait_for("the server calendar over CalDAV", calendar_href)
        local_uid = f"bridge-{secrets.token_hex(4)}"
        status, _ = dashboard.dav("PUT", f"{href}{local_uid}.ics", username, dav_password,
                                  EVENT.format(uid=local_uid).encode())
        if status not in (201, 204):
            fail(f"CalDAV PUT answered {status}")

        def pushed():
            dashboard.post("/.web/api/sync")
            return local_uid in server_events(account, collection_uid)

        wait_for("the CalDAV event on the server", pushed)
        print("an event written over CalDAV reached the server through the proxy")

        remote_uid = f"server-{secrets.token_hex(4)}"
        manager = account.get_collection_manager()
        items = manager.get_item_manager(manager.fetch(collection_uid, None))
        items.batch([items.create({"name": remote_uid, "mtime": int(time.time() * 1000)},
                                  EVENT.format(uid=remote_uid).encode())], None, None)

        def pulled():
            # The Bridge chooses the CalDAV names of items that come from the server.
            dashboard.post("/.web/api/sync")
            status, listing = dashboard.dav("PROPFIND", href, username, dav_password, propfind, "1")
            if status != 207:
                return False
            for item in re.findall(r"<[^>]*href>([^<]+\.ics)</[^>]*href>", listing):
                status, text = dashboard.dav("GET", item, username, dav_password)
                if status == 200 and f"UID:{remote_uid}" in text:
                    return True
            return False

        wait_for("the server event over CalDAV", pulled)
        print("an event written on the server appeared over CalDAV")
    finally:
        bridge.send_signal(signal.SIGTERM)
        try:
            bridge.wait(30)
        except subprocess.TimeoutExpired:
            bridge.kill()
            bridge.wait()
    secret = env["SILENTSUITE_BRIDGE_MTLS_PKCS12_PASSWORD"].encode()
    leaked = [str(path.relative_to(work)) for path in [log_path, *data_dir.rglob("*")]
              if path.is_file() and secret in path.read_bytes()]
    if leaked:
        fail(f"the PKCS#12 password was written to {leaked}")
    print("round trip passed; the PKCS#12 password is in no Bridge file or log")


def _reachable():
    import socket
    try:
        with socket.create_connection(("127.0.0.1", PORT), timeout=2):
            return True
    except OSError:
        return False


if __name__ == "__main__":
    main()
