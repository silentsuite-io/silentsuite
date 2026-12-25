import hashlib
import http.client
import json
import os
import socket
import ssl
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

import msgpack
import pytest
from cryptography import x509
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from cryptography.hazmat.primitives.serialization import pkcs12

from silentsuite_bridge import etebase_transport
from tests.mtls_fixtures import PKCS12_PASSWORD
from tests.test_listener_isolation import _generate_localhost_certificate, _has_openssl


@pytest.mark.skipif(not _has_openssl(), reason="openssl required to generate test certificates")
def test_relay_presents_client_identity_and_verifies_upstream(tmp_path):
    server_dir = tmp_path / "server"
    client_dir = tmp_path / "client"
    server_dir.mkdir()
    client_dir.mkdir()
    server_cert, server_key = _generate_localhost_certificate(server_dir)
    client_cert, client_key = _generate_localhost_certificate(client_dir)

    class SyncServer(BaseHTTPRequestHandler):
        def do_POST(self):
            assert self.connection.getpeercert()
            assert self.path == "/sync/api/v1/collection/list_multi/?limit=3"
            assert self.headers["Authorization"] == "Token fixture"
            assert self.rfile.read(int(self.headers["Content-Length"])) == b"fixture"
            self.send_response(201)
            self.send_header("Content-Type", "application/msgpack")
            self.end_headers()
            self.wfile.write(b"reply")

    upstream = ThreadingHTTPServer(("127.0.0.1", 0), SyncServer)
    server_tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    server_tls.load_cert_chain(server_cert, server_key)
    server_tls.load_verify_locations(cafile=client_cert)
    server_tls.verify_mode = ssl.CERT_REQUIRED
    upstream.socket = server_tls.wrap_socket(upstream.socket, server_side=True)
    threading.Thread(target=upstream.serve_forever, daemon=True).start()
    listeners = [upstream]

    def request(tls, *, valid_path=True):
        relay, (relay_url, _) = etebase_transport._bind_relay(("127.0.0.1", upstream.server_port, "/sync"), tls)
        threading.Thread(target=relay.serve_forever, daemon=True).start()
        listeners.append(relay)
        address = urlsplit(relay_url)
        path = address.path if valid_path else "/other/"
        connection = http.client.HTTPConnection(address.hostname, address.port, timeout=5)
        try:
            connection.request(
                "POST",
                path + "api/v1/collection/list_multi/?limit=3",
                b"fixture",
                {"Authorization": "Token fixture", "Content-Type": "application/msgpack"},
            )
            response = connection.getresponse()
            return response.status, response.read()
        finally:
            connection.close()

    try:
        tls = ssl.create_default_context(cafile=server_cert)
        assert request(tls)[0] == 502
        tls.load_cert_chain(client_cert, client_key)
        assert request(tls, valid_path=False)[0] == 404
        assert request(tls) == (201, b"reply")
        unknown_server = ssl.create_default_context(cafile=client_cert)
        unknown_server.load_cert_chain(client_cert, client_key)
        assert request(unknown_server)[0] == 502
    finally:
        for listener in reversed(listeners):
            listener.shutdown()
            listener.server_close()


def test_relay_drops_silent_connections_but_waits_for_accepted_requests(monkeypatch):
    class SyncServer(BaseHTTPRequestHandler):
        def do_POST(self):  # noqa: N802
            body = self.rfile.read(int(self.headers["Content-Length"]))
            self.send_response(200)
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *_args):
            pass

    monkeypatch.setattr(etebase_transport, "_RELAY_IDLE_TIMEOUT", 1)
    upstream = ThreadingHTTPServer(("127.0.0.1", 0), SyncServer)
    relay, (relay_url, _) = etebase_transport._bind_relay(("127.0.0.1", upstream.server_port, ""), None)
    for listener in (upstream, relay):
        threading.Thread(target=listener.serve_forever, daemon=True).start()
    address = urlsplit(relay_url)
    try:
        with socket.create_connection((address.hostname, address.port), timeout=30) as silent:
            assert silent.recv(1) == b""

        connection = http.client.HTTPConnection(address.hostname, address.port, timeout=30)
        try:
            connection.putrequest("POST", address.path + "api/v1/collection/list_multi/")
            connection.putheader("Content-Length", "7")
            connection.endheaders()
            time.sleep(3)  # Well past the limit for silent connections.
            connection.send(b"fixture")
            response = connection.getresponse()
            assert (response.status, response.read()) == (200, b"fixture")
        finally:
            connection.close()
    finally:
        for listener in (relay, upstream):
            listener.shutdown()
            listener.server_close()


