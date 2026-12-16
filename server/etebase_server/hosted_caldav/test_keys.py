import base64
import json
from concurrent.futures import ThreadPoolExecutor
from io import StringIO
from threading import Event
from uuid import UUID, uuid4

import pytest
from django.core.management import call_command
from django.core.management.base import CommandError
from django.db import OperationalError, connections, transaction
from django.utils import timezone

from etebase_server.django.token_auth.models import AuthToken
from etebase_server.myauth.models import get_typed_user_model

from .keys import KeyUnavailable, load_keyring, read_keyring, seal, unseal
from .management.commands import hosted_caldav_rotate
from .models import Discovery, Operation, Resource, Source

User = get_typed_user_model()
PAYLOAD = {"endpoint": "https://provider.invalid", "password": "synthetic-password", "name": "Büro"}


@pytest.fixture
def key_file(tmp_path, settings):
    path = tmp_path / "keyring"
    call_command("hosted_caldav_keygen", str(path))
    settings.ETEBASE_HOSTED_CALDAV_KEYRING = str(path)
    settings.ETEBASE_HOSTED_CALDAV_DEPLOYMENT = "synthetic"
    return path


def test_keygen_stages_before_switching_writer(key_file, tmp_path, capsys):
    assert key_file.stat().st_mode & 0o777 == 0o600
    initial = load_keyring()
    assert initial.active == 1
    assert len(initial.keys[1]) == 32
    with pytest.raises(CommandError):
        call_command("hosted_caldav_keygen", str(key_file))
    assert load_keyring() == initial
    staged = tmp_path / "staged"
    call_command("hosted_caldav_keygen", str(staged), extend=str(key_file))
    ring = read_keyring(staged)
    assert ring.active == 1
    assert ring.keys[1] == initial.keys[1] != ring.keys[2]
    with pytest.raises(CommandError):
        call_command("hosted_caldav_keygen", str(tmp_path / "unknown"), extend=str(staged), activate=3)
    assert capsys.readouterr().out == ""


@pytest.mark.parametrize("value", [
    "{}", '{"active":true,"keys":{}}', '{"active":1,"keys":{"1":"short"}}',
    '{"active":1,"active":1,"keys":{"1":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="}}',
    '{"active":2,"keys":{"1":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="}}',
])
def test_bad_files_fail_closed_without_echoing_input(key_file, value):
    key_file.write_text(value)
    with pytest.raises(KeyUnavailable) as error:
        load_keyring()
    assert value not in str(error.value)


def test_missing_or_public_keyring_and_missing_deployment(key_file, settings):
    settings.ETEBASE_HOSTED_CALDAV_DEPLOYMENT = ""
    with pytest.raises(KeyUnavailable):
        load_keyring()
    settings.ETEBASE_HOSTED_CALDAV_DEPLOYMENT = "synthetic"
    key_file.chmod(0o644)
    with pytest.raises(KeyUnavailable):
        load_keyring()
    key_file.unlink()
    with pytest.raises(KeyUnavailable):
        load_keyring()


def test_identity_and_ciphertext_are_authenticated(key_file, settings):
    source = Source(owner_id=1, request_id=uuid4())
    row = Resource(source=source)
    seal(row, PAYLOAD)
    assert b"synthetic-password" not in row.ciphertext
    nonce = row.nonce
    seal(row, PAYLOAD)
    assert len(row.nonce) == 24 and row.nonce != nonce
    assert unseal(row) == PAYLOAD
    for attribute, tampered in [
        ("pk", uuid4()), ("version", uuid4()), ("nonce", b"x" * 24),
        ("key_version", 77), ("ciphertext", row.ciphertext[:-1]),
        ("source", Source(owner_id=1)), ("source", Source(pk=source.pk, owner_id=2)),
    ]:
        original = getattr(row, attribute)
        setattr(row, attribute, tampered)
        with pytest.raises(KeyUnavailable):
            unseal(row)
        setattr(row, attribute, original)
    other = Operation(
        pk=row.pk, source=source, op_id=row.version,
        ciphertext=row.ciphertext, nonce=row.nonce, key_version=row.key_version,
    )
    with pytest.raises(KeyUnavailable):
        unseal(other)
    settings.ETEBASE_HOSTED_CALDAV_DEPLOYMENT = "second"
    with pytest.raises(KeyUnavailable):
        unseal(row)


