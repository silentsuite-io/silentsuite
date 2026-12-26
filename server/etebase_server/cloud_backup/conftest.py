"""An in-process WebDAV server, so the client is tested over real sockets and real TLS."""

import ssl
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread

import pytest


class DavStub:
    def __init__(self):
        self.files = {}  # Path to content.
        self.folders = set()
        self.requests = []  # (method, path, headers), in order of arrival.
        self.answers = {}  # Method to a function that takes over the whole exchange.

    def answer(self, method, status, **headers):
        """Answer every request of this method with a bare status."""
        def reply(handler):
            # Closing with unread input would reset the connection and could lose the answer.
            handler.rfile.read(int(handler.headers.get("Content-Length", 0)))
            handler.reply(status, headers=headers)
        self.answers[method] = reply


class _Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def reply(self, status, body=b"", headers=None):
        self.send_response(status)
        self.send_header("Content-Length", str(len(body)))
        for name, value in (headers or {}).items():
            self.send_header(name.replace("_", "-"), value)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _serve(self):
        stub = self.server.stub
        stub.requests.append((self.command, self.path, dict(self.headers)))
        if self.command in stub.answers:
            stub.answers[self.command](self)
        elif self.command == "PUT":
            stub.files[self.path] = self.rfile.read(int(self.headers["Content-Length"]))
            self.reply(201)
        elif self.command == "MKCOL":
            self.reply(405 if self.path in stub.folders else 201)
            stub.folders.add(self.path)
        elif self.path not in stub.files:
            self.reply(404)
        elif self.command == "DELETE":
            del stub.files[self.path]
            self.reply(204)
        else:
            self.reply(200, stub.files[self.path])

    do_PUT = do_GET = do_HEAD = do_DELETE = do_MKCOL = _serve  # noqa: N815


class _Server(ThreadingHTTPServer):
    daemon_threads = True

    def handle_error(self, request, client_address):
        pass  # Clients that hang up are part of the tests.


@contextmanager
def _serving(certificate=None):
    with _Server(("127.0.0.1", 0), _Handler) as server:
        server.stub = stub = DavStub()
        stub.port = server.server_address[1]
        if certificate:
            context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            context.minimum_version = ssl.TLSVersion.TLSv1_2
            context.load_cert_chain(certificate)
            # The handshake then happens in the thread of the connection, not in the accept loop.
            server.socket = context.wrap_socket(server.socket, server_side=True, do_handshake_on_connect=False)
        thread = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        thread.start()
        try:
            yield stub
        finally:
            server.shutdown()
            thread.join()


@pytest.fixture
def dav():
    """A plain HTTP server on the loopback address."""
    with _serving() as stub:
        yield stub


@pytest.fixture(scope="session")
def make_certificate(tmp_path_factory):
    def make(host):
        from cryptography import x509
        from cryptography.hazmat.primitives import hashes, serialization
        from cryptography.hazmat.primitives.asymmetric import ec
        from cryptography.x509.oid import NameOID

        key = ec.generate_private_key(ec.SECP256R1())
        name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "Synthetic test server")])
        now = datetime.now(timezone.utc)
        certificate = (
            x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key())
            .serial_number(x509.random_serial_number())
            .not_valid_before(now - timedelta(days=1)).not_valid_after(now + timedelta(days=1))
            .add_extension(x509.SubjectAlternativeName([x509.DNSName(host)]), critical=False)
            .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True)
            .sign(key, hashes.SHA256())
        )
        path = tmp_path_factory.mktemp("certificate") / "server.pem"
        path.write_bytes(certificate.public_bytes(serialization.Encoding.PEM) + key.private_bytes(
            serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()))
        return str(path)
    return make


@pytest.fixture
def serve_tls():
    """Start a TLS server: `with serve_tls(certificate_path) as stub`."""
    return _serving
