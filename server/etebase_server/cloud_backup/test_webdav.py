import base64
import hashlib
import io
import ipaddress
import logging
import socket
import ssl
import subprocess
import time
import traceback
from unittest.mock import Mock

import pytest

from etebase_server.hosted_caldav import transport

from . import webdav as w

HOST = "dav.example.org"
FOLDER = f"https://{HOST}/private-folder/"
NAME = "silentsuite-backup-20261225T093000Z-k3f9qz.ssbackup"
CHECK = "silentsuite-check-abc123"
DATA = b"ciphertext" * 1000
SHA = hashlib.sha256(DATA).hexdigest()
LOGIN = "Basic " + base64.b64encode("user:private-pässword".encode()).decode()

_connect = socket.create_connection


def dns(monkeypatch, *answers):
    run = Mock(return_value=Mock(stdout="".join(answer + "\n" for answer in answers).encode()))
    monkeypatch.setattr(transport.subprocess, "run", run)
    return run


@pytest.fixture(scope="module")
def certificate(make_certificate):
    return make_certificate(HOST)


@pytest.fixture
def dialed(monkeypatch):
    """Record where the client connects, and lead it to the local server instead."""
    calls = []

    def connect(address, timeout):
        calls.append(address)
        return _connect(("127.0.0.1", connect.port), timeout=timeout)
    monkeypatch.setattr(w.socket, "create_connection", connect)
    calls_and_port = Mock(calls=calls)
    calls_and_port.lead_to = lambda port: setattr(connect, "port", port)
    return calls_and_port


@pytest.fixture
def cloud(monkeypatch, serve_tls, certificate, dialed):
    """A public cloud with a valid certificate."""
    monkeypatch.setenv("SSL_CERT_FILE", certificate)
    dns(monkeypatch, "8.8.8.8")
    with serve_tls(certificate) as stub:
        dialed.lead_to(stub.port)
        yield stub


def client(url=FOLDER, **options):
    return w.WebDav(url, "user", "private-pässword", **options)


def local(stub, **options):
    return client(f"http://127.0.0.1:{stub.port}/private-folder", allow_private=True, **options)


def code_of(action, *args):
    """The code of the failure, after checking that nothing private is in what a log would show."""
    with pytest.raises(w.CloudError) as caught:
        action(*args)
    assert str(caught.value) == caught.value.code
    shown = "".join(line for line in traceback.format_exception(caught.value) if not line.startswith("  "))
    for private in ("example.org", "private-", "127.0.0.1", "8.8.8.8", LOGIN[6:], "silentsuite-backup"):
        assert private not in shown
    return caught.value.code


@pytest.mark.parametrize("value,path", [
    ("https://dav.example.org", "/"),
    ("  https://DAV.example.org:443/a//b \n", "/a/b/"),
    ("https://dav.example.org/remote.php/dav/files/me%40example.org/", "/remote.php/dav/files/me@example.org/"),
    ("https://dav.example.org/My Büro/100%25", "/My%20B%C3%BCro/100%25/"),
    ("https://dav.example.org/s/AbC123", "/public.php/dav/files/AbC123/"),
    ("https://dav.example.org/cloud/index.php/s/AbC123/", "/cloud/public.php/dav/files/AbC123/"),
    ("https://dav.example.org/a/index.php", "/a/index.php/"),
])
def test_accepted_address(value, path):
    assert w.parse_address(value) == w.Address(True, HOST, 443, path, share="public.php" in path)


OURS = "remote.php/webdav/SilentSuite-Backups/"


@pytest.mark.parametrize("typed,path,share,make_folder", [
    ("/s/AbC-123", "/public.php/dav/files/AbC-123/", True, False),
    ("/index.php/s/AbC123/", "/public.php/dav/files/AbC123/", True, False),
    ("/cloud/index.php/s/AbC123", "/cloud/public.php/dav/files/AbC123/", True, False),
    ("/remote.php/dav/files/me/My%20Backups", "/remote.php/dav/files/me/My%20Backups/", False, False),
    ("/remote.php/dav/files/me/s/Archive/", "/remote.php/dav/files/me/s/Archive/", False, False),
    ("/remote.php/dav/files/s/Archive", "/remote.php/dav/files/s/Archive/", False, False),
    ("/remote.php/webdav/s/Archive", "/remote.php/webdav/s/Archive/", False, False),
    ("/public.php/dav/files/token/s/Archive", "/public.php/dav/files/token/s/Archive/", False, False),
    ("/cloud/remote.php/webdav", "/cloud/remote.php/webdav/", False, False),
    ("/public.php/dav/files/AbC123/sub", "/public.php/dav/files/AbC123/sub/", False, False),
    ("", "/" + OURS, False, True), ("/", "/" + OURS, False, True), ("/index.php", "/" + OURS, False, True),
    ("/cloud", "/cloud/" + OURS, False, True), ("/cloud/index.php/", "/cloud/" + OURS, False, True),
])
def test_nextcloud_address(typed, path, share, make_folder):
    expected = w.Address(True, HOST, 443, path, share, make_folder)
    assert w.parse_address(f"https://{HOST}{typed}", nextcloud=True) == expected


