"""Real Msgpack ceremonies using test authenticators and the production verifier."""

import hashlib
import json
import secrets
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from threading import Barrier

import cbor2
import pytest
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec, ed25519
from django.core.management import call_command
from django.db import connection, transaction
from django.db.migrations.executor import MigrationExecutor
from django.utils import timezone
from fastapi.testclient import TestClient

from etebase_server import mfa
from etebase_server.django.models import (
    MfaPendingLogin,
    MfaRateLimitEvent,
    MfaRecoveryCode,
    MfaSecurityKey,
    MfaState,
    sha256_hex,
)
from etebase_server.django.token_auth.models import AuthToken
from etebase_server.fastapi.conftest import (
    AUTH_PREFIX,
    build_signed_response,
    decode_response,
    login_challenge,
    msgpack_post,
)
from etebase_server.fastapi.test_login_email_change import accept, commit, make_app_client, post_request
from etebase_server.fastapi.test_mfa_flow import (
    MFA_KEY,
    _auth,
    _current_code,
    _enable_mfa,
    _start_login,
    _verify,
    _wrong_code,
)
from etebase_server.fastapi.utils import b64encode, msgpack_encode

RP = "app.silentsuite.io"
ORIGIN = "https://" + RP
PREFIX = AUTH_PREFIX + "/mfa/webauthn/"
VERIFY = AUTH_PREFIX + "/mfa/verify/"
REGISTER = "mfaWebauthnRegister"
REMOVE = "mfaWebauthnRemove"
pytestmark = pytest.mark.django_db(transaction=True)


class Device:
    def __init__(self, ed=False):
        self.id = secrets.token_bytes(32)
        self.ed = ed
        if ed:
            self.private = ed25519.Ed25519PrivateKey.generate()
            self.cose = {1: 1, 3: -8, -1: 6, -2: self.private.public_key().public_bytes_raw()}
        else:
            self.private = ec.generate_private_key(ec.SECP256R1())
            point = self.private.public_key().public_numbers()
            self.cose = {1: 2, 3: -7, -1: 1, -2: point.x.to_bytes(32, "big"), -3: point.y.to_bytes(32, "big")}

    def respond(self, options, *, count=0, flags=1, context=None, rp=None, handle=None):
        create = "user" in options
        host = options["rp"]["id"] if create else options["rpId"]
        data = {
            "origin": "https://" + host,
            "challenge": options["challenge"],
            "type": "webauthn.create" if create else "webauthn.get",
            **(context or {}),
        }
        client = json.dumps(data).encode()
        auth = hashlib.sha256((rp or host).encode()).digest() + bytes([flags]) + count.to_bytes(4, "big")
        response = {"clientDataJSON": b64encode(client)}
        if create:
            auth = auth[:32] + bytes([flags | 64]) + auth[33:]
            auth += bytes(16) + len(self.id).to_bytes(2, "big") + self.id + cbor2.dumps(self.cose)
            attestation = cbor2.dumps({"fmt": "none", "attStmt": {}, "authData": auth})
            response.update(attestationObject=b64encode(attestation), transports=["usb", "nfc"])
        else:
            message = auth + hashlib.sha256(client).digest()
            signature = self.private.sign(message) if self.ed else self.private.sign(message, ec.ECDSA(hashes.SHA256()))
            response.update(authenticatorData=b64encode(auth), signature=b64encode(signature), userHandle=handle)
        return {
            "type": "public-key", "id": b64encode(self.id), "rawId": b64encode(self.id),
            "authenticatorAttachment": "cross-platform", "response": response,
        }


