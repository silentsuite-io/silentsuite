"""Authenticated storage for provider-facing data, separate from account encryption."""

import base64
import json
import os
import secrets
import stat
from dataclasses import dataclass, field

from django.conf import settings
from nacl.bindings import (
    crypto_aead_xchacha20poly1305_ietf_decrypt,
    crypto_aead_xchacha20poly1305_ietf_encrypt,
)
from nacl.exceptions import CryptoError

from .models import Discovery, Operation, Resource, SealedRow, Source


class KeyUnavailable(Exception):
    """No provider data, key material or filesystem details in client-facing errors."""


@dataclass(frozen=True)
class Keyring:
    active: int
    keys: dict[int, bytes] = field(repr=False)


def _unique_fields(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError
    return result


def read_keyring(path) -> Keyring:
    try:
        with open(path, "rb") as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_mode & 0o077 or info.st_size > 65536:
                raise KeyUnavailable
            raw = json.load(stream, object_pairs_hook=_unique_fields)
        if not isinstance(raw, dict) or set(raw) != {"active", "keys"} or not isinstance(raw["keys"], dict):
            raise KeyUnavailable
        keys = {}
        for label, value in raw["keys"].items():
            version = int(label)
            if str(version) != label or not 1 <= version <= 2147483647:
                raise KeyUnavailable
            key = base64.b64decode(value, validate=True)
            if len(key) != 32:
                raise KeyUnavailable
            keys[version] = key
        if type(raw["active"]) is not int or raw["active"] not in keys:
            raise KeyUnavailable
        return Keyring(raw["active"], keys)
    except (OSError, ValueError, TypeError, RecursionError):
        raise KeyUnavailable from None


def load_keyring() -> Keyring:
    deployment = settings.ETEBASE_HOSTED_CALDAV_DEPLOYMENT
    if not isinstance(deployment, str) or not deployment.strip():
        raise KeyUnavailable
    return read_keyring(settings.ETEBASE_HOSTED_CALDAV_KEYRING)


def _context(row: SealedRow, version: int) -> bytes:
    # Binding each value to its owner and location prevents a ciphertext copied
    # to another tenant, calendar or pending session from becoming a valid login.
    if isinstance(row, Discovery):
        owner, scope, binding = row.owner_id, row.pk, row.token_id
    elif isinstance(row, Source):
        owner, scope, binding = row.owner_id, row.pk, row.request_id
    elif isinstance(row, (Resource, Operation)):
        owner, scope = row.source.owner_id, row.source_id
        binding = row.op_id if isinstance(row, Operation) else row.version
    else:
        raise KeyUnavailable
    parts = (
        settings.ETEBASE_HOSTED_CALDAV_DEPLOYMENT, owner, scope, row._meta.db_table,
        row.pk, "ciphertext", version, binding,
    )
    if None in parts:
        raise KeyUnavailable
    encoded = (str(part).encode("utf-8") for part in parts)
    return b"".join(len(part).to_bytes(4, "big") + part for part in encoded)


def seal(row: SealedRow, data: dict, *, ring: Keyring | None = None) -> None:
    ring = ring or load_keyring()
    if not isinstance(data, dict):
        raise ValueError("Expected a JSON object")
    plaintext = json.dumps(data, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode("utf-8")
    nonce = secrets.token_bytes(24)
    row.ciphertext = crypto_aead_xchacha20poly1305_ietf_encrypt(
        plaintext, _context(row, ring.active), nonce, ring.keys[ring.active]
    )
    row.nonce = nonce
    row.key_version = ring.active


def unseal(row: SealedRow, *, ring: Keyring | None = None) -> dict:
    ring = ring or load_keyring()
    try:
        key = ring.keys[row.key_version]
        payload = crypto_aead_xchacha20poly1305_ietf_decrypt(
            bytes(row.ciphertext), _context(row, row.key_version), bytes(row.nonce), key
        )
        data = json.loads(payload)
        if not isinstance(data, dict):
            raise KeyUnavailable
        return data
    except (CryptoError, TypeError, ValueError, KeyError, RecursionError):
        raise KeyUnavailable from None