@pytest.mark.parametrize("typed", [
    "/apps/files", "/index.php/apps/files", "/index.php/login", "/cloud/apps/files", "/s/not_a_token", "/s/AbC123/download",
])
def test_nextcloud_page_that_is_not_a_folder(typed):
    with pytest.raises(w.CloudError) as caught:
        w.parse_address(f"https://{HOST}{typed}", nextcloud=True)
    assert caught.value.code == "invalid"


def test_target_digest():
    digest = w.target_digest(w.parse_address(FOLDER), "ana")
    assert digest == hashlib.sha256(b"webdav\nhttps://dav.example.org:443/private-folder/\nana").hexdigest()
    assert digest == w.target_digest(w.parse_address("https://DAV.example.org:443/private-folder"), "ana")
    assert digest != w.target_digest(w.parse_address(FOLDER), "ben")
    for other in (f"https://{HOST}/", f"https://x.{HOST}/private-folder/"):
        assert digest != w.target_digest(w.parse_address(other), "ana")
    local_address = w.parse_address(f"https://{HOST}:8443/private-folder/", allow_private=True)
    assert digest != w.target_digest(local_address, "ana")
    plain = w.parse_address(f"http://{HOST}:8443/private-folder/", allow_private=True)
    assert w.target_digest(plain, "ana") != w.target_digest(local_address, "ana")


REFUSED_ALWAYS = [
    "", "dav.example.org", "//dav.example.org/", "ftp://dav.example.org/", "file:///etc/passwd", "https://", "https:///a",
    "https://user@dav.example.org/", "https://user:secret@dav.example.org/", "https://8.8.8.8@dav.example.org/",
    "https://dav.example.org/?x", "https://dav.example.org/?", "https://dav.example.org/#x", "https://dav.example.org\\@x.org/",
    "https://dav.example.org/a/../b", "https://dav.example.org/%2e%2e/b", "https://dav.example.org/a%2Fb",
    "https://dav.example.org/a%5Cb", "https://dav.example.org/%00", "https://dav.example.org/%0d%0aX:y",
    "https://dav.example.org/a\r\nX: y", "https://dav.exa\tmple.org/", "https://dav.example.org/%zz", "https://dav.example.org/%FF",
    "https://dav.example.org./", "https://dav..example.org/", "https://-dav.example.org/", "https://dav_example.org/",
    "https://büro.example.org/", "https://１２７.0.0.1/", "https://dav%2eexample.org/", "https://dav.example.org:0/",
    "https://dav.example.org:x/", "https://dav.example.org:99999/", "https://[::1/", "https://[fe80::1%25eth0]/",
    "https://dav.example.org/" + "a" * 2000, "https://" + "a" * 64 + ".example.org/", "https://" + "a." * 130 + "org/",
]
REFUSED_HOSTED = [
    "http://dav.example.org/", "https://dav.example.org:8443/", "https://dav.example.org:80/", "https://localhost/",
    "https://nextcloud/", "https://127.0.0.1/", "https://8.8.8.8/", "https://127.1/", "https://2130706433/",
    "https://0x7f.0x1/", "https://0x7f000001/", "https://[::1]/", "https://[::ffff:8.8.8.8]/", "https://192.168.1.5/",
]


@pytest.mark.parametrize("value", REFUSED_ALWAYS + REFUSED_HOSTED)
def test_refused_address(value):
    assert code_of(w.parse_address, value) == "invalid"
    with pytest.raises(w.CloudError):
        w.parse_address(value, nextcloud=True)


@pytest.mark.parametrize("value", REFUSED_ALWAYS)
def test_refused_address_in_an_allowed_private_network(value):
    with pytest.raises(w.CloudError) as caught:
        w.parse_address(value, allow_private=True)
    assert caught.value.code == "invalid"