class Account:
    def __init__(self, client, user, signing_key):
        self.client = client
        self.user = user
        self.signing_key = signing_key
        self.codes = mfa.generate_recovery_codes()
        self.secret = _enable_mfa(user, recovery_codes=self.codes)
        self.refresh = secrets.token_urlsafe(32)
        self.token = AuthToken.objects.create(user=user, refresh_digest=sha256_hex(self.refresh)).key
        self.headers = {"Origin": ORIGIN, **_auth(self.token)}
        self.device = Device()

    def proof(self, action=REGISTER, host="testserver", **extra):
        response, challenge = login_challenge(self.client, self.user.username)
        assert response.status_code == 200
        return build_signed_response(
            username=self.user.username, challenge_bytes=challenge["challenge"], signing_key=self.signing_key,
            action=action, host=host, extra={"mfaMethod": "recovery", "mfaCode": self.codes.pop(), **extra},
        )

    def post(self, path, body=None, headers=None):
        response = msgpack_post(self.client, PREFIX + path + "/", body or {}, headers=headers or self.headers)
        assert response.headers["cache-control"] == "no-store"
        return response

    def begin(self):
        result = self.post("register/begin", self.proof())
        assert result.status_code == 200
        return decode_response(result)["publicKey"]

    def finish(self, credential, name="  Test key  ", headers=None):
        return self.post("register/finish", {"name": name, "credential": credential}, headers)

    def enroll(self, **kwargs):
        options = self.begin()
        assert self.finish(self.device.respond(options, **kwargs)).status_code == 204
        return options

    def pending(self, refreshable=False):
        response = _start_login(self.client, self.user.username, self.signing_key, refreshable=refreshable)
        assert response.status_code == 401
        body = decode_response(response)
        assert body == {
            "code": "mfa_required", "detail": "A second factor is required to complete sign-in.", "errors": None,
            "methods": ["totp", "recovery"], "mfaToken": body["mfaToken"],
        }
        return body["mfaToken"]

    def options(self, token):
        result = self.post("options", {"mfaToken": token}, {"Origin": ORIGIN})
        assert result.status_code == 200
        return decode_response(result)["publicKey"]

    def verify(self, token, assertion, **extra):
        return msgpack_post(
            self.client, VERIFY, {"mfaToken": token, "method": "webauthn", "assertion": assertion, **extra},
            headers={"Origin": ORIGIN},
        )


@pytest.fixture
def account(settings, auth_client, user_factory, signing_key):
    settings.ETEBASE_WEBAUTHN_ORIGIN = ORIGIN
    settings.ETEBASE_WEBAUTHN_RP_ID = RP
    settings.ETEBASE_MFA_ENCRYPTION_KEY = MFA_KEY
    settings.ETEBASE_MFA_ENROLLMENT_ENABLED = True
    return Account(auth_client, user_factory(username="keys@example.com", email="keys@example.com"), signing_key)


@pytest.mark.parametrize("refreshable", [False, True])
def test_registration_and_login(account, refreshable):
    a = account
    a.device = Device(ed=refreshable)
    earlier = a.pending()
    assert a.options(earlier) is None
    other = AuthToken.objects.create(user=a.user, refresh_digest=sha256_hex("other"))
    creation = a.enroll()
    assert [p["alg"] for p in creation["pubKeyCredParams"]] == [-7, -8]
    assert creation["attestation"] == "none"
    assert creation["authenticatorSelection"]["authenticatorAttachment"] == "cross-platform"
    assert creation["authenticatorSelection"]["residentKey"] == "discouraged"
    assert creation["authenticatorSelection"]["userVerification"] == "discouraged"
    assert a.user.username not in json.dumps(creation)
    assert a.finish(a.device.respond(creation)).status_code == 401
    assert _verify(a.client, earlier, _current_code(a.secret)).status_code == 401
    other.refresh_from_db()
    assert other.refresh_digest == sha256_hex("other")
    assert AuthToken.objects.get(key=a.token).refresh_digest == sha256_hex(a.refresh)
    status = decode_response(a.post("status"))
    key = MfaSecurityKey.objects.get()
    assert status == {"canRegister": True, "keys": [{
        "name": "Test key", "keyId": key.pk, "createdAt": key.created_at.isoformat(), "lastUsedAt": None, "usable": True,
    }]}
    token = a.pending(refreshable)
    options = a.options(token)
    assert a.options(token) == options
    assert options["rpId"] == RP and options["userVerification"] == "discouraged"
    assert options["allowCredentials"][0]["id"] == b64encode(a.device.id)
    assert AuthToken.objects.count() == 2
    assertion = a.device.respond(options, handle=creation["user"]["id"])
    result = a.verify(token, assertion)
    assert result.status_code == 200 and result.headers["cache-control"] == "no-store"
    body = decode_response(result)
    assert ("refreshToken" in body) == refreshable
    assert a.client.get(AUTH_PREFIX + "/whoami/", headers=_auth(body["token"])).status_code == 200
    if refreshable:
        assert a.client.post(AUTH_PREFIX + "/refresh_session/", headers={
            "Authorization": "Refresh " + body["refreshToken"]
        }).status_code == 200
    assert a.verify(token, assertion).status_code == 401
    key.refresh_from_db()
    assert key.last_used_at and key.sign_count == 0
    backup = a.begin()
    assert backup["user"]["id"] == creation["user"]["id"]
    assert backup["excludeCredentials"][0]["id"] == b64encode(a.device.id)
    assert a.finish(a.device.respond(backup)).status_code == 401


