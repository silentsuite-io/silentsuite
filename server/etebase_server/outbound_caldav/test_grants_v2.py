"""Owner wire, storage fencing and cross-version admission with synthetic calendars."""

from datetime import timedelta
from uuid import uuid4

import pytest
from django.core.management import call_command
from django.core.management.base import CommandError
from django.db import IntegrityError, connection, transaction
from django.db.migrations.executor import MigrationExecutor
from django.utils import timezone

from etebase_server.django import models as native
from etebase_server.fastapi.test_list_limits import _add_collection, _uid
from etebase_server.hosted_caldav import config as hosted_config, keys
from etebase_server.hosted_caldav.models import Source
from etebase_server.hosted_caldav.test_races import race

from . import config, control, dav_store, dav_v2_store, grants_v2, service, test_dav, test_persistence as legacy
from .models import DavMapping, DavReceipt, Grant, GrantSource, Journal, Reservation
from .test_persistence import BASE, User, admin as admin, owner as owner, sharing as sharing

pytestmark = pytest.mark.django_db(transaction=True)
ROOT = BASE + "/grants-v2"
FEATURES = "?kinds=1&availability=1&grantsV2=1"


@pytest.fixture
def hosted(owner, settings, monkeypatch):
    monkeypatch.setattr(settings, "ETEBASE_OUTBOUND_CALDAV_GRANTS_V2_ENABLED", True, raising=False)
    settings.ETEBASE_HOSTED_CALDAV_DEPLOYMENT = "synthetic"
    monkeypatch.setattr(hosted_config, "enabled", lambda: True)
    monkeypatch.setattr(hosted_config, "entitled", lambda user: user.is_active)
    monkeypatch.setattr(keys, "load_keyring", lambda: keys.Keyring(1, {1: bytes(32)}))
    source = Source(owner=owner[0], request_id=uuid4(), selection_digest="a" * 64, revision=1,
                    state="active", last_success=timezone.now())
    keys.seal(source, {"consent": "write", "candidate": {
        "principal": "https://example.test/user/", "collection": "https://example.test/calendar/",
        "rights": ["read", "create", "update", "delete"],
    }})
    source.save()
    return source


def selection(*sources, destination=None):
    rows = [
        {"origin": "hosted", "uid": str(row.pk), "epoch": row.epoch}
        if isinstance(row, Source) else {"origin": "native", "uid": row.uid, "epoch": None}
        for row in sources
    ]
    return dict(label="Synthetic", zone="UTC", mode="scheduler" if destination is not None else "full",
                accessLevel="read_write", durable=True, sources=rows,
                destination={k: rows[destination][k] for k in ("origin", "uid")} if destination is not None else None)


def create(client, headers, body):
    response = client.post(ROOT, json=body, headers=headers)
    assert response.status_code == 201, response.json()
    issued = response.json()
    assert issued["url"] == legacy.ORIGIN + config.DAV_V2_BASE
    assert issued["grant"]["phase"] == "pending"
    return issued


def approval(grant):
    return {k: grant[k] for k in (
        "generation", "sources", "proposedSources", "mode", "zone", "accessLevel", "destination", "durable"
    )} | {"approved": True}


def activate(client, headers, grant):
    response = client.post(f"{ROOT}/{grant['id']}/activate", headers=headers, json=approval(grant))
    assert response.status_code == 200, response.json()
    assert response.json()["grant"]["active"]
    return Grant.objects.get(pk=grant["id"])


def test_upgrade_preserves_legacy_lease_and_database_defaults(owner):
    user, source, _ = owner
    before = ("outbound_caldav", "0004_agent_pairing")
    until = timezone.now() + timedelta(seconds=60)
    try:
        MigrationExecutor(connection).migrate([before])
        old = MigrationExecutor(connection).loader.project_state([before]).apps.get_model("outbound_caldav", "Grant")
        values = dict(owner_id=user.pk, source_id=source.pk, label="Legacy", zone="UTC", mode="full",
                      salt=bytes(32), verifier=bytes(32), valid_until=until)
        old.objects.create(**values, username=_uid("grant"))
    finally:
        MigrationExecutor(connection).migrate(legacy.LATEST)
    old.objects.create(**values, username=_uid("grant"))
    assert Grant.objects.filter(contract_version=1, valid_until=until, calendar_names=[]).count() == 2
    with pytest.raises(IntegrityError), transaction.atomic():
        Grant.objects.update(contract_version=2, expected_count=1)