def test_restore_never_retargets_legacy_session(monkeypatch):
    enrolled = "https://sync.example.test/sync/"
    other = "https://other.example.test/"

    def unexpected_relay(_url):
        pytest.fail("A legacy session must not be sent to a relay")

    monkeypatch.setattr(etebase_transport, "_relay", unexpected_relay)

    class Account:
        @staticmethod
        def restore(client, session, key):
            assert client == enrolled
            assert key is None
            return session  # The native SDK retains the endpoint in its own session.

    assert etebase_transport.restore(Account, lambda _, url: url, enrolled, other) == other


@pytest.mark.skipif(not _has_openssl(), reason="openssl required to generate test certificates")
@pytest.mark.parametrize("source", ["pem-environment", "pkcs12-settings"])
def test_real_sdk_signs_in_with_mtls_and_syncs_after_bridge_restart(tmp_path, source):
    server_dir, client_dir, data_dir = (tmp_path / name for name in ("server", "client", "data"))
    for directory in (server_dir, client_dir, data_dir):
        directory.mkdir()
    server_cert, server_key = _generate_localhost_certificate(server_dir)
    client_cert, client_key = _generate_localhost_certificate(client_dir)
    os.chmod(client_key, 0o600)
    user = {}
    events = []
    errors = []
    username, password = "fixture@example.test", "fixture-password"

    class SyncServer(BaseHTTPRequestHandler):
        def do_POST(self):  # noqa: N802
            try:
                self.handle_etebase_request()
            except Exception as exc:
                errors.append(exc)
                self.send_error(500)

        def reply(self, body, status=200):
            payload = msgpack.packb(body, use_bin_type=True)
            self.send_response(status)
            self.send_header("Content-Type", "application/msgpack")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def handle_etebase_request(self):
            assert self.connection.getpeercert(binary_form=True) == ssl.PEM_cert_to_DER_cert(client_cert.read_text())
            host = self.headers["Host"]
            assert host == f"localhost:{self.server.server_port}"
            request = urlsplit(self.path)
            assert request.path.startswith("/sync/api/v1/")
            endpoint = request.path.removeprefix("/sync/api/v1/")
            body = msgpack.unpackb(self.rfile.read(int(self.headers["Content-Length"])), raw=False)
            events.append(endpoint)
            if endpoint == "authentication/login_challenge/":
                assert body == {"username": username}
                if not user:
                    return self.reply({"detail": "User not properly init"}, 401)
                user["challenge"] = os.urandom(32)
                return self.reply({"salt": user["salt"], "challenge": user["challenge"], "version": 1})
            if endpoint == "authentication/signup/":
                user.update(body)
            elif endpoint == "authentication/login/":
                Ed25519PublicKey.from_public_bytes(user["loginPubkey"]).verify(body["signature"], body["response"])
                assert msgpack.unpackb(body["response"], raw=False) == {
                    "username": username, "challenge": user.pop("challenge"), "host": "localhost", "action": "login",
                }
            elif endpoint == "collection/list_multi/":
                assert self.headers["Authorization"] == "Token fixture"
                return self.reply({"data": [], "done": True, "stoken": "fixture-stoken"})
            else:
                raise AssertionError(f"Unexpected operation: {endpoint}")
            return self.reply({
                "token": "fixture",
                "user": {
                    "username": username, "email": username,
                    "pubkey": user["pubkey"], "encryptedContent": user["encryptedContent"],
                },
            })

    with ThreadingHTTPServer(("127.0.0.1", 0), SyncServer) as upstream:
        tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        tls.load_cert_chain(server_cert, server_key)
        tls.load_verify_locations(cafile=client_cert)
        tls.verify_mode = ssl.CERT_REQUIRED
        upstream.socket = tls.wrap_socket(upstream.socket, server_side=True)
        thread = threading.Thread(target=upstream.serve_forever, daemon=True)
        thread.start()
        server_url = f"https://localhost:{upstream.server_port}/sync/"
        if source == "pem-environment":
            enrollment = {
                "SILENTSUITE_BRIDGE_MTLS_SERVER_URL": server_url,
                "SILENTSUITE_BRIDGE_MTLS_CERT": str(client_cert),
                "SILENTSUITE_BRIDGE_MTLS_KEY": str(client_key),
            }
        else:
            bundle = client_dir / "device.p12"
            bundle.write_bytes(pkcs12.serialize_key_and_certificates(
                b"device",
                serialization.load_pem_private_key(client_key.read_bytes(), None),
                x509.load_pem_x509_certificate(client_cert.read_bytes()),
                None,
                serialization.BestAvailableEncryption(PKCS12_PASSWORD.encode()),
            ))
            os.chmod(bundle, 0o600)
            (data_dir / "settings.json").write_text(json.dumps({
                "clientCertServerUrl": server_url, "clientPkcs12File": str(bundle),
            }))
            # A runtime override: each Bridge process takes it out of its environment.
            enrollment = {"SILENTSUITE_BRIDGE_MTLS_PKCS12_PASSWORD": PKCS12_PASSWORD}
        env = {
            **{k: v for k, v in os.environ.items() if not k.startswith("SILENTSUITE_BRIDGE_MTLS_")},
            "SILENTSUITE_DATA_DIR": str(data_dir),
            **enrollment,
            "SSL_CERT_FILE": str(server_cert),
            "NO_PROXY": "127.0.0.1", "no_proxy": "127.0.0.1",
            "HTTP_PROXY": "http://127.0.0.1:1", "http_proxy": "http://127.0.0.1:1",
            "PYTHON_KEYRING_BACKEND": "keyring.backends.null.Keyring",
        }

        def bridge(code):
            # conftest mocks Etebase in pytest. Each independent Bridge process
            # imports the installed native package and has its own relay.
            result = subprocess.run(
                [sys.executable, "-c", code, server_url, username, password],
                env=env, capture_output=True, text=True, timeout=45,
            )
            assert result.returncode == 0, (result.stderr, errors)

        try:
            # This extra assertion exercises the Linux SDK's real TLS error
            # path. Other native TLS backends can hide the server alert.
            if sys.platform.startswith("linux"):
                bridge("""
import os
import sys
from silentsuite_bridge import config
from silentsuite_bridge.auth_browser import AuthenticationError, authenticate_and_store_account

url, username, password = sys.argv[1:]
# This process has no client certificate enrolled.
for key in list(os.environ):
    if key.startswith("SILENTSUITE_BRIDGE_MTLS_"):
        del os.environ[key]
config._mtls_password = None  # Already taken from the environment at import.
config.SETTINGS_FILE += ".absent"
for key in ("NO_PROXY", "no_proxy"):
    os.environ[key] = "localhost,127.0.0.1"
try:
    authenticate_and_store_account(username, password, url)
except AuthenticationError as exc:
    assert str(exc).startswith("This server requires a client certificate"), str(exc)
else:
    raise AssertionError("Certificate-free login was accepted")
""")
            assert not events
            bridge("""
import sys
from silentsuite_bridge.auth_browser import authenticate_and_store_account

url, username, password = sys.argv[1:]
# Provision a synthetic fixture account via the SDK's uninitialized-user
# flow, then do an actual signed login before persisting the tested session.
for _ in range(2):
    authenticate_and_store_account(username, password, url)
""")
            assert events[:4] == [
                "authentication/login_challenge/", "authentication/signup/",
                "authentication/login_challenge/", "authentication/login/",
            ]
            for _ in range(2):
                bridge("""
import sys
from etebase import Account, Client
from silentsuite_bridge.etebase_transport import restore
from silentsuite_bridge import etebase_transport
from silentsuite_bridge.radicale.etesync_cache import etesync_for_user
from silentsuite_bridge.radicale.creds import Credentials

url, username, _ = sys.argv[1:]
creds = Credentials()
assert creds.get_server_url(username) == url
session = creds.get_etebase(username)
for other in (url.replace("localhost", "127.0.0.1"), url.replace("/sync/", "/other/")):
    try:
        restore(Account, Client, other, session)
    except ValueError as exc:
        assert "different server" in str(exc)
    else:
        raise AssertionError("Repointed session was accepted")
with etesync_for_user(username) as (service, _):
    service.sync()
    assert service.user.stoken == "fixture-stoken"
_, relay, _, endpoint = etebase_transport._transport
relay.terminate()
relay.join(5)
assert not relay.is_alive()
assert endpoint.getsockname()[1] != 0
try:
    with etesync_for_user(username):
        raise AssertionError("Reused a session after its relay exited")
except ConnectionError as exc:
    assert "Restart Bridge" in str(exc)
""")
            assert events[4:] == ["collection/list_multi/", "collection/list_multi/"]
            assert not errors
        finally:
            upstream.shutdown()
            thread.join()