@pytest.mark.parametrize("bad", [
    {"flags": 0}, {"flags": 9}, {"flags": 17}, {"flags": 25}, {"rp": "other.example.org"},
    {"context": {"origin": "https://other.example.org"}}, {"context": {"crossOrigin": True}},
    {"context": {"crossOrigin": 0}}, {"context": {"topOrigin": ORIGIN}},
    {"context": {"challenge": b64encode(bytes(32))}}, {"context": {"type": "other"}},
    "platform", "id", "invalid64", "oversize", "duplicate",
])
def test_bad_ceremonies_consume_registration_and_share_login_budget(account, bad, caplog):
    a = account

    def broken(options):
        credential = a.device.respond(options, **bad) if isinstance(bad, dict) else a.device.respond(options)
        if bad == "platform":
            credential["authenticatorAttachment"] = "platform"
        elif bad == "id":
            credential["id"] = b64encode(b"other")
        elif bad == "invalid64":
            credential["response"]["clientDataJSON"] += "="
        elif bad == "oversize":
            credential["rawId"] = credential["id"] = b64encode(bytes(1024))
        elif bad == "duplicate":
            credential["response"]["clientDataJSON"] = b64encode(b'{"origin":"a","origin":"b"}')
        return credential

    creation = a.begin()
    assert a.finish(broken(creation)).status_code == 401
    assert a.finish(a.device.respond(creation)).status_code == 401
    assert not MfaSecurityKey.objects.exists()
    a.enroll()
    token = a.pending()
    result = a.verify(token, broken(a.options(token)))
    assert result.status_code == 401 and result.headers["cache-control"] == "no-store"
    assert token not in result.text + caplog.text
    assert b64encode(a.device.id) not in result.text + caplog.text
    assert MfaPendingLogin.objects.get().attempts == MfaState.objects.get().failed_attempts == 1
    assert MfaRateLimitEvent.objects.filter(scope="mfa_verify", user=a.user).count() == 1
    assert AuthToken.objects.count() == 1
    assert _verify(a.client, token, _current_code(a.secret)).status_code == 200
    assert MfaState.objects.get().failed_attempts == 0


@pytest.mark.parametrize("bad", ["algorithm", "curve", "id", "transport", "cbor", "fmt", "name", "point"])
def test_invalid_registration(account, bad):
    a = account
    options = a.begin()
    if bad == "algorithm":
        a.device.cose[3] = -35
    if bad == "curve":
        a.device.cose[-1] = 2
    if bad == "point":
        a.device.cose[-2] = bytes(32)
    credential = a.device.respond(options)
    response = credential["response"]
    if bad == "id":
        credential["id"] = credential["rawId"] = b64encode(b"other")
    if bad == "transport":
        response["transports"] = ["unknown"]
    if bad == "cbor":
        response["attestationObject"] = b64encode(b"bad")
    if bad == "fmt":
        response["attestationObject"] = b64encode(cbor2.dumps({"fmt": "packed", "attStmt": {}, "authData": b""}))
    assert a.finish(credential, name="x" * 41 if bad == "name" else "my key").status_code == 401
    assert not MfaSecurityKey.objects.exists()