@pytest.mark.parametrize("revoke", [False, True])
def test_free_pauses_mixed_shares_and_upgrade_respects_revocation(sharing, owner, hosted, monkeypatch, revoke):
    from etebase_server.fastapi import hosted as plans

    _, source, headers = owner
    body = selection(source, hosted, destination=1)
    issued = create(sharing, headers, body)
    grant_id = issued["grant"]["id"]
    credentials = issued["username"], issued["password"]
    activate(sharing, headers, issued["grant"])
    assert dav_store.authenticate(*credentials, version=2) == grant_id

    monkeypatch.setattr(plans, "plan", lambda pk: "free")
    assert dav_store.authenticate(*credentials, version=2) is None
    listed = sharing.get(ROOT, headers=headers)
    assert [grant["id"] for grant in listed.json()["grants"]] == [grant_id]
    denied = sharing.post(ROOT, headers=headers, json=body)
    assert denied.status_code == 403
    assert denied.json()["code"] == "hosted_limit"
    if revoke:
        assert sharing.delete(f"{ROOT}/{grant_id}", headers=headers).status_code == 204

    monkeypatch.setattr(plans, "plan", lambda pk: "premium")
    remaining = sharing.get(ROOT, headers=headers).json()["grants"]
    assert [grant["id"] for grant in remaining] == ([] if revoke else [grant_id])
    assert dav_store.authenticate(*credentials, version=2) == (None if revoke else grant_id)


@pytest.mark.parametrize("destination", [0, 1])
def test_version_isolation_and_rollback(sharing, owner, hosted, settings, destination):
    _, source, headers = owner
    path = BASE + "/capability"
    for query in ("", "?kinds=1", "?kinds=1&availability=1", "?grantsV2=1"):
        assert "grantsV2" not in sharing.get(path + query, headers=headers).json()
    assert sharing.get(path + FEATURES, headers=headers).json()["grantsV2"]
    issued = create(sharing, headers, selection(source, hosted, destination=destination))
    grant = issued["grant"]
    assert grant["sources"][0]["uid"] == grant["destination"]["uid"]
    credentials = issued["username"], issued["password"]
    assert dav_store.authenticate(*credentials, version=2) is None
    target = ROOT + "/" + grant["id"]
    for change in ({"approved": False}, {"zone": "Europe/Berlin"}, {"sources": grant["sources"][::-1]}):
        assert sharing.post(target + "/activate", headers=headers, json=approval(grant) | change).status_code == 409
    activate(sharing, headers, grant)
    assert dav_store.authenticate(*credentials, version=2) == grant["id"]
    assert dav_store.authenticate(*credentials) is None
    assert dav_store.snapshot(grant["id"]) is None
    v1 = legacy.add_grant(sharing, owner)
    assert dav_store.authenticate(v1["username"], v1["password"], version=2) is None
    old = BASE + "/grants/" + grant["id"]
    for suffix in ("", "?kinds=1", "?kinds=1&availability=1"):
        listed = sharing.get(BASE + "/grants" + suffix, headers=headers).json()["grants"]
        assert [row["id"] for row in listed] == [v1["grant"]["id"]]
        assert sharing.get(old + "/state" + suffix, headers=headers).status_code == 404
        assert sharing.delete(old + suffix, headers=headers).status_code == 404
        for action in ("publish", "busy-add", "unavailable", f"work/{uuid4()}/reject", f"work/{uuid4()}/commit"):
            assert sharing.post(old + "/" + action + suffix, headers=headers, json={}).status_code == 404
    wrong = ROOT + "/" + v1["grant"]["id"]
    assert sharing.delete(wrong, headers=headers).status_code == 404
    assert sharing.get(wrong + "/state", headers=headers).status_code == 404
    assert sharing.get(target + "/state/", headers=headers).status_code == 404
    assert sharing.get(target + "/%73tate", headers=headers).status_code == 404
    settings.ETEBASE_OUTBOUND_CALDAV_GRANTS_V2_ENABLED = False
    flags = sharing.get(path + FEATURES, headers=headers).json()
    assert flags["manageGrantsV2"] and "grantsV2" not in flags
    assert dav_store.authenticate(*credentials, version=2) is None
    assert sharing.get(ROOT, headers=headers).json()["grants"][0]["phase"] == "blocked"
    assert sharing.post(ROOT, headers=headers, json={}).status_code == 404
    assert sharing.delete(target, headers=headers).status_code == 204
    assert Grant.objects.get().contract_version == 1


