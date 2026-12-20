"""Synthetic client identities for Bridge client certificate tests. Nothing here is real."""

from __future__ import annotations

import datetime as dt
import json
import os

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.serialization import pkcs12
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID

PKCS12_PASSWORD = "synthetic-bundle-password"
SERVER_URL = "https://dav.example.test:8443/sync/"


def _name(common_name):
    return x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, common_name)])


def _certificate(subject, key, issuer, issuer_key, *, ca):
    now = dt.datetime.now(dt.timezone.utc)
    builder = (
        x509.CertificateBuilder()
        .subject_name(_name(subject))
        .issuer_name(_name(issuer))
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - dt.timedelta(minutes=5))
        .not_valid_after(now + dt.timedelta(days=1))
        .add_extension(x509.BasicConstraints(ca=ca, path_length=None), critical=True)
    )
    if not ca:
        builder = builder.add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.CLIENT_AUTH]), critical=False)
    return builder.sign(issuer_key, hashes.SHA256())


def make_identity(common_name="synthetic-device"):
    """Return (key, leaf, intermediate, root) for a two-level synthetic client CA."""
    root_key, intermediate_key, key = (ec.generate_private_key(ec.SECP256R1()) for _ in range(3))
    root = _certificate("Synthetic Root", root_key, "Synthetic Root", root_key, ca=True)
    intermediate = _certificate("Synthetic Intermediate", intermediate_key, "Synthetic Root", root_key, ca=True)
    leaf = _certificate(common_name, key, "Synthetic Intermediate", intermediate_key, ca=False)
    return key, leaf, intermediate, root


def write_private(path, data, mode=0o600):
    path.write_bytes(data)
    os.chmod(path, mode)
    return path


def write_pem(directory, identity=None, *, key_mode=0o600):
    key, leaf, intermediate, _ = identity or make_identity()
    cert = directory / "device-chain.pem"
    cert.write_bytes(b"".join(c.public_bytes(serialization.Encoding.PEM) for c in (leaf, intermediate)))
    key_file = write_private(directory / "device-key.pem", key.private_bytes(
        serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption(),
    ), key_mode)
    return cert, key_file


def write_pkcs12(directory, identity=None, *, password=PKCS12_PASSWORD, mode=0o600, name="device.p12"):
    key, leaf, intermediate, root = identity or make_identity()
    # Unordered extra certificates, as some exporters write them.
    data = pkcs12.serialize_key_and_certificates(
        b"device", key, leaf, [root, intermediate],
        serialization.BestAvailableEncryption(password.encode()),
    )
    return write_private(directory / name, data, mode)


def reset_profile(monkeypatch, config):
    """Let the next client_identity_profile() call resolve again."""
    monkeypatch.setattr(config, "_mtls_resolved", False)
    monkeypatch.setattr(config, "_mtls_profile", None)
    monkeypatch.setattr(config, "_mtls_error", None)


def use_settings(monkeypatch, config, tmp_path, settings, **environ):
    """Point config at a data directory holding ``settings`` and a clean MTLS environment."""
    data_dir = tmp_path / "data"
    data_dir.mkdir(exist_ok=True)
    settings_file = data_dir / "settings.json"
    settings_file.write_text(json.dumps(settings), encoding="utf-8")
    monkeypatch.setattr(config, "DATA_DIR", str(data_dir))
    monkeypatch.setattr(config, "SETTINGS_FILE", str(settings_file))
    for name in list(os.environ):
        if name.startswith(config.MTLS_ENV_PREFIX):
            monkeypatch.delenv(name)
    for name, value in environ.items():
        monkeypatch.setenv(config.MTLS_ENV_PREFIX + name, value)
    reset_profile(monkeypatch, config)
    return data_dir


class MemoryKeyring:
    def __init__(self):
        self.items = {}
        self.locked = False
        self.fail_delete = False
        self.calls = 0

    def get_password(self, service, user):
        self.calls += 1
        if self.locked:
            raise RuntimeError("synthetic locked store")
        return self.items.get((service, user))

    def set_password(self, service, user, value):
        self.calls += 1
        if self.locked:
            raise RuntimeError("synthetic locked store")
        self.items[service, user] = value

    def delete_password(self, service, user):
        self.calls += 1
        if self.locked or self.fail_delete:
            raise RuntimeError("synthetic locked store")
        del self.items[service, user]


def report_environment(send):
    """Spawned worker target: report whether the PKCS#12 password reached the child."""
    with send:
        send.send("SILENTSUITE_BRIDGE_MTLS_PKCS12_PASSWORD" in os.environ)