@pytest.mark.skipif(not _has_openssl(), reason="openssl required to generate test certificates")
def test_certificate_probe_sends_no_http_to_server(tmp_path, monkeypatch):
    cert, key = _generate_localhost_certificate(tmp_path)
    monkeypatch.setenv("SSL_CERT_FILE", str(cert))
    monkeypatch.setenv("no_proxy", "localhost")
    requests = []

    class SyncServer(BaseHTTPRequestHandler):
        def do_HEAD(self):  # noqa: N802
            requests.append(self.path)
            self.send_response(200)
            self.end_headers()

    with ThreadingHTTPServer(("127.0.0.1", 0), SyncServer) as server:
        tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        tls.load_cert_chain(cert, key)
        server.socket = tls.wrap_socket(server.socket, server_side=True)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            assert etebase_transport._probe_client_certificate(f"https://localhost:{server.server_port}/sync/") is None
            assert not requests
        finally:
            server.shutdown()
            thread.join()


@pytest.mark.parametrize("alert", [None, etebase_transport._CERT_REQUIRED])
def test_sdk_error_without_transport_detail_needs_a_verified_alert(monkeypatch, alert):
    from etebase import etebase_python

    url = "https://server.example.invalid"
    error = etebase_python.Error(f"error sending request for url ({url}/api/v1/authentication/login_challenge/)")

    class Account:
        @staticmethod
        def login(*args):
            raise error

    monkeypatch.setattr(etebase_transport, "_probe_client_certificate", lambda server: alert)
    expected = etebase_transport.ClientCertificateError if alert else etebase_python.Error
    with pytest.raises(expected) as raised:
        etebase_transport.login_session(Account, lambda *_: None, url, "alice@example.com", "secret")
    if alert:
        assert raised.value.__cause__ is error
        assert str(raised.value) == alert
    else:
        assert raised.value is error