def test_exact_scope_and_opaque_removal(sharing, owner, hosted):
    user, source, headers = owner
    foreign = _add_collection(User.objects.create_user(username="other", password=None))
    for body in (selection(source, source), selection(source, foreign), selection(source) | {"durable": False},
                 selection(hosted, destination=0) | {"destination": None}):
        assert sharing.post(ROOT, headers=headers, json=body).status_code in (400, 404)
    extra = _add_collection(user)
    grant = activate(sharing, headers, create(sharing, headers, selection(source, hosted, extra))["grant"])
    rows = GrantSource.objects.filter(grant=grant)
    with pytest.raises(IntegrityError), transaction.atomic():
        rows.filter(ordinal=2).update(ordinal=1)
    rows.filter(ordinal=2).update(native_source=foreign)
    with pytest.raises(service.ShareError):
        service.resolve_scope(grant)
    rows.filter(ordinal=2).delete()
    assert sharing.get(ROOT, headers=headers).json()["grants"] == [
        {"id": str(grant.pk), "contractVersion": 2, "phase": "blocked", "pending": 0}
    ]
    assert sharing.delete(f"{ROOT}/{grant.pk}", headers=headers).status_code == 204


@pytest.mark.parametrize("action", ["hosted", "member", "downgrade", "root", "account"])
def test_source_loss_purges_extra_and_anchor(sharing, owner, hosted, action):
    user, source, headers = owner
    for sources in ((source, hosted), (hosted, source)):
        activate(sharing, headers, create(sharing, headers, selection(*sources))["grant"])
    member = native.CollectionMember.objects.get(collection=source, user=user)
    if action == "hosted":
        hosted.delete()
    elif action == "member":
        member.delete()
    elif action == "downgrade":
        member.accessLevel = native.AccessLevels.READ_WRITE
        member.save()
    elif action == "root":
        legacy.native_write(source, source.uid, source.main_item.content.uid, deleted=True)
    else:
        user.delete()
    assert not Grant.objects.exists() and not GrantSource.objects.exists()


@pytest.mark.postgres_only
def test_deactivate_before_hosted_trigger(sharing, owner, hosted):
    user, source, headers = owner
    activate(sharing, headers, create(sharing, headers, selection(hosted, source))["grant"])
    User.objects.filter(pk=user.pk).update(is_active=False)
    assert not Grant.objects.exists() and not Source.objects.exists()


