"""Owner ASGI routes and the browser boundary with a synthetic provider profile."""
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from etebase_server.fastapi.main import create_application

from . import config, control
from .models import Discovery, Job, RequestBudget
from .test_control import LOGIN, active, setup_owner

pytestmark = pytest.mark.django_db(transaction=True)
BASE = "/api/v1/hosted-caldav"
API = "https://calendar.test"
WEB = "https://app.calendar.test"


@pytest.fixture
def client(settings, monkeypatch, tmp_path):
    settings.STATIC_ROOT = str(tmp_path)
    settings.ALLOWED_HOSTS = ["calendar.test"]
    settings.ETEBASE_HOSTED_CALDAV_SAFE_INGRESS = True
    settings.ETEBASE_HOSTED_CALDAV_ORIGIN = API
    settings.ETEBASE_HOSTED_CALDAV_WEB_ORIGIN = WEB
    monkeypatch.setenv("CORS_ALLOWED_ORIGINS", WEB + ",https://other.example")
    owner, token = setup_owner(settings, monkeypatch)
    connection = TestClient(create_application(), base_url=API, headers={
        "Origin": WEB, "Authorization": "Token " + token.key,
    }, follow_redirects=False)
    connection.owner_auth = (owner, token)
    return connection


def test_discovery_owner_boundary(client, settings, monkeypatch):
    endpoint = BASE + "/discover"
    for headers in [
        {"Origin": "https://other.example"}, {"Origin": "null"}, {"Host": "other.example"},
        {"Cookie": "session=invalid"}, {"Authorization": "Refresh " + "x" * 40},
    ]:
        response = client.post(endpoint, json=LOGIN, headers=headers)
        assert response.status_code in (401, 403, 404)
        assert response.headers["cache-control"] == "no-store"
        assert response.headers["vary"] == "*"
        assert LOGIN["appPassword"] not in response.text
    assert client.options(endpoint, headers={
        "Origin": "https://other.example", "Access-Control-Request-Method": "POST",
    }).status_code == 404
    assert client.options(endpoint, headers={"Access-Control-Request-Method": "POST"}).status_code == 200
    assert client.post(endpoint + "?code=invalid", json=LOGIN).status_code == 404
    assert client.post(endpoint, content=b'{"a":1,"a":2}', headers={"Content-Type": "application/json"}).status_code == 400
    assert client.post(endpoint, json={"data": "x" * 16384}).status_code == 413
    assert not Discovery.objects.exists()
    response = client.post(endpoint, json=LOGIN)
    assert response.status_code == 202
    assert response.headers["access-control-allow-origin"] == WEB
    assert response.headers["vary"] == "*"
    assert list(response.json()) == ["discoveryId"]
    assert Job.objects.get().discovery_id == Discovery.objects.get().pk
    assert client.post(BASE + "/discovery", json=response.json()).json()["state"] == "pending"
    monkeypatch.setattr(config, "enabled", lambda: False)
    assert client.post(endpoint, json=LOGIN).status_code == 503
    assert client.post(BASE + "/sources", json={}).json() == {"enabled": False, "sources": []}
    assert client.post(f"{BASE}/sources/{uuid4()}/disconnect", json={"epoch": 1}).status_code == 404
    settings.ETEBASE_HOSTED_CALDAV_ORIGIN = ""
    assert client.post(BASE + "/sources", json={}).status_code == 404


def test_native_session_cannot_submit_credentials(client):
    del client.headers["origin"]
    assert client.post(BASE + "/sources", json={}).status_code == 404
    client.headers["X-SilentSuite-Native"] = "1"
    assert client.post(BASE + "/sources", json={}).status_code == 200
    assert client.post(BASE + "/discover", json=LOGIN).status_code == 404


def test_discovery_budget_survives_consumption(client):
    for _ in range(5):
        assert client.post(BASE + "/discover", json=LOGIN).status_code == 202
        Discovery.objects.all().delete()
    response = client.post(BASE + "/discover", json=LOGIN)
    assert response.status_code == 429
    assert 3500 < int(response.headers["retry-after"]) <= 3600
    assert response.json()["retryAfter"] == int(response.headers["retry-after"])
    assert len(RequestBudget.objects.get().discoveries) == 5


def test_unexpected_error_does_not_expose_profile(client, monkeypatch):
    def fail(*args):
        raise RuntimeError(LOGIN["appPassword"])

    monkeypatch.setattr(control, "dispatch", fail)
    response = client.post(BASE + "/discover", json=LOGIN)
    assert response.status_code == 503
    assert LOGIN["appPassword"] not in response.text
    assert response.headers["cache-control"] == "no-store"


def test_source_routes_and_disabled_purge(client, monkeypatch):
    source = active(client.owner_auth)
    path = f"{BASE}/sources/{source.pk}"
    page = client.post(path + "/changes", json={"epoch": 1, "sinceRevision": 0})
    assert page.status_code == 200
    monkeypatch.setattr(config, "enabled", lambda: False)
    response = client.post(path + "/disconnect", json={"epoch": 1})
    assert response.json()["state"] == "disconnected"
    assert not type(source).objects.filter(pk=source.pk).exists()


def test_bad_address_only_counts_towards_api_budget(client):
    for address in ("http://example.org/", "https://127.0.0.1/", "https://example.org/a/../"):
        assert client.post(BASE + "/discover", json=dict(LOGIN, endpoint=address)).status_code == 400
    budget = RequestBudget.objects.get()
    assert len(budget.requests) == 3 and budget.discoveries == []
    assert client.post(BASE + "/discover", json=LOGIN).status_code == 202
    assert len(RequestBudget.objects.get().discoveries) == 1
