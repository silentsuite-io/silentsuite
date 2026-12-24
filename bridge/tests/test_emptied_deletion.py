"""The real Etebase SDK reads the deletions the web app writes.

``emptied-deletion.json`` comes from packages/core/src/etebase/emptied-deletion.test.ts:
one deleted contact whose details were cleaned up for good, and one ordinary
deletion made on the web. All keys and data are synthetic.
"""

import base64
import json
import os
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

import msgpack

FIXTURE = Path("android/app/src/androidTest/assets/emptied-deletion.json")

# The test process has a mocked SDK (see conftest), so the real one runs in its own process.
READ_WITH_REAL_SDK = """
import json
import sys
from etebase import Account, Client, FetchOptions

url = sys.argv[1]
account = Account.restore(Client("silentsuite-bridge", url), sys.stdin.read(), None)
account.force_server_url(url)
collections = account.get_collection_manager()
(book,) = collections.list(["etebase.vcard"], FetchOptions()).data
items = collections.get_item_manager(book)
rows = {}
for item in items.list(FetchOptions()).data:
    # As the Bridge keeps it: through the local cache envelope.
    item = items.cache_load(items.cache_save(item))
    meta = dict(item.meta)
    rows[item.uid] = [item.deleted, bytes(item.content).decode(), meta["name"], meta["mtime"]]
print(json.dumps(rows))
"""


def _fixture():
    for parent in Path(__file__).resolve().parents:
        if (parent / FIXTURE).is_file():
            return json.loads((parent / FIXTURE).read_text(encoding="utf-8"))
    raise FileNotFoundError(f"{FIXTURE} not found; this test needs a full checkout")


def _unpack(text):
    return msgpack.unpackb(base64.b64decode(text), raw=False)


def _item_out(item):
    """An uploaded item as the server lists it."""
    out = {key: value for key, value in item.items() if key != "etag"}
    out.setdefault("encryptionKey", None)
    return out


def test_real_sdk_reads_an_emptied_deletion_and_its_marker():
    fixture = _fixture()
    collection = _unpack(fixture["collection"])
    replies = {
        "/api/v1/collection/list_multi/": {
            "data": [{**collection, "item": _item_out(collection["item"]), "accessLevel": 1, "stoken": "i1"}],
            "done": True,
            "stoken": "s1",
        },
        f"/api/v1/collection/{fixture['collectionUid']}/item/": {
            "data": [_item_out(item) for item in _unpack(fixture["batch"])["items"]],
            "done": True,
            "stoken": "i1",
        },
    }

    class SyncServer(BaseHTTPRequestHandler):
        def reply(self):
            self.rfile.read(int(self.headers.get("Content-Length", 0)))
            body = replies.get(urlsplit(self.path).path)
            payload = msgpack.packb(body, use_bin_type=True)
            self.send_response(404 if body is None else 200)
            self.send_header("Content-Type", "application/msgpack")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        do_GET = do_POST = reply

    with ThreadingHTTPServer(("127.0.0.1", 0), SyncServer) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            result = subprocess.run(
                [sys.executable, "-c", READ_WITH_REAL_SDK, f"http://127.0.0.1:{server.server_port}/"],
                input=fixture["saved"],
                env={**os.environ, "NO_PROXY": "127.0.0.1", "no_proxy": "127.0.0.1"},
                capture_output=True,
                text=True,
                timeout=60,
            )
        finally:
            server.shutdown()
            thread.join()

    assert result.returncode == 0, result.stderr
    assert json.loads(result.stdout) == {
        fixture["emptiedUid"]: [True, "", "emptied-contact", 0],
        fixture["webDeletionUid"]: [True, "", "web-deleted-contact", 1_700_000_000_000],
    }