def test_attempts_and_counters(account):
    a = account
    a.enroll(count=7)
    token = a.pending()
    options = a.options(token)
    for count in (0, 6, 7):
        assert a.verify(token, a.device.respond(options, count=count)).status_code == 401
    assert a.verify(token, a.device.respond(options, count=8)).status_code == 200
    assert MfaSecurityKey.objects.get().sign_count == 8
    token = a.pending()
    options = a.options(token)
    assertion = a.device.respond(options, count=9)
    assert a.verify(token, assertion, code=_current_code(a.secret)).status_code == 401
    assert a.verify(token, a.device.respond(options, count=9, handle=b64encode(b"wrong"))).status_code == 401
    assert a.verify(token, Device().respond(options, count=9)).status_code == 401
    assertion["response"]["signature"] = b64encode(bytes(64))
    assert a.verify(token, assertion).status_code == 401
    assert _verify(a.client, token, _wrong_code(a.secret)).status_code == 401
    assert MfaSecurityKey.objects.get().sign_count == 8
    assert MfaPendingLogin.objects.get(attempts=5).consumed_at
    assert MfaState.objects.get().locked_until > timezone.now()
    blocked = a.post("options", {"mfaToken": a.pending()})
    assert blocked.status_code == 429 and int(blocked.headers["retry-after"]) > 0


def test_removal_requires_signed_target_and_revokes_sessions(account, settings, user_factory):
    a = account
    a.enroll()
    key = MfaSecurityKey.objects.get()
    ordinary = AuthToken.objects.create(user=a.user)
    other = AuthToken.objects.create(user=a.user, refresh_digest=sha256_hex("other"))
    foreign = user_factory(username="foreign", email="foreign@example.com")
    _enable_mfa(foreign)
    alien = MfaSecurityKey.objects.create(
        user=foreign, name="other", credential_id=b"foreign", public_key=b"unused", rp_id=RP, sign_count=0,
    )
    pending = a.pending()
    a.begin()
    for proof in (a.proof(REGISTER, keyId=key.pk), a.proof(REMOVE), a.proof(REMOVE, keyId=alien.pk)):
        assert a.post("remove", {**proof, "keyId": key.pk}).status_code in (400, 401)
    proof = a.proof(REMOVE, keyId=key.pk)
    assert a.post("remove", {**proof, "signature": bytes(64)}).status_code == 401
    assert AuthToken.objects.filter(pk__in=[other.pk, ordinary.pk]).count() == 2
    assert MfaSecurityKey.objects.count() == 2
    settings.ETEBASE_MFA_ENROLLMENT_ENABLED = False
    assert a.post("remove", proof).status_code == 204
    assert not MfaSecurityKey.objects.filter(user=a.user).exists()
    assert MfaSecurityKey.objects.get().pk == alien.pk
    caller = AuthToken.objects.get()
    assert caller.key == a.token and caller.refresh_digest is None
    assert not MfaState.objects.get(user=a.user).registration_challenge
    assert a.post("status").status_code == 200
    assert a.post("options", {"mfaToken": pending}).status_code == 401
    assert a.options(a.pending()) is None


def test_configuration_changes_and_fallback(account, settings):
    a = account
    a.enroll()
    options = a.begin()
    settings.ETEBASE_MFA_ENROLLMENT_ENABLED = False
    assert a.finish(Device().respond(options)).status_code == 401
    assert a.post("register/begin", a.proof()).status_code == 403
    assert not decode_response(a.post("status"))["canRegister"]
    token = a.pending()
    assert a.verify(token, a.device.respond(a.options(token))).status_code == 200
    token = a.pending()
    assertion = a.device.respond(a.options(token))
    for origin in (None, "https://preview.example.org", "http://localhost:3000"):
        headers = _auth(a.token)
        if origin:
            headers["Origin"] = origin
        assert a.post("status", headers=headers).status_code == 403
        assert a.post("options", {"mfaToken": token}, headers).status_code == 403
    settings.ETEBASE_WEBAUTHN_ORIGIN = None
    assert a.verify(token, assertion).status_code == 401
    assert a.post("options", {"mfaToken": token}).status_code == 403
    assert _verify(a.client, token, a.codes.pop(), "recovery").status_code == 200
    settings.ETEBASE_WEBAUTHN_ORIGIN = ORIGIN
    settings.ETEBASE_MFA_ENROLLMENT_ENABLED = True
    assert a.finish(Device().respond(options)).status_code == 401
    MfaRecoveryCode.objects.all().delete()
    result = decode_response(_start_login(a.client, a.user.username, a.signing_key))
    assert result["methods"] == ["totp"]
    assert _verify(a.client, result["mfaToken"], _current_code(a.secret)).status_code == 200