@pytest.mark.parametrize("state", ["paused", "unauthorized"])
def test_reconfirm_requires_same_binding_and_live_epochs(sharing, owner, hosted, state, monkeypatch):
    _, source, headers = owner
    names = ["Synthetic hosted 527", "Synthetic native 644"]
    issued = create(sharing, headers, dict(selection(hosted, source), calendarNames=names))
    assert "calendarNames" not in str(issued) and all(name not in str(issued) for name in names)
    pending = issued["grant"]
    target = f"{ROOT}/{pending['id']}"
    for field in ("sources", "proposedSources"):
        rows = pending[field]
        injected = [dict(rows[0], calendarNames=names), rows[1]]
        body = approval(pending) | {field: injected}
        assert sharing.post(target + "/activate", headers=headers, json=body).status_code == 400
        body = approval(pending) | {field: rows[::-1]}
        assert sharing.post(target + "/activate", headers=headers, json=body).status_code == 409
    body = dict(approval(pending), calendarNames=names)
    assert sharing.post(target + "/activate", headers=headers, json=body).status_code == 400
    grant = activate(sharing, headers, issued["grant"])
    url = f"{ROOT}/{grant.pk}/reconfirm"
    credentials = issued["username"], issued["password"]
    grants_v2.stamp(grant, service.resolve_scope(grant), timezone.now())
    assert service.fresh(grant, grant.published_token, timezone.now())
    assert not service.fresh(grant, grant.published_token, hosted.last_success + timedelta(minutes=10))
    hosted.state, hosted.epoch, hosted.last_success = state, 2, None
    hosted.save()
    assert dav_store.authenticate(*credentials, version=2) is None
    hosted.state, hosted.epoch, hosted.last_success = "active", 3, timezone.now()
    hosted.save()

    def listed():
        return sharing.get(ROOT, headers=headers).json()["grants"][0]

    previous = listed()
    assert previous["phase"] == "reconfirm"
    hosted.epoch += 1
    hosted.save()
    assert sharing.post(url, headers=headers, json=approval(previous)).status_code == 409
    current = listed()
    assert all(name not in str(current) for name in names)
    assert sharing.post(url, headers=headers, json=dict(approval(current), calendarNames=names)).status_code == 400
    confirmed = sharing.post(url, headers=headers, json=approval(current)).json()["grant"]
    assert confirmed["phase"] == "stale"
    assert dav_store.authenticate(*credentials, version=2) == str(grant.pk)
    identity = grants_v2.unseal(grant.grantsource_set.get(ordinal=0))
    assert set(identity) == {"principal", "collection"}
    publication = legacy.guard(confirmed) | {"projection": {"full": []}}
    published = sharing.post(target + "/publish", headers=headers, json=publication)
    assert published.status_code == 200
    for result in (confirmed, published.json(), sharing.get(target + "/state", headers=headers).json()):
        assert "calendarNames" not in str(result) and all(name not in str(result) for name in names)
    sharing.app.include_router(test_dav.dav.router)
    monkeypatch.setitem(test_dav.CREDENTIALS, "full", credentials)
    home = f"{config.DAV_V2_BASE}calendars/{grant.pk}/"
    rows = test_dav.rows(test_dav.propfind(sharing, home, "<d:displayname/>", depth="1", account="full"))
    assert {path: test_dav.property_values(row)[test_dav.D + "displayname"].text for path, row in rows.items()} == {
        home: "SilentSuite CalDAV", home + "events-1/": names[0], home + "events-2/": names[1],
    }
    profile = keys.unseal(hosted)
    profile["candidate"]["principal"] = "https://example.test/other/"
    keys.seal(hosted, profile)
    hosted.epoch += 1
    hosted.save()
    assert listed()["phase"] == "blocked"
    assert dav_store.authenticate(*credentials, version=2) is None


def test_masked_reservations_in_both_directions(sharing, owner, hosted):
    user, source, headers = owner
    now = timezone.now().replace(microsecond=0)
    old = legacy.publish(sharing, legacy.add_scheduler(sharing, owner), headers, busy=[], **legacy.year_window(now))
    grant = activate(sharing, headers, create(sharing, headers, selection(source, hosted, destination=1))["grant"])
    scope = service.resolve_scope(grant)
    first, second = legacy.slot(now, 1), legacy.slot(now, 2)
    assert legacy.book(old, first)["status"] == 201
    assert service.held_bookings(user.pk, scope.keys, now) == [first]
    hold = Reservation.objects.create(owner=user, grant=grant, scope=list(scope.keys), start=second[0],
                                      end=second[1], provider_id=uuid4(), uncertain=True)
    assert legacy.served(old["id"]) == [legacy.as_wire(first), legacy.as_wire(second)]
    assert legacy.book(old, second, uid="different")["status"] == 409
    assert not service.held_bookings(user.pk, [_add_collection(user).uid], now)
    url = f"{ROOT}/{grant.pk}"
    assert sharing.delete(url, headers=headers).status_code == 409
    assert sharing.delete(url + "?discard=1", headers=headers).status_code == 204
    hold.refresh_from_db()
    assert hold.grant_id is None and hold.provider_id is None and hold.uncertain
    assert second in service.held_bookings(user.pk, [source.uid], now)


