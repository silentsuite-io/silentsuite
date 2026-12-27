"""No DNS, TLS or HTTP traffic. Exercise the socket boundary with synthetic peers."""

import socket
import subprocess
from email.message import Message
from unittest.mock import MagicMock, Mock

import pytest

from . import transport as t

INPUT = {"endpoint": "https://dav.example.org/cal/", "username": "user", "appPassword": "private", "consent": True}


@pytest.mark.parametrize("value", [
    "http://dav.example.org/", "https://user@dav.example.org/", "https://dav.example.org:8443/",
    "https://127.0.0.1/", "https://[::1]/", "https://2130706433/", "https://localhost/",
    "//elsewhere.example.org/", "https://other.example.org/", "https://dav.example.org./",
    "/cal/a?x", "/cal/a#x", "/cal/../x", "/cal/%2e%2e/x", "/cal/a%2Fb", "/cal/%255c",
    "/cal/a\\b", "/cal/%61", "/cal//a", "cal/a", "/cal/a;param", "/cal/a%00", "/cal/%FF", "https://dav.example.org:0443/",
])
def test_bad_target(value):
    with pytest.raises(t.ProviderError):
        t.absolute(value, "https://dav.example.org")


@pytest.mark.parametrize("address", [
    "127.0.0.1", "169.254.169.254", "10.0.0.1", "100.64.0.1", "192.0.0.9", "192.0.2.1",
    "224.1.1.1", "::1", "::ffff:8.8.8.8", "fe80::1", "fc00::1", "2002:808:808::", "ff02::1",
])
def test_one_bad_answer_blocks_all(monkeypatch, address):
    run = Mock(return_value=Mock(stdout=f"8.8.8.8\n{address}\n".encode()))
    monkeypatch.setattr(t.subprocess, "run", run)
    with pytest.raises(t.NonPublicAddress):
        t._resolve("dav.example.org")
    assert run.call_args.args[0][-1] == "dav.example.org."
    assert run.call_args.kwargs["timeout"] == 3


@pytest.fixture
def peer(monkeypatch):
    resolver = Mock(return_value=Mock(stdout=b"8.8.8.8\n"))
    monkeypatch.setattr(t.subprocess, "run", resolver)
    raw = MagicMock()
    raw.getpeername.return_value = ("8.8.8.8", 443)
    dial = MagicMock()
    dial.return_value.__enter__.return_value = raw
    monkeypatch.setattr(t.socket, "socket", dial)
    context = MagicMock()
    monkeypatch.setattr(t.ssl, "SSLContext", Mock(return_value=context))
    conn = MagicMock()
    monkeypatch.setattr(t.http.client, "HTTPConnection", Mock(return_value=conn))
    response = conn.getresponse.return_value.__enter__.return_value
    response.status = 200
    response.headers = Message()
    response.headers["Content-Length"] = "2"
    response.read.return_value = b"ok"
    return resolver, dial, raw, context, conn, response


def test_pinned_tls_and_rebinding(peer):
    resolver, dial, raw, context, conn, _ = peer
    guard = Mock()
    client = t.Transport(INPUT, guard)
    assert client.request("GET", "/cal/e.ics")[2] == b"ok"
    dial.assert_called_once_with(socket.AF_INET, socket.SOCK_STREAM)
    raw.connect.assert_called_once_with(("8.8.8.8", 443))
    context.wrap_socket.assert_called_once_with(raw, server_hostname="dav.example.org")
    assert conn.auto_open == 0
    headers = conn.request.call_args.kwargs["headers"]
    assert headers["Host"] == "dav.example.org" and headers["Authorization"].startswith("Basic ")
    assert guard.call_count == 2
    resolver.return_value.stdout = b"127.0.0.1\n"
    with pytest.raises(t.ProviderError):
        client.request("GET", "/cal/e.ics")
    assert dial.call_count == conn.request.call_count == 1


@pytest.mark.parametrize("failure", ["peer", "dns", "tls", "guard"])
def test_no_credentials_before_verification(peer, failure):
    resolver, _, raw, context, conn, _ = peer
    guard = Mock()
    if failure == "peer":
        raw.getpeername.return_value = ("8.8.4.4", 443)
    elif failure == "dns":
        resolver.side_effect = subprocess.TimeoutExpired("private", 3)
    elif failure == "guard":
        guard.side_effect = [None, t.ProviderError("denied")]
    else:
        context.wrap_socket.side_effect = OSError("private")
    with pytest.raises(t.ProviderError) as caught:
        t.Transport(INPUT, guard).request("GET", "/cal/")
    assert "private" not in str(caught.value)
    conn.request.assert_not_called()


@pytest.mark.parametrize("status,code", [(302, "transient"), (401, "unauthorized"), (429, "transient")])
def test_no_retry(peer, status, code):
    *_, conn, response = peer
    response.status = status
    response.getheader.return_value = "120"
    with pytest.raises(t.ProviderError) as caught:
        t.Transport(INPUT, Mock()).request("GET", "/cal/")
    assert caught.value.code == code
    if status == 429:
        assert caught.value.retry_after == 120
    conn.request.assert_called_once()


@pytest.mark.parametrize("key,value", [
    ("Content-Length", "2"), ("Transfer-Encoding", "chunked"), ("Content-Encoding", "gzip"),
])
def test_ambiguous_response(peer, key, value):
    response = peer[-1]
    response.headers[key] = value
    with pytest.raises(t.ProviderError):
        t._receive(response, 16)