def test_session_binding_replacement_expiry_and_cleanup(account):
    a = account
    first = a.begin()
    other = AuthToken.objects.create(user=a.user)
    assert a.finish(a.device.respond(first), headers={**a.headers, **_auth(other.key)}).status_code == 401
    assert MfaState.objects.get().registration_challenge
    a.begin()
    assert a.finish(a.device.respond(first)).status_code == 401
    expired = a.begin()
    MfaState.objects.update(registration_expires_at=timezone.now() - timedelta(seconds=1))
    assert a.finish(a.device.respond(expired)).status_code == 401
    a.enroll()
    a.options(a.pending())
    a.begin()
    MfaState.objects.update(registration_expires_at=timezone.now() - timedelta(seconds=1))
    MfaPendingLogin.objects.update(expires_at=timezone.now() - timedelta(seconds=1))
    call_command("cleanup_mfa")
    assert not MfaState.objects.get().registration_session_hash
    assert not MfaPendingLogin.objects.get().webauthn_challenge
    a.user.delete()
    assert not MfaSecurityKey.objects.exists()


def test_cap_and_old_rp_removal(account, settings):
    a = account
    for _ in range(5):
        a.device = Device()
        a.enroll()
    assert a.post("register/begin", a.proof()).status_code == 403
    settings.ETEBASE_WEBAUTHN_RP_ID = "new.example.org"
    settings.ETEBASE_WEBAUTHN_ORIGIN = a.headers["Origin"] = "https://new.example.org"
    status = decode_response(a.post("status"))
    assert not status["canRegister"] and not any(k["usable"] for k in status["keys"])
    assert decode_response(a.post("options", {"mfaToken": a.pending()}))["publicKey"] is None
    assert a.post("remove", a.proof(REMOVE, keyId=status["keys"][0]["keyId"])).status_code == 204
    assert decode_response(a.post("status"))["canRegister"]


def test_no_totp_rate_limit_and_validation_redaction(account, settings):
    a = account
    MfaState.objects.update(totp_enabled_at=None)
    assert decode_response(a.post("status")) == {"keys": [], "canRegister": False}
    assert a.post("register/begin", a.proof()).status_code == 400
    assert a.post("register/begin", {"response": "secret-value"}).status_code == 422
    response = a.post("options", {"private": "secret-value"})
    assert response.status_code == 422 and b"secret-value" not in response.content
    settings.ETEBASE_MAX_AUTH_REQUEST_BYTES = 128
    assert a.post("register/finish", {"credential": "x" * 129}).status_code == 413
    for _ in range(30):
        assert a.post("options", {"mfaToken": "unknown"}).status_code == 401
    assert a.post("options", {"mfaToken": "unknown"}).status_code == 429


@pytest.mark.parametrize("change", ["mfaDisable", "mfaRegenerate", "changePassword", "changeLoginEmail"])
def test_account_changes_cancel_registration(account, change, settings, tmp_path, monkeypatch):
    a = account
    a.enroll()
    registration = a.begin()
    if change == "changeLoginEmail":
        client = make_app_client(settings, tmp_path, monkeypatch)
        destination = "changed@example.com"
        proof = a.proof(change, newUsername=destination)
        handoff = post_request(client, a.token, msgpack_encode(proof)).json()["handoff"]
        grant = accept(client, handoff, destination, expected_id=a.user.pk).json()["grant"]
        assert commit(client, grant).status_code == 200
    elif change == "changePassword":
        proof = a.proof(change, loginPubkey=bytes(a.signing_key.verify_key), encryptedContent=bytes(64))
        assert msgpack_post(a.client, AUTH_PREFIX + "/change_password/", proof, headers=a.headers).status_code == 204
    else:
        path = AUTH_PREFIX + "/mfa/" + change[3:].lower() + "/"
        assert msgpack_post(a.client, path, a.proof(change), headers=a.headers).status_code in (200, 204)
    state = MfaState.objects.get()
    assert state.registration_challenge is None
    assert a.finish(Device().respond(registration)).status_code in (400, 401)
    assert bool(state.webauthn_handle) == MfaSecurityKey.objects.exists() == (change != "mfaDisable")


