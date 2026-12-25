"""Stored cloud logins: anyone with the public key can lock one, only the backup worker can open it.

The web-facing server has only the public key. The private keys are a keyring file for the worker, in the
format of the hosted calendar keyring but always a separate file.
"""

import base64
import json
import re
from dataclasses import dataclass

from nacl.exceptions import CryptoError
from nacl.public import PrivateKey, SealedBox
from nacl.public import PublicKey as BoxKey

from etebase_server.hosted_caldav.keys import KeyUnavailable


@dataclass(frozen=True)
class PublicKey:
    version: int  # Store it next to the sealed bytes: opening needs it.
    key: bytes

    def __str__(self):
        return f"{self.version}:{base64.b64encode(self.key).decode('ascii')}"


def parse_public_key(text):
    """Read the `<version>:<base64>` form that str(PublicKey) writes."""
    version, _, encoded = text.partition(":")
    try:
        key = base64.b64decode(encoded, validate=True)
    except ValueError:
        raise KeyUnavailable from None
    if not re.fullmatch(r"[1-9][0-9]{0,9}", version) or len(key) != 32:
        raise KeyUnavailable
    return PublicKey(int(version), key)


def public_key(ring):
    """The public half of the keyring's active key."""
    return PublicKey(ring.active, bytes(PrivateKey(ring.keys[ring.active]).public_key))


def seal(public_key, owner_id, row_id, data):
    # The owner and row travel inside, so a login copied to another account's row does not open there.
    payload = json.dumps({"owner": str(owner_id), "row": str(row_id), "data": data}, allow_nan=False)
    return SealedBox(BoxKey(public_key.key)).encrypt(payload.encode())


def open_sealed(ring, version, owner_id, row_id, sealed):
    """Return the data sealed for this owner and row, or raise KeyUnavailable."""
    payload = _open(ring, version, owner_id, sealed)
    if payload["row"] != str(row_id):
        raise KeyUnavailable
    return payload["data"]


def open_moved(ring, version, owner_id, sealed):
    """Like open_sealed, for a login that was moved out of the row it was sealed for."""
    return _open(ring, version, owner_id, sealed)["data"]


def _open(ring, version, owner_id, sealed):
    try:
        payload = json.loads(SealedBox(PrivateKey(ring.keys[version])).decrypt(bytes(sealed)))
        if payload["owner"] != str(owner_id):
            raise KeyUnavailable
        return payload
    except (CryptoError, KeyError, TypeError, ValueError):
        raise KeyUnavailable from None