def test_partial_or_oversize(peer):
    response = peer[-1]
    response.read.return_value = b"x"
    for limit in (1, 16):
        with pytest.raises(t.ProviderError):
            t._receive(response, limit)


@pytest.mark.parametrize("method,status", [("PUT", 201), ("PUT", 200), ("DELETE", 200)])
def test_close_delimited_mutation_acknowledgement(peer, method, status):
    response = peer[-1]
    del response.headers["Content-Length"]
    response.status = status
    response.will_close = True
    assert t.Transport(INPUT, Mock()).request(method, "/cal/e.ics")[0] == status
    with pytest.raises(t.ProviderError):
        t._receive(response, 1, method=method)
    response.will_close = False
    with pytest.raises(t.ProviderError):
        t._receive(response, 16, method=method)


@pytest.mark.parametrize("method,status", [("GET", 200), ("PROPFIND", 207), ("REPORT", 207), ("PUT", 412)])
def test_other_responses_still_need_explicit_framing(peer, method, status):
    response = peer[-1]
    del response.headers["Content-Length"]
    response.status = status
    response.will_close = True
    with pytest.raises(t.ProviderError):
        t.Transport(INPUT, Mock()).request(method, "/cal/e.ics")


@pytest.mark.parametrize("status", [301, 302, 307, 308])
def test_only_initial_well_known_propfind_returns_redirect_hint(peer, status):
    *_, conn, response = peer
    response.status = status
    response.headers["Location"] = "/cal/"
    client = t.Transport(INPUT, Mock())
    path = "/.well-known/caldav"
    assert client.request("PROPFIND", path, discovery=True) == (status, response.headers, b"")
    conn.request.assert_called_once()
    response.read.assert_not_called()
    for method, url, discovery in [
        ("PROPFIND", path, False), ("PROPFIND", "/cal/", True), ("PUT", path, True), ("GET", path, True),
    ]:
        with pytest.raises(t.ProviderError):
            client.request(method, url, discovery=discovery)


@pytest.mark.parametrize("chunked", [False, True])
def test_calendar_get_bound(peer, chunked):
    response = peer[-1]
    response.headers["Content-Type"] = "text/calendar"
    if chunked:
        del response.headers["Content-Length"]
        response.headers["Transfer-Encoding"] = "chunked"
    else:
        response.headers.replace_header("Content-Length", str(t.ICS_LIMIT))
    response.read.return_value = b"x" * t.ICS_LIMIT
    assert len(t._receive(response, t.ICS_LIMIT, method="GET")[2]) == t.ICS_LIMIT
    response.read.reset_mock()
    if not chunked:
        response.headers.replace_header("Content-Length", str(t.ICS_LIMIT + 1))
    response.read.return_value += b"x"
    with pytest.raises(t.EventTooLarge, match="uncertain"):
        t._receive(response, t.ICS_LIMIT, method="GET")
    assert response.read.call_count == int(chunked)
    response.status = 404
    with pytest.raises(t.ReadLimit) as caught:
        t._receive(response, t.ICS_LIMIT, method="GET")
    assert not isinstance(caught.value, t.EventTooLarge)


@pytest.mark.parametrize("method", ["PROPFIND", "GET", "PUT", "DELETE"])
@pytest.mark.parametrize("path", [
    "/cal/%C3%A9%20%21%24%26%27%28%29%2A%2B%2C%3A%3D%40.ics",
    "/cal/M%c3%bcll.ics", "/cal/%7bguid%7d.ics", "/cal/%5b%c3%A9%5d.ics",
    "/cal/check%2bone.ics", "/cal/%40%2a%2B%2c%3a%3d.ics",
])
def test_selected_member_wire_path(peer, method, path):
    client = t.Transport(INPUT, Mock())
    with pytest.raises(t.ProviderError):
        client.request(method, path)
    client.collection = INPUT["endpoint"]
    client.request(method, client.origin + path)
    conn = peer[4]
    assert conn.request.call_count == 1
    assert conn.request.call_args.args == (method, path)


@pytest.mark.parametrize("value", [
    "/else/a%40b", "/cal/sub/a%40b", "/cal/%40/a", "/cal/a%40b/", "/cal/%2b/a",
    "/cal/%2e", "/cal/%7e", "/cal/%c0%ae", "/cal/%ff", "/cal/%7bparent%7d/file.ics",
    "/cal/%2b%2f", "/cal/%3a%5c", "/cal/%2c%25", "/cal/%3d%3b", "/cal/%40%61", "/cal/%40%2E",
    "/cal/%40%2F", "/cal/%40%5C", "/cal/%40%25", "/cal/%2540", "/cal/%40%3B",
    "/cal/%40%3F", "/cal/%40%23", "/cal/%40%00", "/cal/%40%7F", "/cal/%40%FF",
    "/cal/%40%a", "/cal/%40?x", "/cal/%40#x", "/cal/%40;param", "/cal/%40\\folder",
    "/cal/%40" + "x" * 4089, "https://other.example.org/cal/%40",
    "https://dav.example.org:8443/cal/%40", "https://user@dav.example.org/cal/%40",
])
def test_bad_selected_member_never_dials(peer, value):
    client = t.Transport(INPUT, Mock())
    client.collection = INPUT["endpoint"]
    with pytest.raises(t.ProviderError, match="uncertain"):
        client.request("PUT", value)
    peer[0].assert_not_called()