def test_certificate_alert_does_not_confuse_server_trust_or_generic_handshake():
    reason = ssl.SSLError("test alert")
    reason.reason = "SSLV3_ALERT_BAD_CERTIFICATE"
    assert etebase_transport._certificate_alert(reason) == etebase_transport._CERT_REJECTED

    generic = ssl.SSLError("test alert")
    generic.reason = "SSLV3_ALERT_HANDSHAKE_FAILURE"
    assert etebase_transport._certificate_alert(generic) is None

    invalid_server = ssl.SSLCertVerificationError("untrusted server")
    invalid_server.reason = "CERTIFICATE_VERIFY_FAILED"
    assert etebase_transport._certificate_alert(invalid_server) is None


# --- Client identity files ------------------------------------------------------

from silentsuite_bridge import config  # noqa: E402
from silentsuite_bridge import external_host_store  # noqa: E402
from tests import mtls_fixtures  # noqa: E402
from tests.mtls_fixtures import SERVER_URL, MemoryKeyring, use_settings, write_pem, write_pkcs12  # noqa: E402

_posix = pytest.mark.skipif(os.name != "posix", reason="POSIX owner and mode check")


def _settings_pkcs12(tmp_path, monkeypatch, bundle, **environ):
    use_settings(monkeypatch, config, tmp_path, {"clientCertServerUrl": SERVER_URL, "clientPkcs12File": str(bundle)})
    for name, value in environ.items():
        monkeypatch.setenv(name, value)
    return config.client_identity_profile()