def test_other_admins_v2_share_affects_only_the_calendar_it_changes(sharing, owner, admin, hosted):
    user, source, headers = owner
    now = timezone.now().replace(microsecond=0)
    old = legacy.publish(sharing, legacy.add_scheduler(sharing, owner), headers, busy=[], **legacy.year_window(now))
    private = _add_collection(admin[0])
    booking = activate(sharing, admin[2], create(sharing, admin[2], selection(private, source, destination=0))["grant"])
    scope = service.resolve_scope(booking)
    span = legacy.slot(now, 1)
    hold = Reservation.objects.create(owner=admin[0], grant=booking, scope=list(scope.keys), start=span[0], end=span[1])
    # A booking in the admin's private calendar neither shows nor blocks here.
    assert legacy.served(old["id"]) == []
    control.stale_covering(booking)
    assert dav_store.snapshot(old["id"])["fresh"]
    assert service.held_bookings(admin[0].pk, [source.uid], now) == [span]
    # One that lands in the shared calendar does.
    Reservation.objects.filter(pk=hold.pk).update(scope=[["native", source.uid]])
    assert legacy.served(old["id"]) == [legacy.as_wire(span)]

    Reservation.objects.all().delete()

    full = activate(sharing, admin[2], create(sharing, admin[2], selection(private, source))["grant"])
    scope = service.resolve_scope(full)
    grants_v2.stamp(full, scope, now)
    names = {key[1]: dav_v2_store.collection_name("events", i, 2) for i, key in enumerate(scope.keys)}

    def write(calendar, name):
        body = legacy.ics(*(value.strftime(legacy.DATE) for value in span), uid=name)
        result = dav_v2_store.stage(str(full.pk), names[calendar.uid], f"{name}.ics", "PUT", name, body, None, "*")
        assert result["status"] == 201

    # A recipient's change in the private calendar, and its confirmation, leave this share alone.
    write(private, "private")
    control.stale_covering(full)
    assert dav_store.snapshot(old["id"])["fresh"]
    Grant.objects.filter(pk=full.pk).update(expected_count=3)  # A scope that no longer resolves.
    assert dav_store.snapshot(old["id"])["fresh"]
    Grant.objects.filter(pk=full.pk).update(expected_count=2)
    # A change in the shared calendar stops it until it is settled.
    write(source, "shared")
    assert not dav_store.snapshot(old["id"])["fresh"]


def test_pending_mapping_survives_token_change_and_blocks_scheduler(sharing, owner, hosted):
    user, source, headers = owner
    now = timezone.now().replace(microsecond=0)
    old = legacy.publish(sharing, legacy.add_scheduler(sharing, owner), headers, busy=[], **legacy.year_window(now))
    grant = activate(sharing, headers, create(sharing, headers, selection(source))["grant"])
    grants_v2.stamp(grant, service.resolve_scope(grant), now)
    mapping = DavMapping(grant=grant, href_digest=service.digest("pending"))
    grants_v2.seal(mapping, {"ics": "synthetic"})
    mapping.save()
    other = DavMapping(grant=grant, href_digest=service.digest("obsolete"))
    grants_v2.seal(other, {"ics": "unrelated"})
    other.save()
    journal = Journal(grant=grant, href_digest=mapping.href_digest, item_digest=service.digest(source.uid, "item"),
                      request_hash=service.digest("proposal"), size=1)
    grants_v2.seal(journal, {"mappingId": str(mapping.pk)})
    journal.save()
    assert service.item_pending(user.pk, source.uid, "item")
    assert service.pending_usage(user.pk) == (1, 1)
    assert not dav_store.snapshot(old["id"])["fresh"]
    url = f"{BASE}/grants/{old['id']}/publish"
    response = sharing.post(url, headers=headers, json=legacy.guard(old) | legacy.year_window(now) | {"busy": []})
    assert response.status_code == 409
    legacy.native_write(source)
    assert not service.fresh(grant, service.grant_tokens(grant)[1], now)
    assert DavMapping.objects.get().pk == mapping.pk
    assert grants_v2.unseal(mapping) == {"ics": "synthetic"}
    mapping.pk = uuid4()
    with pytest.raises(service.ShareError):
        grants_v2.unseal(mapping)


