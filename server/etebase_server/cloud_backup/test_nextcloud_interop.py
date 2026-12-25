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

from .webdav import CloudError, WebDav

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
        self.email = f"{self.user[0]}@example.org"
        self.ocs("PUT", f"cloud/users/{self.user[0]}", self.admin, key="email", value=self.email)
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
        return SimpleNamespace(id=share["id"], token=share["token"], password=password)

    def by_link(self, link, page="/s/"):
        return WebDav(self.url + page + link.token, "", link.password, nextcloud=True, allow_private=True)

    def app_password(self, login=None):
        return self.ocs("GET", "core/getapppassword", (login or self.user[0], self.user[1]))["apppassword"]

    def by_app_password(self, url, login=None, password=None):
        return WebDav(url, login or self.user[0], password or self.app_password(), nextcloud=True, allow_private=True)


@pytest.fixture(scope="module")
def nextcloud():
    return Nextcloud()


@pytest.fixture(params=["link", "index.php link", "link in a sub-folder", "full address", "server address"])
def folder(request, nextcloud):
    if request.param == "full address":
        return nextcloud.by_app_password(nextcloud.files)
    if request.param == "server address":
        folder = nextcloud.by_app_password(nextcloud.url)
        folder.make_folder()
        return folder
    page = {"link": "/s/", "index.php link": "/index.php/s/", "link in a sub-folder": "/nextcloud/index.php/s/"}
    return nextcloud.by_link(nextcloud.link(), page[request.param])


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


@pytest.mark.parametrize("login", ["user name", "e-mail"])
@pytest.mark.parametrize("page", ["", "/index.php", "/nextcloud"])
def test_server_address_makes_its_own_folder(page, login):
    account, name = Nextcloud(), new_name()
    login = account.user[0] if login == "user name" else account.email
    folder = account.by_app_password(account.url + page, login)
    stream, sha256 = spool(MIB)
    assert failure(folder.put, name, stream) == "not_found"
    folder.make_folder()
    folder.put(name, stream)
    folder.make_folder()
    assert folder.matches(name, MIB, sha256)
    # It is an ordinary folder at the top of the user's files.
    files = account.by_app_password(f"{account.url}/remote.php/dav/files/{account.user[0]}/SilentSuite-Backups")
    assert files.matches(name, MIB, sha256)
    folder.delete(name)
    assert files.size(name) is None


def test_probe_login_names():
    account = Nextcloud()
    names = {"user name": account.user[0], "e-mail": account.email}
    passwords = {f"app password made by {name}": account.app_password(login) for name, login in names.items()}
    passwords["account password"] = account.user[1]
    account.by_app_password(account.url).make_folder()
    urls = {"webdav": account.url, "dav/files": f"{account.url}/remote.php/dav/files/{names['user name']}/SilentSuite-Backups"}
    for kind, password in passwords.items():
        for used_as, login in names.items():
            for endpoint, url in urls.items():
                began = time.monotonic()
                try:
                    account.by_app_password(url, login, password).put(new_name(), spool(MIB)[0])
                    result = "works"
                except CloudError as error:
                    result = error.code
                print("PROBE", kind, "| used as", used_as, "|", endpoint, "|", result, round(time.monotonic() - began, 1))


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
    folder.put(name, stream)
    assert folder.matches(name, 300 * MIB, sha256)
    folder.delete(name)


def test_upload_over_the_limit_of_the_server(nextcloud):
    """The official image accepts 1 GiB per upload. It refuses more before reading it, and we see its answer."""
    folder, name = nextcloud.by_link(nextcloud.link()), new_name()
    with tempfile.TemporaryFile() as stream:
        stream.truncate((1 << 30) + 1)
        assert failure(folder.put, name, stream) == "too_large"
    assert folder.size(name) is None


# Last, because Nextcloud slows down and then refuses an address after several failed logins.


def assert_no_access(folder):
    name = new_name()
    assert failure(folder.put, name, spool(MIB)[0]) == "unauthorized"
    assert failure(folder.matches, name, MIB, "0" * 64) == "unauthorized"
    assert failure(folder.size, name) == "unauthorized"
    assert failure(folder.delete, name) == "unauthorized"


def test_deleted_link(nextcloud):
    link = nextcloud.link()
    folder = nextcloud.by_link(link)
    folder.put(new_name(), spool(MIB)[0])
    nextcloud.ocs("DELETE", f"apps/files_sharing/api/v1/shares/{link.id}", nextcloud.user)
    assert_no_access(folder)


def test_revoked_app_password(nextcloud):
    password = nextcloud.app_password()
    folder = nextcloud.by_app_password(nextcloud.files, password=password)
    folder.put(new_name(), spool(MIB)[0])
    nextcloud.ocs("DELETE", "core/apppassword", (nextcloud.user[0], password))
    assert failure(folder.put, new_name(), spool(MIB)[0]) == "unauthorized"


def test_wrong_link_password(nextcloud):
    link = nextcloud.link()
    link.password = "wrong"
    assert failure(nextcloud.by_link(link).put, new_name(), spool(MIB)[0]) == "unauthorized"