def _spki(certificate_or_key):
    public = getattr(certificate_or_key, "public_key")()
    return public.public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)


@pytest.mark.parametrize("mode", [0o600, 0o400])
def test_pem_identity_loads_into_private_copies(tmp_path, monkeypatch, mode):
    identity = mtls_fixtures.make_identity()
    cert, key = write_pem(tmp_path, identity, key_mode=mode)
    use_settings(monkeypatch, config, tmp_path, {}, SERVER_URL=SERVER_URL, CERT=str(cert), KEY=str(key))
    with etebase_transport.client_identity_files(config.client_identity_profile()) as (cert_copy, key_copy, secret):
        directory = os.path.dirname(cert_copy)
        if os.name == "posix":
            assert os.stat(directory).st_mode & 0o777 == 0o700
            assert os.stat(key_copy).st_mode & 0o777 == 0o600
        # The copy of the key is encrypted with a random password.
        with pytest.raises(TypeError):
            serialization.load_pem_private_key(open(key_copy, "rb").read(), None)
        copied = serialization.load_pem_private_key(open(key_copy, "rb").read(), secret.encode())
        assert _spki(copied) == _spki(identity[1])
        ssl.create_default_context().load_cert_chain(cert_copy, key_copy, password=secret)
    assert not os.path.exists(directory)


@_posix
@pytest.mark.parametrize("source", ["pem-environment", "pkcs12-settings"])
@pytest.mark.parametrize("mode", [0o644, 0o640, 0o700, 0o604])
def test_identity_key_readable_by_others_is_refused(tmp_path, monkeypatch, source, mode):
    if source == "pem-environment":
        # Bridge already shipped this source: existing installations get the same rule.
        cert, key = write_pem(tmp_path, key_mode=mode)
        use_settings(monkeypatch, config, tmp_path, {}, SERVER_URL=SERVER_URL, CERT=str(cert), KEY=str(key))
        private = key
    else:
        private = write_pkcs12(tmp_path, mode=mode)
        _settings_pkcs12(tmp_path, monkeypatch, private, SILENTSUITE_BRIDGE_MTLS_PKCS12_PASSWORD="x")
    with pytest.raises(etebase_transport.ClientIdentityError) as exc:
        with etebase_transport.client_identity_files(config.client_identity_profile()):
            pytest.fail("Unsafe key accepted")
    assert exc.value.user_message == (
        f"Bridge client identity file '{os.path.realpath(private)}' must be owned by the user running Bridge and have mode 0400 or 0600."
    )


@_posix
def test_identity_key_of_another_user_is_refused(tmp_path, monkeypatch):
    cert, key = write_pem(tmp_path)
    use_settings(monkeypatch, config, tmp_path, {}, SERVER_URL=SERVER_URL, CERT=str(cert), KEY=str(key))
    monkeypatch.setattr(etebase_transport.os, "geteuid", lambda: os.stat(key).st_uid + 1)
    with pytest.raises(etebase_transport.ClientIdentityError, match="must be owned by the user running Bridge"):
        etebase_transport.load_client_identity(config.client_identity_profile())


@_posix
def test_public_chain_may_be_readable(tmp_path, monkeypatch):
    cert, key = write_pem(tmp_path)
    os.chmod(cert, 0o644)
    use_settings(monkeypatch, config, tmp_path, {}, SERVER_URL=SERVER_URL, CERT=str(cert), KEY=str(key))
    etebase_transport.load_client_identity(config.client_identity_profile())


@_posix
def test_link_swapped_in_after_startup_and_non_files_are_refused(tmp_path, monkeypatch):
    cert, key = write_pem(tmp_path)
    use_settings(monkeypatch, config, tmp_path, {}, SERVER_URL=SERVER_URL, CERT=str(cert), KEY=str(key))
    profile = config.client_identity_profile()
    moved = tmp_path / "moved-key.pem"
    os.replace(key, moved)
    os.symlink(moved, key)
    with pytest.raises(etebase_transport.ClientIdentityError, match="missing, unreadable or a link"):
        etebase_transport.load_client_identity(profile)
    os.unlink(key)
    os.mkfifo(key, 0o600)
    with pytest.raises(etebase_transport.ClientIdentityError, match="regular file"):
        etebase_transport.load_client_identity(profile)