@pytest.mark.postgres_only
def test_stage_race_one_slot_across_versions(sharing, owner, hosted):
    from . import dav_v2_store

    _, source, headers = owner
    now = timezone.now().replace(microsecond=0)
    old = legacy.publish(sharing, legacy.add_scheduler(sharing, owner), headers, busy=[], **legacy.year_window(now))
    grant = activate(sharing, headers, create(sharing, headers, selection(source, destination=0))["grant"])
    grant.coverage_start, grant.coverage_end = now, now + timedelta(days=30)
    grant.save()
    grants_v2.stamp(grant, service.resolve_scope(grant), now)
    span = legacy.slot(now, 3)
    body = legacy.ics(*(value.strftime(legacy.DATE) for value in span), uid="new")
    outcomes = race(lambda: legacy.book(old, span), lambda: dav_v2_store.stage(
        str(grant.pk), "bookings", "new.ics", "PUT", "new", body, None, "*"
    ))
    assert sorted(result["status"] for result in outcomes) == [201, 409]


def test_rotation_keeps_mixed_share_and_pending_records_readable(sharing, owner, hosted, monkeypatch):
    from etebase_server.hosted_caldav.management.commands import hosted_caldav_rotate

    _, native_source, headers = owner
    grant = activate(sharing, headers, create(sharing, headers, selection(native_source, hosted))["grant"])
    binding = GrantSource.objects.get(grant=grant, hosted_source=hosted)
    stored = grants_v2.unseal(binding)
    rows = [
        DavMapping(grant=grant, href_digest="a" * 64),
        DavReceipt(grant=grant, request_hash="b" * 64),
        Journal(grant=grant, href_digest="c" * 64, item_digest="d" * 64, request_hash="e" * 64, size=1),
    ]
    for row in rows:
        grants_v2.seal(row, {"test": str(row.pk)})
        row.save()
    current = keys.Keyring(2, {1: bytes(32), 2: b"x" * 32})
    monkeypatch.setattr(hosted_caldav_rotate, "load_keyring", lambda: current)
    monkeypatch.setattr(keys, "load_keyring", lambda: current)
    Journal.objects.filter(pk=rows[-1].pk).update(ciphertext=b"broken")
    with pytest.raises(CommandError):
        call_command("hosted_caldav_rotate", batch_size=1)
    Journal.objects.filter(pk=rows[-1].pk).update(ciphertext=rows[-1].ciphertext)
    call_command("hosted_caldav_rotate", batch_size=1)
    current = keys.Keyring(2, {2: current.keys[2]})
    binding.refresh_from_db()
    assert grants_v2.unseal(binding) == stored
    assert GrantSource.objects.get(grant=grant, native_source=native_source).key_version is None
    for row in rows:
        row.refresh_from_db()
        assert row.key_version == 2 and grants_v2.unseal(row) == {"test": str(row.pk)}


def test_calendar_names_never_extend_v2_scope(sharing, owner, hosted):
    _, source, headers = owner
    full = selection(source, hosted)
    for names in (None, ["Wrong count"], [None, None], ["Synthetic", "Invalid\n"]):
        assert sharing.post(ROOT, headers=headers, json=dict(full, calendarNames=names)).status_code == 400
    for body in (selection(source, hosted, destination=1), dict(full, mode="scheduler", accessLevel="read_only")):
        for names in (None, ["Synthetic", None]):
            assert sharing.post(ROOT, headers=headers, json=dict(body, calendarNames=names)).status_code == 400
    issued = create(sharing, headers, full)
    grant = activate(sharing, headers, issued["grant"])
    assert grant.calendar_names == []


