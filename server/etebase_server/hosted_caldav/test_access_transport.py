import json
import subprocess
from unittest.mock import Mock

import pytest

from . import access_transport as transport


@pytest.fixture
def token(tmp_path):
    path = tmp_path / "key"
    path.write_bytes(b"a" * 64 + b"\n")
    path.chmod(0o600)
    return path


@pytest.fixture
def service(monkeypatch):
    client = Mock()
    monkeypatch.setenv("HTTPS_PROXY", "https://proxy.invalid")
    monkeypatch.setattr(transport.http.client, "HTTPSConnection", client)
    response = client.return_value.getresponse.return_value
    response.status = 200
    response.read.return_value = b'{"allowed":true}'
    return client


def test_private_origin_and_exact_request(token, service):
    assert transport._lookup("access.invalid", token, 42) is True
    assert service.call_args.args == ("access.invalid",)
    assert service.call_args.kwargs["context"].check_hostname
    client = service.return_value
    client.request.assert_called_once_with(
        "POST", "/internal/calendar-access", '{"principal": "42"}',
        {"Content-Type": "application/json", "Authorization": "Bearer " + "a" * 64},
    )
    client.getresponse.return_value.read.assert_called_once_with(1025)
    client.close.assert_called_once()


@pytest.mark.parametrize("status,body,result", [
    (200, b'{"allowed":false}', False),
    (200, b'{"allowed":1}', None),
    (200, b'{"allowed":false,"allowed":true}', None),
    (200, b'{"allowed":true,"other":0}', None),
    (200, b'{"allowed":true}' + b' ' * 1024, None),
    (302, b'{"allowed":true}', None),
    (503, b'{"allowed":false}', None),
])
def test_response(token, service, status, body, result):
    response = service.return_value.getresponse.return_value
    response.status, response.read.return_value = status, body
    assert transport._lookup("access.invalid", token, 42) is result


def test_bad_token(token, service):
    token.chmod(0o644)
    assert transport._lookup("access.invalid", token, 42) is None
    token.chmod(0o600)
    token.write_bytes(b"A" * 64)
    assert transport._lookup("access.invalid", token, 42) is None
    service.assert_not_called()


def test_bounded_process(monkeypatch, settings, token):
    run = Mock()
    monkeypatch.setattr(transport.subprocess, "run", run)
    settings.ETEBASE_HOSTED_CALDAV_ACCESS_TOKEN_FILE = ""
    settings.ETEBASE_HOSTED_CALDAV_ACCESS_ORIGIN = "https://access.invalid"
    assert transport.verify(42) is None
    settings.ETEBASE_HOSTED_CALDAV_ACCESS_TOKEN_FILE = str(token)
    for origin in ("", "http://access.invalid", "https://access.invalid:8080", "https://access.invalid/path"):
        settings.ETEBASE_HOSTED_CALDAV_ACCESS_ORIGIN = origin
        assert transport.verify(42) is None
    run.assert_not_called()
    settings.ETEBASE_HOSTED_CALDAV_ACCESS_ORIGIN = "https://access.invalid"
    run.return_value.stdout = b"1"
    assert transport.verify(42) is True
    assert json.loads(run.call_args.kwargs["input"]) == ["access.invalid", str(token), 42]
    assert run.call_args.kwargs["env"] == {} and run.call_args.kwargs["timeout"] == 4
    run.side_effect = subprocess.TimeoutExpired("lookup", 4)
    assert transport.verify(42) is None