def test_control_characters_in_file_name_are_escaped(tmp_path, monkeypatch):
    missing = str(tmp_path / "bad\nname\x1b.pem")
    use_settings(monkeypatch, config, tmp_path, {}, SERVER_URL=SERVER_URL, CERT=missing, KEY=missing)
    with pytest.raises(etebase_transport.ClientIdentityError) as exc:
        etebase_transport.load_client_identity(config.client_identity_profile())
    message = exc.value.user_message
    assert "\n" not in message and "\x1b" not in message and "bad\\nname\\x1b.pem" in message


@pytest.mark.parametrize("problem", ["mismatch", "encrypted-key", "not-pem"])
def test_unusable_pem_identity_is_refused(tmp_path, monkeypatch, problem):
    cert, key = write_pem(tmp_path)
    if problem == "mismatch":
        other = tmp_path / "other"
        other.mkdir()
        os.replace(write_pem(other)[1], key)
    elif problem == "encrypted-key":
        loaded = serialization.load_pem_private_key(key.read_bytes(), None)
        key.write_bytes(loaded.private_bytes(
            serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
            serialization.BestAvailableEncryption(b"synthetic"),
        ))
    else:
        cert.write_bytes(b"not a certificate")
    use_settings(monkeypatch, config, tmp_path, {}, SERVER_URL=SERVER_URL, CERT=str(cert), KEY=str(key))
    with pytest.raises(etebase_transport.ClientIdentityError):
        etebase_transport.load_client_identity(config.client_identity_profile())


def test_pkcs12_chain_is_ordered_and_bound_to_its_key(tmp_path, monkeypatch):
    identity = mtls_fixtures.make_identity()
    bundle = write_pkcs12(tmp_path, identity)
    profile = _settings_pkcs12(tmp_path, monkeypatch, bundle,
                               SILENTSUITE_BRIDGE_MTLS_PKCS12_PASSWORD=mtls_fixtures.PKCS12_PASSWORD)
    key, chain, fingerprint = etebase_transport.load_client_identity(profile)
    assert [c.subject for c in chain] == [c.subject for c in identity[1:]]
    assert _spki(key) == _spki(identity[1])
    assert fingerprint == hashlib.sha256(bundle.read_bytes()).hexdigest()


def test_replacing_the_source_after_validation_does_not_change_what_is_loaded(tmp_path, monkeypatch):
    first = mtls_fixtures.make_identity("first-device")
    bundle = write_pkcs12(tmp_path, first)
    profile = _settings_pkcs12(tmp_path, monkeypatch, bundle,
                               SILENTSUITE_BRIDGE_MTLS_PKCS12_PASSWORD=mtls_fixtures.PKCS12_PASSWORD)
    with etebase_transport.client_identity_files(profile) as (cert_copy, key_copy, secret):
        write_pkcs12(tmp_path, mtls_fixtures.make_identity("second-device"), name="replacement.p12")
        os.replace(tmp_path / "replacement.p12", bundle)
        loaded = x509.load_pem_x509_certificates(open(cert_copy, "rb").read())[0]
        assert loaded.subject == first[1].subject


@pytest.mark.parametrize("password", ["wrong-password", ""])
def test_bad_password_override_fails_without_falling_back(tmp_path, monkeypatch, password):
    bundle = write_pkcs12(tmp_path)
    keyring = MemoryKeyring()
    monkeypatch.setattr(external_host_store, "_native_backend", lambda: keyring)
    profile = _settings_pkcs12(tmp_path, monkeypatch, bundle, SILENTSUITE_BRIDGE_MTLS_PKCS12_PASSWORD=password)
    fingerprint = hashlib.sha256(bundle.read_bytes()).hexdigest()
    external_host_store.save_client_certificate_password(
        etebase_transport._server_key(SERVER_URL), fingerprint, mtls_fixtures.PKCS12_PASSWORD,
    )
    with pytest.raises(etebase_transport.ClientIdentityError, match="could not be opened"):
        etebase_transport.load_client_identity(profile)