@pytest.mark.parametrize(("rp", "api"), [(RP, "sync.example.org"), ("cloud.example.org", "cloud.example.org")])
def test_real_middleware_binds_rp_and_signed_api_host(account, rp, api, settings, tmp_path, monkeypatch):
    a = account
    origin = "https://" + rp
    settings.ETEBASE_WEBAUTHN_ORIGIN = origin
    settings.ETEBASE_WEBAUTHN_RP_ID = rp
    monkeypatch.setenv("CORS_ALLOWED_ORIGINS", origin + ",https://preview.example.org")
    client = make_app_client(settings, tmp_path, monkeypatch)
    settings.ALLOWED_HOSTS.append(api)
    client.headers.update({"Host": api, "Origin": origin})
    a.client = client
    a.headers["Origin"] = origin
    preflight = client.options(PREFIX + "register/begin/", headers={
        "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "authorization,content-type",
    })
    assert preflight.status_code == 200 and preflight.headers["access-control-allow-origin"] == origin
    assert a.post("register/begin", a.proof(host="wrong.example.org")).status_code == 400
    assert a.post("status", headers={**a.headers, "Origin": "https://preview.example.org"}).status_code == 403
    creation = decode_response(a.post("register/begin", a.proof(host=api)))["publicKey"]
    assert creation["rp"]["id"] == rp
    assert a.finish(a.device.respond(creation)).status_code == 204
    login = msgpack_post(client, AUTH_PREFIX + "/login/", a.proof("login", host=api))
    token = decode_response(login)["mfaToken"]
    options = decode_response(a.post("options", {"mfaToken": token}))["publicKey"]
    assert options["rpId"] == rp
    result = msgpack_post(client, VERIFY, {
        "mfaToken": token, "method": "webauthn", "assertion": a.device.respond(options),
    })
    assert result.status_code == 200


def test_port_change_invalidates_ceremonies(account, settings):
    a = account
    a.enroll()
    creation = a.begin()
    token = a.pending()
    options = a.options(token)
    settings.ETEBASE_WEBAUTHN_ORIGIN = a.headers["Origin"] = ORIGIN + ":8443"
    context = {"origin": settings.ETEBASE_WEBAUTHN_ORIGIN}
    assert a.finish(Device().respond(creation, context=context)).status_code == 401
    assert a.post("options", {"mfaToken": token}).status_code == 401
    assertion = a.device.respond(options, context=context)
    body = {"mfaToken": token, "method": "webauthn", "assertion": assertion}
    assert msgpack_post(a.client, VERIFY, body, headers=a.headers).status_code == 401
    assert _verify(a.client, token, _current_code(a.secret)).status_code == 200
    assert decode_response(a.post("status"))["keys"][0]["usable"]


def test_old_writer_cycles_totp(account):
    a = account
    a.enroll()
    creation = a.begin()
    token = a.pending()
    assertion = a.device.respond(a.options(token))
    MfaState.objects.update(totp_enabled_at=None)
    MfaState.objects.update(totp_enabled_at=timezone.now())
    assert a.options(token) is None
    assert a.verify(token, assertion).status_code == 401
    assert a.finish(Device().respond(creation)).status_code == 401
    assert decode_response(a.post("status")) == {"keys": [], "canRegister": True}
    a.enroll()
    assert MfaSecurityKey.objects.count() == 1


def race(account, *requests):
    """Use a separate HTTP client and database connection for each request."""
    barrier = Barrier(len(requests))

    def run(request):
        client = TestClient(account.client.app)
        barrier.wait(30)
        return request(client).status_code

    with ThreadPoolExecutor(max_workers=len(requests)) as pool:
        return list(pool.map(run, requests))