@pytest.mark.parametrize("value,expected", [
    ("http://nextcloud/", (False, "nextcloud", 80)), ("https://nas.local:8443", (True, "nas.local", 8443)),
    ("http://192.168.1.5:8080/", (False, "192.168.1.5", 8080)), ("https://[fd00::5]/", (True, "fd00::5", 443)),
])
def test_private_network_address(value, expected):
    address = w.parse_address(value, allow_private=True)
    assert (address.tls, address.host, address.port) == expected


@pytest.mark.parametrize("answer", [
    "127.0.0.1", "10.0.0.1", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "192.0.2.1", "224.1.1.1",
    "0.0.0.0", "255.255.255.255", "::1", "::", "fe80::1", "fc00::1", "ff02::1", "2002:7f00:1::", "64:ff9b::a00:1",
    "::ffff:10.0.0.1", "::ffff:8.8.8.8",
])
def test_one_answer_that_is_not_public_refuses_the_host(monkeypatch, cloud, dialed, answer):
    for answers in ([answer], ["8.8.8.8", answer], [answer, "8.8.8.8"]):
        dns(monkeypatch, *answers)
        assert code_of(client().put, NAME, io.BytesIO(DATA)) == "private_address"
    assert not dialed.calls and not cloud.requests


@pytest.mark.parametrize("failure", [
    subprocess.TimeoutExpired([HOST], 3), subprocess.CalledProcessError(1, [HOST]), OSError(HOST),
])
def test_failed_lookup(monkeypatch, cloud, dialed, failure):
    dns(monkeypatch).side_effect = failure
    assert code_of(client().size, NAME) == "unreachable"
    assert not dialed.calls


def test_connects_to_the_checked_address_and_checks_again_every_time(monkeypatch, cloud, dialed):
    lookup = dns(monkeypatch, "8.8.8.8", "2606:4700::1111")
    in_process = Mock(wraps=socket.getaddrinfo)
    monkeypatch.setattr(w.socket, "getaddrinfo", in_process)
    dav = client()
    dav.put(NAME, io.BytesIO(DATA))
    assert dialed.calls == [("8.8.8.8", 443)]
    assert lookup.call_args.args[0][-1] == HOST + "."
    assert HOST not in str(in_process.call_args_list)
    [(method, path, headers)] = cloud.requests
    assert (method, path) == ("PUT", "/private-folder/" + NAME)
    assert headers["Host"] == HOST and headers["Authorization"] == LOGIN and headers["Connection"] == "close"
    # The same name now leads into our own network.
    dns(monkeypatch, "127.0.0.1")
    assert code_of(dav.size, NAME) == "private_address"
    assert len(dialed.calls) == len(cloud.requests) == 1


def test_no_login_before_the_certificate_is_checked(monkeypatch, serve_tls, make_certificate, certificate, dialed):
    dns(monkeypatch, "8.8.8.8")
    other = make_certificate("other.example.org")
    # Presented and trusted: a valid certificate of another host, then one nobody vouches for.
    for presented, trusted in ((other, other), (certificate, other)):
        monkeypatch.setenv("SSL_CERT_FILE", trusted)
        with serve_tls(presented) as stub:
            dialed.lead_to(stub.port)
            assert code_of(client().put, NAME, io.BytesIO(DATA)) == "tls"
            assert not stub.requests


def test_tls_rules(monkeypatch, cloud):
    used, wrap = [], ssl.SSLContext.wrap_socket

    def record(context, connection, **options):
        if not options.get("server_side"):  # The test server uses the same class.
            used.append((context.minimum_version, context.verify_mode, context.check_hostname, options))
        return wrap(context, connection, **options)
    monkeypatch.setattr(w.ssl.SSLContext, "wrap_socket", record)
    client().size(NAME)
    assert used == [(ssl.TLSVersion.TLSv1_2, ssl.CERT_REQUIRED, True, {"server_hostname": HOST})]


def test_no_login_to_a_server_without_tls(monkeypatch, dav, dialed):
    dns(monkeypatch, "8.8.8.8")
    dialed.lead_to(dav.port)
    assert code_of(client().size, NAME) in ("tls", "unreachable")
    assert not dav.requests


