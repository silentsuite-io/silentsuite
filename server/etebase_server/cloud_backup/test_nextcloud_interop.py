"""Opt-in check against a real, throwaway Nextcloud: what its folder links and full accounts answer."""

import base64
import hashlib
import json
import os
import secrets
import tempfile
import time
import urllib.parse
import urllib.request
from types import SimpleNamespace

import pytest

from .webdav import CloudError, WebDav, parse_address, request

pytestmark = pytest.mark.skipif(
    not os.environ.get("CLOUD_BACKUP_NEXTCLOUD_URL"), reason="requires the Nextcloud interop job",
)
READ, UPDATE, CREATE, DELETE = 1, 2, 4, 8
MIB = 1 << 20


def new_name():
    return "silentsuite-check-" + secrets.token_hex(8)


def basic(username, password):
    return {"Authorization": "Basic " + base64.b64encode(f"{username}:{password}".encode()).decode()}


def failure(action, *args):
    with pytest.raises(CloudError) as caught:
        action(*args)
    return caught.value.code


class Nextcloud:
    def __init__(self):
        self.url = os.environ["CLOUD_BACKUP_NEXTCLOUD_URL"]
        self.admin = ("admin", os.environ["CLOUD_BACKUP_NEXTCLOUD_PASSWORD"])
        self.user = ("backup-" + secrets.token_hex(4), secrets.token_hex(24))
        self.ocs("POST", "cloud/users", self.admin, userid=self.user[0], password=self.user[1])
        self.files = f"{self.url}/remote.php/dav/files/{self.user[0]}/Backups/"
        self.call("MKCOL", self.files, self.user)

    def call(self, method, url, login, data=None):
        headers = {**basic(*login), "OCS-APIRequest": "true", "Accept": "application/json"}
        with urllib.request.urlopen(urllib.request.Request(url, data, headers, method=method), timeout=60) as answer:
            return answer.read()

    def ocs(self, method, endpoint, login, **fields):
        data = urllib.parse.urlencode(fields).encode() or None
        return json.loads(self.call(method, f"{self.url}/ocs/v2.php/{endpoint}", login, data))["ocs"]["data"]

    def quota(self, value):
        self.ocs("PUT", f"cloud/users/{self.user[0]}", self.admin, key="quota", value=value)

    def link(self, permissions=READ | UPDATE | CREATE | DELETE):
        password = secrets.token_hex(24)
        share = self.ocs("POST", "apps/files_sharing/api/v1/shares", self.user, path="/Backups", shareType=3,
                         permissions=permissions, password=password)
        return SimpleNamespace(id=share["id"], token=share["token"], url=share["url"], password=password)

    def by_link(self, link):
        return WebDav(link.url, "", link.password, allow_private=True)

    def by_app_password(self):
        password = self.ocs("GET", "core/getapppassword", self.user)["apppassword"]
        return WebDav(self.files, self.user[0], password, allow_private=True)


@pytest.fixture(scope="module")
def nextcloud():
    return Nextcloud()


@pytest.fixture(params=["link", "app password"])
def folder(request, nextcloud):
    return nextcloud.by_link(nextcloud.link()) if request.param == "link" else nextcloud.by_app_password()


def spool(size):
    """A file of this size with random content in every block, and its SHA-256."""
    stream, digest, block = tempfile.TemporaryFile(), hashlib.sha256(), secrets.token_bytes(MIB - 8)
    for number in range(size // MIB):
        part = number.to_bytes(8, "big") + block
        stream.write(part)
        digest.update(part)
    return stream, digest.hexdigest()


def test_upload_check_and_delete(folder):
    name = new_name()
    stream, sha256 = spool(3 * MIB)
    folder.put(name, stream)
    assert folder.size(name) == 3 * MIB
    assert folder.matches(name, 3 * MIB, sha256)
    assert not folder.matches(name, 3 * MIB, "0" * 64)
    folder.delete(name)
    assert folder.size(name) is None
    folder.delete(name)


def test_full_account(nextcloud, folder):
    name = new_name()
    nextcloud.quota("5 MB")
    try:
        assert failure(folder.put, name, spool(8 * MIB)[0]) == "full"
        assert folder.size(name) is None
    finally:
        nextcloud.quota("none")
    folder.put(name, spool(8 * MIB)[0])
    folder.delete(name)


def test_link_without_the_right_to_delete(nextcloud):
    folder, name = nextcloud.by_link(nextcloud.link(READ | CREATE)), new_name()
    stream, sha256 = spool(MIB)
    folder.put(name, stream)
    assert folder.matches(name, MIB, sha256)
    assert failure(folder.delete, name) == "forbidden"


def test_read_only_link(nextcloud):
    folder = nextcloud.by_link(nextcloud.link(READ))
    assert failure(folder.put, new_name(), spool(MIB)[0]) == "forbidden"


def test_300_mb_in_one_upload(nextcloud):
    folder, name = nextcloud.by_link(nextcloud.link()), new_name()
    stream, sha256 = spool(300 * MIB)
    began = time.monotonic()
    folder.put(name, stream)
    print(f"300 MiB uploaded in {time.monotonic() - began:.1f} s")
    assert folder.matches(name, 300 * MIB, sha256)
    folder.delete(name)


def test_probe(nextcloud):
    link = nextcloud.link()
    to = parse_address(link.url, allow_private=True)

    def status(method, headers, body=None, name=new_name(), to=to):
        try:
            with request(to.host, method, to.path + name, headers, body, time.monotonic() + 60, port=to.port,
                         tls=to.tls, allow_private=True) as answer:
                return answer.status, answer.getheader("Retry-After"), answer.read(300)
        except CloudError as error:
            return error.code
    for user in ("anonymous", link.token, "", "someone"):
        for method in ("PUT", "GET", "HEAD", "DELETE"):
            print("PROBE user", repr(user.replace(link.token, "<token>")), method, status(method, basic(user, link.password), b"x"))
    print("PROBE no login", status("PUT", {}, b"x"))
    print("PROBE wrong password", status("PUT", basic("anonymous", "wrong"), b"x"))
    big = tempfile.TemporaryFile()
    big.truncate((1 << 30) + 1)
    folder = nextcloud.by_link(link)
    print("PROBE over 1 GiB", failure(folder.put, new_name(), big))
    nextcloud.ocs("DELETE", f"apps/files_sharing/api/v1/shares/{link.id}", nextcloud.user)
    for method in ("PUT", "GET", "HEAD", "DELETE"):
        print("PROBE deleted link", method, status(method, basic("anonymous", link.password), b"x"))
    for number in range(14):
        began = time.monotonic()
        print("PROBE repeated deleted link", number, status("PUT", basic("anonymous", link.password), b"x"), round(time.monotonic() - began, 1))