@pytest.mark.postgres_only
@pytest.mark.skipif(connection.vendor != "postgresql", reason="requires PostgreSQL locks and FK actions")
class TestConcurrentKeys:
    @pytest.mark.parametrize("with_code", [False, True])
    def test_only_one_login(self, account, with_code):
        a = account
        a.enroll()
        token = a.pending(refreshable=True)
        assertion = a.device.respond(a.options(token), count=1)
        body = {"mfaToken": token, "method": "webauthn", "assertion": assertion}

        def key(client):
            return msgpack_post(client, VERIFY, body, headers={"Origin": ORIGIN})

        def code(client):
            return _verify(client, token, _current_code(a.secret))

        statuses = race(a, key, code if with_code else key)
        assert sorted(statuses) == [200, 401]
        assert AuthToken.objects.count() == 2
        assert MfaSecurityKey.objects.get().sign_count == int(statuses[0] == 200 or not with_code)

    def test_last_slot(self, account):
        a = account
        for _ in range(4):
            a.device = Device()
            a.enroll()
        creation = a.begin()

        def contender(client):
            return msgpack_post(client, PREFIX + "register/finish/", {
                "name": "last", "credential": Device().respond(creation),
            }, headers=a.headers)

        assert sorted(race(a, contender, contender)) == [204, 401]
        assert MfaSecurityKey.objects.count() == 5

    @pytest.mark.parametrize("change", ["disable", "remove", "password", "logout"])
    def test_change_during_finish_and_login(self, account, change):
        a = account
        a.enroll()
        token = a.pending(refreshable=True)
        assertion = a.device.respond(a.options(token), count=1)
        registration = Device().respond(a.begin())
        path, proof = {
            "remove": ("mfa/webauthn/remove/", a.proof(REMOVE, keyId=MfaSecurityKey.objects.get().pk)),
            "disable": ("mfa/disable/", a.proof("mfaDisable")),
            "password": ("change_password/", a.proof(
                "changePassword", loginPubkey=bytes(a.signing_key.verify_key), encryptedContent=bytes(64)
            )),
            "logout": ("logout/", {}),
        }[change]

        def mutate(client):
            return msgpack_post(client, AUTH_PREFIX + "/" + path, proof, headers=a.headers)

        def finish(client):
            return msgpack_post(client, PREFIX + "register/finish/", {
                "name": "backup", "credential": registration,
            }, headers=a.headers)

        def verify(client):
            return msgpack_post(client, VERIFY, {
                "mfaToken": token, "method": "webauthn", "assertion": assertion,
            }, headers={"Origin": ORIGIN})

        mutation, addition, login = race(a, mutate, finish, verify)
        assert mutation == 204 and addition in (204, 400, 401) and login in (200, 401)
        if change == "logout":
            assert not AuthToken.objects.filter(key=a.token).exists()
            assert a.finish(registration).status_code == 401
        else:
            assert AuthToken.objects.get().key == a.token
            assert not MfaState.objects.get().registration_challenge
        if change == "disable":
            assert not MfaSecurityKey.objects.exists()
        else:
            assert MfaSecurityKey.objects.filter(name="backup").exists() == (addition == 204)

    def test_refresh_racing_removal(self, account):
        a = account
        a.enroll()
        refresh = secrets.token_urlsafe(32)
        AuthToken.objects.create(user=a.user, refresh_digest=sha256_hex(refresh))
        proof = a.proof(REMOVE, keyId=MfaSecurityKey.objects.get().pk)

        def remove(client):
            return msgpack_post(client, PREFIX + "remove/", proof, headers=a.headers)

        def renew(client):
            return client.post(AUTH_PREFIX + "/refresh_session/", headers={"Authorization": "Refresh " + refresh})

        removed, refreshed = race(a, remove, renew)
        assert removed == 204 and refreshed in (200, 401)
        caller = AuthToken.objects.get()
        assert caller.key == a.token and caller.refresh_digest is None

    def test_populated_upgrade_and_old_writer_deletion(self, account, settings):
        a = account
        before = ("django_etebase", "0046_hosted_account")
        executor = MigrationExecutor(connection)
        # Later migrations must neither leak into the old model nor remain pending after this test.
        latest = executor.loader.graph.leaf_nodes()
        targets = [node for node in latest if node[0] != before[0]] + [before]
        old = executor.loader.project_state(targets).apps
        try:
            executor.migrate(targets)
            legacy = old.get_model("django_etebase", "MfaState")
            assert legacy.objects.get(user_id=a.user.pk).totp_enabled_at
        finally:
            MigrationExecutor(connection).migrate(latest)
        assert MfaState.objects.get().webauthn_handle is None
        a.enroll()
        with connection.cursor() as cursor:
            cursor.execute(
                "SELECT confdeltype, condeferrable, condeferred FROM pg_constraint "
                "WHERE conrelid = %s::regclass AND contype = 'f'", [MfaSecurityKey._meta.db_table]
            )
            assert cursor.fetchall() == [("c", True, True)]
        with transaction.atomic():
            old.get_model(settings.AUTH_USER_MODEL).objects.get(pk=a.user.pk).delete()
        assert not MfaSecurityKey.objects.exists()