def test_file_round_trip(cloud):
    dav = client()
    stream = io.BytesIO(DATA)
    stream.read(5)
    dav.put(NAME, stream)
    assert cloud.files == {"/private-folder/" + NAME: DATA}
    assert dav.size(NAME) == len(DATA)
    assert dav.matches(NAME, len(DATA), SHA)
    assert not dav.matches(NAME, len(DATA), "0" * 64)
    assert not dav.matches(NAME, len(DATA) - 1, SHA)
    assert not dav.matches(NAME, len(DATA) + 1, SHA)
    dav.delete(NAME)
    dav.delete(NAME)
    assert dav.size(NAME) is None
    assert code_of(dav.matches, NAME, len(DATA), SHA) == "not_found"


@pytest.mark.parametrize("name", [
    "", "photo.jpg", "../" + NAME, NAME + "/x", NAME + "\n", "x" + NAME, NAME.upper(), CHECK + "?x", CHECK + "%2e",
])
def test_only_our_own_names(cloud, name):
    dav = client()
    for action in (lambda: dav.put(name, io.BytesIO(DATA)), lambda: dav.matches(name, 1, SHA),
                   lambda: dav.size(name), lambda: dav.delete(name)):
        with pytest.raises(ValueError):
            action()
    assert not cloud.requests


@pytest.mark.parametrize("status,code", [
    (301, "redirect"), (302, "redirect"), (303, "redirect"), (307, "redirect"), (308, "redirect"), (304, "redirect"),
    (400, "forbidden"), (401, "unauthorized"), (403, "forbidden"), (404, "not_found"), (405, "forbidden"),
    (409, "not_found"), (410, "not_found"), (413, "too_large"), (423, "unreachable"), (429, "unreachable"),
    (500, "unreachable"), (502, "unreachable"), (503, "unreachable"), (507, "full"), (206, "unreachable"),
])
def test_answers_and_no_second_request(cloud, dialed, status, code):
    for method in ("PUT", "GET", "HEAD", "DELETE"):
        cloud.answer(method, status, Location=f"https://{HOST}/elsewhere/")
    dav = client()
    assert code_of(dav.put, CHECK, io.BytesIO(DATA)) == code
    assert code_of(dav.matches, CHECK, len(DATA), SHA) == code
    if status == 404:
        assert dav.size(CHECK) is None
        dav.delete(CHECK)
    else:
        assert code_of(dav.size, CHECK) == code
        assert code_of(dav.delete, CHECK) == code
    assert len(cloud.requests) == len(dialed.calls) == 4


def test_retry_after(cloud):
    for value, expected in (("120", 120), ("soon", None)):
        cloud.answer("PUT", 503, Retry_After=value)
        with pytest.raises(w.CloudError) as caught:
            client().put(CHECK, io.BytesIO(DATA))
        assert caught.value.retry_after == expected


def test_size_the_server_does_not_say(cloud):
    def reply(handler):
        handler.send_response(200)
        handler.send_header("Transfer-Encoding", "chunked")
        handler.end_headers()
    cloud.answers["HEAD"] = reply
    assert client().size(NAME) is None


def drip(start):
    """Send `start`, then one byte at a time for as long as the client listens."""
    def reply(handler):
        handler.wfile.write(start)
        while True:
            handler.wfile.write(b"x")
            time.sleep(0.02)
    return reply


@pytest.mark.parametrize("start", [
    b"HTTP/1.1 200 OK\r\nX-Slow: ", b"HTTP/1.1 200 OK\r\n\r\n", b"HTTP/1.1 200 OK\r\nContent-Length: 1000000\r\n\r\n",
])
def test_deadline_ends_a_dripping_answer(monkeypatch, cloud, start):
    cloud.answers["GET"] = drip(start)
    monkeypatch.setattr(w, "BASE_SECONDS", 0.5)
    began = time.monotonic()
    assert code_of(client().matches, NAME, 5000, SHA) == "unreachable"
    assert 0.4 < time.monotonic() - began < 5


def test_deadline_ends_a_stalled_upload(monkeypatch, cloud):
    cloud.answers["PUT"] = lambda handler: time.sleep(3)
    monkeypatch.setattr(w, "BASE_SECONDS", 0.5)
    monkeypatch.setattr(w, "BYTES_PER_SECOND", 1 << 40)
    began = time.monotonic()
    assert code_of(client().put, NAME, io.BytesIO(bytes(32 << 20))) == "unreachable"
    assert time.monotonic() - began < 2.5


