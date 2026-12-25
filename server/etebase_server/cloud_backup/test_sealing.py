import base64

import pytest
from django.core.management import call_command

from etebase_server.hosted_caldav.keys import Keyring, KeyUnavailable, read_keyring

from . import sealing as s

RING = Keyring(2, {1: b"1" * 32, 2: b"2" * 32})
LOGIN = {"url": "https://cloud.example.org/", "username": "user", "password": "synthetic-pässword"}


@pytest.fixture
def sealed():
    return s.seal(s.public_key(RING), 7, 9, LOGIN)


def test_only_the_private_key_opens_it(sealed):
    key = s.public_key(RING)
    assert b"synthetic" not in sealed and b"example" not in sealed
    assert sealed != s.seal(key, 7, 9, LOGIN)
    assert s.open_sealed(RING, key.version, 7, 9, sealed) == LOGIN
    for ring in (Keyring(2, {2: key.key}), Keyring(2, {2: b"1" * 32}), Keyring(1, {1: b"1" * 32})):
        with pytest.raises(KeyUnavailable):
            s.open_sealed(ring, key.version, 7, 9, sealed)


@pytest.mark.parametrize("owner,row", [(8, 9), (7, 8), (9, 7), (None, 9), (7, None)])
def test_another_owner_or_row_is_refused(sealed, owner, row):
    with pytest.raises(KeyUnavailable) as caught:
        s.open_sealed(RING, 2, owner, row, sealed)
    assert not str(caught.value)


def test_moved_login_still_belongs_to_its_owner(sealed):
    assert s.open_moved(RING, 2, 7, sealed) == LOGIN
    with pytest.raises(KeyUnavailable):
        s.open_moved(RING, 2, 8, sealed)


@pytest.mark.parametrize("damage", [
    lambda data: data[:-1], lambda data: data[:40], lambda data: b"", lambda data: data[:-1] + bytes([data[-1] ^ 1]),
])
def test_damaged_login_is_refused(sealed, damage):
    with pytest.raises(KeyUnavailable):
        s.open_sealed(RING, 2, 7, 9, damage(sealed))


def test_older_key_still_opens_after_a_rotation():
    old = s.seal(s.public_key(Keyring(1, RING.keys)), 7, 9, LOGIN)
    assert s.open_sealed(RING, 1, 7, 9, old) == LOGIN
    with pytest.raises(KeyUnavailable):
        s.open_sealed(RING, 2, 7, 9, old)


def test_public_key_travels_as_text():
    key = s.public_key(RING)
    text = str(key)
    assert text.startswith("2:") and base64.b64encode(b"2" * 32).decode() not in text
    assert s.parse_public_key(text) == key
    for bad in ("", "2", "2:", ":" + text[2:], "0" + text, "-" + text, "x" + text[1:], text[:-4], text + "!", "2:ä"):
        with pytest.raises(KeyUnavailable):
            s.parse_public_key(bad)


def test_keyring_file_from_the_hosted_calendar_helpers(tmp_path):
    """This package relies on these checks and does not own them."""
    path = tmp_path / "keyring"
    call_command("hosted_caldav_keygen", str(path))
    ring = read_keyring(path)
    key = s.public_key(ring)
    assert s.open_sealed(ring, key.version, 1, 1, s.seal(key, 1, 1, LOGIN)) == LOGIN
    path.chmod(0o640)
    with pytest.raises(KeyUnavailable):
        read_keyring(path)
    path.chmod(0o600)
    path.write_text("{}")
    with pytest.raises(KeyUnavailable):
        read_keyring(path)