@pytest.mark.parametrize("_backend", ["sqlite", pytest.param("postgresql", marks=pytest.mark.postgres_only)])
def test_calendar_color_upgrade_and_rollback_preserve_contract(owner, _backend):
    user, source, _ = owner
    before = ("outbound_caldav", "0006_calendar_names")
    values = dict(owner_id=user.pk, source_id=source.pk, label="Legacy", zone="UTC", mode="full",
                  salt=bytes(32), verifier=bytes(32), calendar_names=["Original"])
    try:
        existing = Grant.objects.create(**values, username=_uid("grant"), calendar_colors=["#123456"])
        MigrationExecutor(connection).migrate([before])
        old = MigrationExecutor(connection).loader.project_state([before]).apps.get_model("outbound_caldav", "Grant")
        assert old.objects.get(pk=existing.pk).calendar_names == ["Original"]
        with pytest.raises(IntegrityError, match="immutable contract"), transaction.atomic():
            old.objects.update(contract_version=2, expected_count=1)
    finally:
        MigrationExecutor(connection).migrate(legacy.LATEST)
    # An older application can still create grants after the schema upgrade.
    old.objects.create(**values, username=_uid("grant"))
    assert Grant.objects.filter(calendar_names=["Original"], calendar_colors=[]).count() == 2
    with pytest.raises(IntegrityError, match="immutable contract"), transaction.atomic():
        Grant.objects.update(contract_version=2, expected_count=1)


@pytest.mark.parametrize("_backend", ["sqlite", pytest.param("postgresql", marks=pytest.mark.postgres_only)])
def test_v2_calendar_colors_only_on_native_slots(sharing, owner, hosted, monkeypatch, _backend):
    _, source, headers = owner
    full = selection(hosted, source)
    colors = [None, "#1234AB"]
    for body in (
        dict(selection(hosted), calendarColors=[None]),
        dict(full, calendarColors=colors[::-1]),
        dict(full, calendarColors=[None]),
        dict(selection(hosted, source, destination=0), calendarColors=colors),
        dict(full, mode="scheduler", accessLevel="read_only", calendarColors=colors),
    ):
        assert sharing.post(ROOT, headers=headers, json=body).status_code == 400
    issued = create(sharing, headers, dict(full, calendarColors=colors))
    assert "calendarColors" not in str(issued) and "#1234AB" not in str(issued)
    grant = activate(sharing, headers, issued["grant"])
    assert grant.calendar_colors == colors
    target = f"{ROOT}/{grant.pk}"

    def current():
        return sharing.get(target + "/state", headers=headers).json()["grant"]

    def publish(payload, status):
        response = sharing.post(target + "/publish", headers=headers, json=payload)
        assert response.status_code == status, response.text
        assert "calendarColors" not in response.text and "#1234AB" not in response.text

    data = dict(legacy.guard(current()), projection={"full": []})
    publish(dict(data, calendarColors=colors[::-1]), 400)
    publish(dict(data, projection=dict(full=[], calendarColors=colors)), 400)
    publish(data, 200)
    sharing.app.include_router(test_dav.dav.router)
    monkeypatch.setitem(test_dav.CREDENTIALS, "full", (issued["username"], issued["password"]))
    home = f"{config.DAV_V2_BASE}calendars/{grant.pk}/"
    assert legacy.dav_colors(sharing, home) == {home + "events-2/": "#1234ABFF"}

    update = dict(legacy.guard(current()), projection={"full": []}, calendarColors=[None, "#6789AB"])
    legacy.native_write(source, source.uid, source.main_item.etag)
    publish(update, 409)
    grant.refresh_from_db()
    assert grant.calendar_colors == colors
    publish(update | legacy.guard(current()), 200)
    assert legacy.dav_colors(sharing, home) == {home + "events-2/": "#6789ABFF"}

    hosted.epoch += 1
    hosted.save()
    confirmed = sharing.post(target + "/reconfirm", headers=headers, json=approval(current()))
    assert confirmed.status_code == 200
    grant.refresh_from_db()
    assert grant.calendar_colors == []
    publish(update | legacy.guard(current()), 400)