def test_discovery_cannot_be_moved_to_another_session(key_file):
    discovery = Discovery(owner_id=1, token_id=42)
    seal(discovery, PAYLOAD)
    discovery.token_id = 43
    with pytest.raises(KeyUnavailable):
        unseal(discovery)


@pytest.mark.django_db
def test_rotation_resumes_after_bad_row_without_plaintext_or_rewriting_completed_batches(key_file, tmp_path, settings):
    owner = User.objects.create_user(username="synthetic", password=None)
    token = AuthToken.objects.create(user=owner)
    source = Source(owner=owner, request_id=uuid4(), selection_digest="a" * 64)
    seal(source, PAYLOAD)
    source.save()
    rows = [
        Discovery(owner=owner, token=token, expires_at=timezone.now()),
        Resource(pk=UUID(int=1), source=source),
        Resource(pk=UUID(int=2), source=source),
        Operation(source=source, op_id=uuid4(), epoch=1),
    ]
    for row in rows:
        seal(row, PAYLOAD)
        row.save()
    staged, switched = tmp_path / "readers", tmp_path / "writers"
    call_command("hosted_caldav_keygen", str(staged), extend=str(key_file))
    call_command("hosted_caldav_keygen", str(switched), extend=str(staged), activate=2)
    settings.ETEBASE_HOSTED_CALDAV_KEYRING = str(switched)
    ring = load_keyring()
    assert ring.active == 2
    Resource.objects.filter(pk=rows[2].pk).update(ciphertext=b"broken")
    output = StringIO()
    with pytest.raises(CommandError):
        call_command("hosted_caldav_rotate", batch_size=1, stdout=output)
    completed = Resource.objects.get(pk=rows[1].pk)
    assert completed.key_version == 2
    Resource.objects.filter(pk=rows[2].pk).update(ciphertext=rows[2].ciphertext)
    call_command("hosted_caldav_rotate", batch_size=1, stdout=output)
    assert "synthetic-password" not in output.getvalue()
    switched.write_text(json.dumps({"active": 2, "keys": {"2": base64.b64encode(ring.keys[2]).decode()}}))
    for row in [source, *rows]:
        row.refresh_from_db()
        assert row.key_version == 2
        assert unseal(row) == PAYLOAD
    assert rows[1].nonce == completed.nonce


@pytest.mark.postgres_only
@pytest.mark.django_db(transaction=True)
def test_rotation_holds_row_lock_from_read_through_commit(key_file, tmp_path, settings, monkeypatch):
    owner = User.objects.create_user(username="rotation-owner", password=None)
    source = Source(owner=owner, request_id=uuid4(), selection_digest="b" * 64)
    seal(source, PAYLOAD)
    source.save()
    staged, switched = tmp_path / "readers", tmp_path / "writers"
    call_command("hosted_caldav_keygen", str(staged), extend=str(key_file))
    call_command("hosted_caldav_keygen", str(switched), extend=str(staged), activate=2)
    settings.ETEBASE_HOSTED_CALDAV_KEYRING = str(switched)
    read, resume = Event(), Event()

    def hold(row, **kwargs):
        data = unseal(row, **kwargs)
        read.set()
        assert resume.wait(10)
        return data

    def rotate():
        try:
            call_command("hosted_caldav_rotate")
        finally:
            connections["default"].close()

    monkeypatch.setattr(hosted_caldav_rotate, "unseal", hold)
    with ThreadPoolExecutor(max_workers=1) as pool:
        future = pool.submit(rotate)
        try:
            assert read.wait(10)
            with pytest.raises(OperationalError) as error, transaction.atomic():
                Source.objects.select_for_update(nowait=True).get(pk=source.pk)
            assert error.value.__cause__.pgcode == "55P03"
        finally:
            resume.set()
        future.result()
    source.refresh_from_db()
    assert source.key_version == 2 and unseal(source) == PAYLOAD