def test_saved_password_unlocks_only_its_server_and_bundle(tmp_path, monkeypatch):
    bundle = write_pkcs12(tmp_path)
    keyring = MemoryKeyring()
    monkeypatch.setattr(external_host_store, "_native_backend", lambda: keyring)
    profile = _settings_pkcs12(tmp_path, monkeypatch, bundle)
    with pytest.raises(etebase_transport.ClientIdentityError, match="--save-client-certificate-password"):
        etebase_transport.load_client_identity(profile)
    server = etebase_transport._server_key(SERVER_URL)
    fingerprint = hashlib.sha256(bundle.read_bytes()).hexdigest()
    external_host_store.save_client_certificate_password(server, fingerprint, mtls_fixtures.PKCS12_PASSWORD)
    assert etebase_transport.load_client_identity(profile)[2] == fingerprint
    # A replaced bundle reads the saved password as absent.
    write_pkcs12(tmp_path, name="device.p12")
    with pytest.raises(etebase_transport.ClientIdentityError, match="--save-client-certificate-password"):
        etebase_transport.load_client_identity(profile)
    keyring.locked = True
    with pytest.raises(etebase_transport.ClientIdentityError, match="Unlock the operating system credential store"):
        etebase_transport.load_client_identity(profile)


@pytest.mark.parametrize("url, configured", [
    (SERVER_URL, True),
    ("https://dav.example.test:8443/sync", True),
    ("https://DAV.example.test:8443/sync/", True),
    ("https://dav.example.test/sync/", False),
    ("https://dav.example.test:9443/sync/", False),
    ("https://dav.example.test:8443/other/", False),
    ("https://other.example.test:8443/sync/", False),
    ("http://dav.example.test:8443/sync/", False),
    ("", False),
    (None, False),
])
def test_client_certificate_configured_matches_the_exact_server(tmp_path, monkeypatch, url, configured):
    use_settings(monkeypatch, config, tmp_path, {}, SERVER_URL=SERVER_URL, PKCS12="/d.p12")
    assert etebase_transport.client_certificate_configured(url) is configured
    # A different server never loads the identity or starts a relay.
    if not configured and isinstance(url, str) and url:
        assert etebase_transport._relay(url) is None


def test_invalid_profile_refuses_network_use(tmp_path, monkeypatch):
    use_settings(monkeypatch, config, tmp_path, {}, SERVER_URL="http://dav.example.test/", PKCS12="/d.p12")
    assert etebase_transport.client_certificate_configured("http://dav.example.test/") is False
    with pytest.raises(etebase_transport.ClientIdentityError):
        etebase_transport._relay("https://server.silentsuite.io")


@pytest.mark.parametrize("url", ["https://dav.example.test:bad/", "https://[::1/"])
def test_malformed_enrollment_url_does_not_stop_startup(tmp_path, monkeypatch, url):
    use_settings(monkeypatch, config, tmp_path, {"clientCertServerUrl": url, "clientPkcs12File": "/d.p12"})
    etebase_transport.reconcile_saved_password()
    with pytest.raises(etebase_transport.ClientIdentityError):
        etebase_transport._relay("https://server.silentsuite.io")


def test_password_never_reaches_a_child_process(tmp_path, monkeypatch):
    bundle = write_pkcs12(tmp_path)
    _settings_pkcs12(tmp_path, monkeypatch, bundle, SILENTSUITE_BRIDGE_MTLS_PKCS12_PASSWORD="sentinel-password")
    process, pipe = etebase_transport._start_worker(mtls_fixtures.report_environment)
    try:
        assert etebase_transport._receive_worker(pipe, 30) is False
    finally:
        etebase_transport._stop_worker(process)


class _FakeProcess:
    def __init__(self, events):
        self.events = events

    def is_alive(self):
        return True

    def terminate(self):
        self.events.append("terminate")

    def join(self):
        self.events.append("join")

    def close(self):
        pass