def test_deadline_ends_a_stalled_handshake(monkeypatch, dialed):
    dns(monkeypatch, "8.8.8.8")
    monkeypatch.setattr(w, "BASE_SECONDS", 0.5)
    with socket.create_server(("127.0.0.1", 0)) as silent:
        dialed.lead_to(silent.getsockname()[1])
        began = time.monotonic()
        assert code_of(client().size, NAME) == "unreachable"
        assert time.monotonic() - began < 5


def test_idle_server(monkeypatch, cloud):
    cloud.answers["GET"] = lambda handler: time.sleep(2)
    monkeypatch.setattr(w, "IDLE_SECONDS", 0.3)
    began = time.monotonic()
    assert code_of(client().matches, NAME, 1, SHA) == "unreachable"
    assert time.monotonic() - began < 1.5


def test_passed_deadline_connects_nowhere(monkeypatch, cloud, dialed):
    monkeypatch.setattr(w, "BASE_SECONDS", -1)
    assert code_of(client().size, NAME) == "unreachable"
    assert not dialed.calls


def test_time_allowed_grows_with_the_size(monkeypatch):
    asked = Mock()
    monkeypatch.setattr(w, "request", asked)
    monkeypatch.setattr(w, "monotonic", lambda: 1000)
    client()._request("GET", "/", size=256 << 20)
    assert asked.call_args.args[-1] == 1000 + 30 + 1024


@pytest.mark.parametrize("header", [b"", b"Content-Length: 1000000000000\r\n"])
def test_oversized_answer_is_not_read_to_the_end(cloud, header):
    sent = []

    def flood(handler):
        handler.wfile.write(b"HTTP/1.1 200 OK\r\n" + header + b"\r\n")
        while len(sent) < 10000:
            handler.wfile.write(DATA)
            sent.append(1)
    cloud.answers["GET"] = flood
    assert not client().matches(NAME, len(DATA), SHA)
    assert len(sent) < 10000


def test_interrupted_download_is_not_called_damaged(cloud):
    def reply(handler):
        handler.wfile.write(b"HTTP/1.1 200 OK\r\nContent-Length: %d\r\n\r\n" % len(DATA) + DATA[:100])
        handler.close_connection = True
    cloud.answers["GET"] = reply
    assert code_of(client().matches, NAME, len(DATA), SHA) == "unreachable"