@pytest.mark.parametrize("outcome", ["ok", "load-failed", "timeout"])
def test_relay_copies_last_until_the_worker_answers(tmp_path, monkeypatch, outcome):
    cert, key = write_pem(tmp_path)
    use_settings(monkeypatch, config, tmp_path, {}, SERVER_URL=SERVER_URL, CERT=str(cert), KEY=str(key))
    monkeypatch.setenv("NO_PROXY", "127.0.0.1")
    monkeypatch.setenv("no_proxy", "127.0.0.1")
    monkeypatch.setattr(etebase_transport, "_transport", None)
    events, started = [], {}

    def start(_target, _enrolled, cert_copy, key_copy, secret, _endpoint):
        started.update(cert=cert_copy, key=key_copy)
        return _FakeProcess(events), None

    def receive(_pipe, _timeout):
        assert os.path.exists(started["cert"]) and os.path.exists(started["key"])
        events.append("received")
        if outcome == "timeout":
            raise ConnectionError("Bridge mTLS worker did not respond")
        return ("127.0.0.1", 1) if outcome == "ok" else None

    real_rmtree = etebase_transport.shutil.rmtree

    def rmtree(path, **kwargs):
        events.append("cleanup")
        real_rmtree(path, **kwargs)

    monkeypatch.setattr(etebase_transport, "_start_worker", start)
    monkeypatch.setattr(etebase_transport, "_receive_worker", receive)
    monkeypatch.setattr(etebase_transport.shutil, "rmtree", rmtree)
    try:
        if outcome == "ok":
            assert etebase_transport._relay(SERVER_URL) == ("127.0.0.1", 1)
            assert events == ["received", "cleanup"]
        else:
            with pytest.raises((ValueError, ConnectionError)):
                etebase_transport._relay(SERVER_URL)
            # The worker is stopped and joined before its files are removed.
            assert events == ["received", "terminate", "join", "cleanup"]
        assert not os.path.exists(started["cert"]) and not os.path.exists(started["key"])
    finally:
        if etebase_transport._transport is not None:
            etebase_transport._transport[3].close()
        monkeypatch.setattr(etebase_transport, "_transport", None)


@pytest.mark.skipif(not _has_openssl(), reason="openssl required to generate test certificates")
def test_pkcs12_relay_presents_the_bundle_identity(tmp_path, monkeypatch):
    server_cert, server_key = _generate_localhost_certificate(tmp_path)
    identity = mtls_fixtures.make_identity()
    bundle = write_pkcs12(tmp_path, identity)
    seen = []

    class SyncServer(BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802
            seen.append(self.connection.getpeercert(binary_form=True))
            self.send_response(204)
            self.end_headers()

        def log_message(self, *_args):
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), SyncServer) as upstream:
        tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        tls.load_cert_chain(server_cert, server_key)
        root = identity[3].public_bytes(serialization.Encoding.PEM).decode()
        tls.load_verify_locations(cadata=root)
        tls.verify_mode = ssl.CERT_REQUIRED
        upstream.socket = tls.wrap_socket(upstream.socket, server_side=True)
        thread = threading.Thread(target=upstream.serve_forever, daemon=True)
        thread.start()
        url = f"https://localhost:{upstream.server_port}/sync/"
        use_settings(monkeypatch, config, tmp_path, {"clientCertServerUrl": url, "clientPkcs12File": str(bundle)})
        monkeypatch.setenv("SILENTSUITE_BRIDGE_MTLS_PKCS12_PASSWORD", mtls_fixtures.PKCS12_PASSWORD)
        monkeypatch.setenv("SSL_CERT_FILE", str(server_cert))
        monkeypatch.setenv("NO_PROXY", "127.0.0.1")
        monkeypatch.setenv("no_proxy", "127.0.0.1")
        monkeypatch.setattr(etebase_transport, "_transport", None)
        try:
            relay_url = etebase_transport._relay(url)[0]
            address = urlsplit(relay_url)
            connection = http.client.HTTPConnection(address.hostname, address.port, timeout=10)
            connection.request("GET", address.path + "api/v1/authentication/is_etebase/")
            assert connection.getresponse().status == 204
            connection.close()
            assert seen == [identity[1].public_bytes(serialization.Encoding.DER)]
        finally:
            if etebase_transport._transport is not None:
                _, process, _, endpoint = etebase_transport._transport
                etebase_transport._stop_worker(process)
                endpoint.close()
            monkeypatch.setattr(etebase_transport, "_transport", None)
            upstream.shutdown()
            thread.join()