@pytest.mark.parametrize("answer", [b"", b"nonsense\r\n\r\n", b"HTTP/1.1 200 OK\r\n" + b"X: y\r\n" * 200 + b"\r\n",
                                    b"HTTP/1.1 200 OK\r\nX: " + b"y" * 70000 + b"\r\n\r\n",
                                    b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\nzz\r\n"])
def test_malformed_answer(cloud, answer):
    def reply(handler):
        handler.wfile.write(answer)
        handler.close_connection = True
    cloud.answers["GET"] = reply
    assert code_of(client().matches, NAME, len(DATA), SHA) == "unreachable"


def test_refusal_before_the_upload_is_read(cloud):
    def reply(handler):
        handler.reply(507)
        time.sleep(1)  # Keep the connection, as servers do so that the answer is not lost.
    cloud.answers["PUT"] = reply
    assert code_of(client().put, NAME, io.BytesIO(bytes(1 << 20))) == "full"


def test_request_leaves_redirects_and_bodies_to_the_caller(cloud):
    cloud.answers["PUT"] = lambda handler: handler.reply(308, b"rest", {"Range": "bytes=0-9"})
    with w.request(HOST, "PUT", "/session", {"X-Extra": "1"}, b"", time.monotonic() + 10) as response:
        assert (response.status, response.getheader("Range"), response.read(100)) == (308, "bytes=0-9", b"rest")
    [(_, path, headers)] = cloud.requests
    assert path == "/session" and headers["X-Extra"] == "1" and "Authorization" not in headers


@pytest.mark.parametrize("nextcloud", [True, False])
def test_explicit_dav_folder_keeps_the_login(cloud, nextcloud):
    folder = "/remote.php/dav/files/me/s/Archive/"
    client(f"https://{HOST}{folder}", nextcloud=nextcloud).put(CHECK, io.BytesIO(DATA))
    [(_, path, headers)] = cloud.requests
    assert path == folder + CHECK
    assert headers["Authorization"] == LOGIN


def test_folder_link_needs_no_user_name(cloud):
    w.WebDav(f"https://{HOST}/s/AbC123", "", "link-password").put(CHECK, io.BytesIO(DATA))
    [(_, path, headers)] = cloud.requests
    assert path == "/public.php/dav/files/AbC123/" + CHECK
    assert base64.b64decode(headers["Authorization"][6:]) == b"anonymous:link-password"


@pytest.mark.parametrize("url,nextcloud", [
    (FOLDER, False), (f"https://{HOST}/remote.php/dav/files/me/", True), (f"https://{HOST}", True),
])
@pytest.mark.parametrize("username,password", [("", "private-pässword"), ("a:b", "private-pässword"), ("user", "")])
def test_login_that_cannot_work(url, nextcloud, username, password):
    with pytest.raises(w.CloudError) as caught:
        w.WebDav(url, username, password, nextcloud=nextcloud)
    assert caught.value.code == "invalid"


def test_folder_link_needs_a_password():
    assert code_of(w.WebDav, f"https://{HOST}/s/AbC123", "user", "") == "invalid"


def test_our_own_folder(cloud):
    dav = w.WebDav(f"https://{HOST}", "me@example.org", "private-pässword", nextcloud=True)
    dav.make_folder()
    dav.make_folder()
    dav.put(CHECK, io.BytesIO(DATA))
    assert [request[:2] for request in cloud.requests] == [
        ("MKCOL", "/" + OURS), ("MKCOL", "/" + OURS), ("PUT", "/" + OURS + CHECK)]
    for status, code in ((302, "redirect"), (401, "unauthorized"), (403, "forbidden"), (404, "not_found"),
                         (409, "not_found"), (500, "unreachable"), (503, "unreachable"), (507, "full")):
        cloud.answer("MKCOL", status)
        assert code_of(dav.make_folder) == code


def test_a_folder_the_user_named_is_never_created(cloud):
    for dav in (client(), client(f"https://{HOST}/s/AbC123"),
                client(f"https://{HOST}/remote.php/dav/files/me/", nextcloud=True)):
        with pytest.raises(ValueError):
            dav.make_folder()
    assert not cloud.requests


def test_allowed_private_network(dav):
    cloud = local(dav)
    cloud.put(NAME, io.BytesIO(DATA))
    assert cloud.matches(NAME, len(DATA), SHA)
    assert dav.requests[0][2]["Host"] == f"127.0.0.1:{dav.port}"
    dav.answer("DELETE", 302, Location="/elsewhere")
    assert code_of(cloud.delete, NAME) == "redirect"
    assert len(dav.requests) == 3


@pytest.mark.parametrize("answers,expected", [
    (["fe80::1", "192.168.1.5"], "192.168.1.5"), (["::ffff:192.168.1.5"], "192.168.1.5"), (["fd00::5"], "fd00::5"),
    (["169.254.169.254"], None), (["::ffff:169.254.169.254"], None), (["fe80::1"], None), (["0.0.0.0"], None),
    (["224.0.0.1"], None),
])
def test_link_local_stays_closed_in_an_allowed_private_network(monkeypatch, answers, expected):
    found = [(None, None, None, "", (answer, 80)) for answer in answers]
    monkeypatch.setattr(w.socket, "getaddrinfo", Mock(return_value=found))
    if expected:
        assert w._lookup("nas.local", 80, True) == expected
    else:
        assert code_of(w._lookup, "nas.local", 80, True) == "private_address"


def test_private_network_is_an_explicit_choice(dav):
    """Without the switch even a caller that skips the address check gets no private connection."""
    with pytest.raises(w.CloudError):
        with w.request("127.0.0.1", "GET", "/", {}, None, time.monotonic() + 5, port=dav.port, tls=False):
            pass
    assert not dav.requests


def test_nothing_is_logged(monkeypatch, cloud, caplog):
    caplog.set_level(logging.DEBUG)
    client().put(NAME, io.BytesIO(DATA))
    cloud.answer("PUT", 401)
    code_of(client().put, NAME, io.BytesIO(DATA))
    dns(monkeypatch, "10.0.0.1")
    code_of(client().put, NAME, io.BytesIO(DATA))
    assert not caplog.records
    assert "private" not in repr(client())


def test_resolver_of_the_hosted_calendar(monkeypatch):
    """This package relies on this behaviour and does not own it."""
    dns(monkeypatch, "2606:4700::1111", "8.8.4.4", "8.8.8.8")
    assert transport._resolve(HOST) == "8.8.4.4"
    assert ipaddress.ip_address(transport._resolve(HOST)).is_global
    dns(monkeypatch, "8.8.8.8", "10.0.0.1")
    with pytest.raises(transport.ProviderError):
        transport._resolve(HOST)
