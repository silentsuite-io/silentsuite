"""Hosted DAV admission, session transport and recovery after a rejected write."""

from types import SimpleNamespace
from unittest.mock import MagicMock, Mock, call

import pytest

from silentsuite_bridge import birthdays, external_dav, external_host, hosted_plan, outbound_sharing, scheduler_busy
from silentsuite_bridge.external_replica import ReplicaUnavailable
from silentsuite_bridge.local_cache import StorageException, models
from silentsuite_bridge.radicale import etesync_cache, storage
from silentsuite_bridge.radicale.creds import Credentials
from tests.dav_fixtures import SdkItem, dav_world  # noqa: F401
from tests.mock_etebase import RemovedCollection
from tests.test_carddav_remote_delete_convergence import _vcard
from tests.test_collection_sync_isolation import BROKEN, HEALTHY, PermissionDenied, _World
from tests.test_dav_collection_paths import PATCH, PROPS, _calendar, _home_listing, create
from tests.test_macos_dav_discovery import USERNAME
from tests.test_scheduler_busy import TOKEN, stored_session

SERVER = "https://server.silentsuite.io/"
FREE = hosted_plan.Plan("free", frozenset({"personal", "old"}), frozenset({"shared", "extra"}),
                        frozenset({"personal", "shared"}), revision=7)


def test_native_sync_token_and_exact_route(monkeypatch):
    account = SimpleNamespace(save=lambda key: stored_session(SERVER, TOKEN))
    connection = MagicMock()
    monkeypatch.setattr(scheduler_busy.http.client, "HTTPSConnection", lambda *args, **kwargs: connection)
    response = connection.getresponse.return_value.__enter__.return_value
    response.status = 200
    response.read.side_effect = [
        b'{"plan":"free","storagePercent":32}',
        b'{"revision":7,"ownedCollections":["personal","old"],'
        b'"incomingCollections":["shared","extra"],"editableCollections":["personal","shared"]}',
    ]
    assert hosted_plan.read(account, SERVER) == FREE
    headers = {"Authorization": f"Token {TOKEN}", "Accept": "application/json"}
    assert connection.request.call_args_list == [
        call("GET", "/api/v1/hosted-plan/", body=None, headers=headers),
        call("GET", "/api/v1/hosted-plan/selection/", body=None, headers=headers),
    ]
    response.read.side_effect = None
    response.status = 401
    assert hosted_plan.read(account, SERVER).name == "unauthorized"
    response.status = 503
    assert hosted_plan.read(account, SERVER) == hosted_plan.UNKNOWN
    response.status = 404
    assert hosted_plan.read(account, SERVER) == hosted_plan.LEGACY
    response.status = 200
    response.read.return_value = b'{"plan":"premium"}'
    assert hosted_plan.read(account, SERVER).allows_premium
    assert connection.request.call_count == 6


@pytest.mark.parametrize("selection", [
    scheduler_busy._Refused(404), scheduler_busy._Refused(503),
    {"revision": True, "ownedCollections": [], "incomingCollections": [], "editableCollections": []},
    {"revision": 0, "ownedCollections": [], "incomingCollections": [], "editableCollections": ["unknown"]},
])
def test_missing_or_invalid_free_selection_never_grants_legacy_access(monkeypatch, selection):
    account = SimpleNamespace(save=lambda key: stored_session(SERVER, TOKEN))
    monkeypatch.setattr(scheduler_busy, "_request", Mock(side_effect=[{"plan": "free"}, selection]))
    assert hosted_plan.read(account, SERVER) == hosted_plan.UNKNOWN


@pytest.mark.parametrize("status", [204, 409])
@pytest.mark.parametrize("personal", [True, False])
def test_conditional_calendar_choice_refetches_without_retry(monkeypatch, status, personal):
    service = Mock(remote_url=SERVER)
    service.etebase.save.return_value = stored_session(SERVER, TOKEN)
    connection = MagicMock()
    monkeypatch.setattr(scheduler_busy.http.client, "HTTPSConnection", lambda *args, **kwargs: connection)
    response = connection.getresponse.return_value.__enter__.return_value
    response.status = status
    response.read.return_value = b""
    refresh = Mock(return_value=FREE)
    monkeypatch.setattr(hosted_plan, "for_service", refresh)
    calendars = [_entry("generated", birthdays.marker_content("active"))]
    if personal:
        calendars.append(_entry("personal", b""))
    plan = hosted_plan.Plan("free", frozenset(c.uid for c in calendars),
                            editable=frozenset({"generated"}), revision=6)
    assert hosted_plan.reconcile_calendar_slot(service, plan, calendars) == FREE
    expected = (b'{"editableCollection":"personal","revision":6}' if personal
                else b'{"vacateCollection":"generated","revision":6}')
    connection.request.assert_called_once_with(
        "POST", "/api/v1/hosted-plan/", body=expected,
        headers={"Authorization": f"Token {TOKEN}", "Accept": "application/json", "Content-Type": "application/json"},
    )
    refresh.assert_called_once_with(service)


def _entry(uid, content):
    return SimpleNamespace(uid=uid, col_type=birthdays.CALENDAR_TYPE, col=SimpleNamespace(content=content))


def test_ambiguous_or_unreadable_calendars_never_trigger_selection(monkeypatch):
    request = Mock()
    monkeypatch.setattr(scheduler_busy, "_request", request)
    service = Mock()
    service.etebase.save.return_value = stored_session(SERVER, TOKEN)
    for other in (b"", None):
        calendars = [_entry("one", b""), _entry("two", other), _entry("retired", birthdays.marker_content("retired"))]
        plan = hosted_plan.Plan("free", frozenset(c.uid for c in calendars), revision=0)
        assert hosted_plan.reconcile_calendar_slot(service, plan, calendars) == plan
    request.assert_not_called()


def test_self_host_never_opens_session_for_entitlements():
    account = Mock()
    assert hosted_plan.read(account, "https://server.silentsuite.io.example/") == hosted_plan.LEGACY
    account.save.assert_not_called()


def test_stale_selection_and_failed_refresh_hold_the_pending_edit(tmp_path, monkeypatch):
    world = _World(tmp_path)
    world.service.remote_url = SERVER
    world.service.etebase.save.return_value = stored_session(SERVER, TOKEN)
    world.store.load(world.rows[BROKEN].eb_col).content = b""
    world.store.load(world.rows[HEALTHY].eb_col).content = birthdays.marker_content("retired")
    pending = world.pending_edit(BROKEN)
    choices = {"revision": 4, "ownedCollections": [BROKEN, HEALTHY],
               "incomingCollections": [], "editableCollections": []}
    request = Mock(side_effect=[
        {"plan": "free"}, choices, scheduler_busy._Refused(409),
        {"plan": "free"}, scheduler_busy._Refused(503),
    ])
    monkeypatch.setattr(scheduler_busy, "_request", request)
    with pytest.raises(StorageException, match="Hosted selection unavailable"):
        world.service.sync()
    assert [args.args[1] for args in request.call_args_list] == ["GET", "GET", "POST", "GET", "GET"]
    assert request.call_args_list[2].args[3] == {"editableCollection": BROKEN, "revision": 4}
    world.item_mgrs[BROKEN].transaction.assert_not_called()
    kept = models.ItemEntity.get_by_id(pending.id)
    assert kept.dirty and kept.eb_item == pending.eb_item


def _hosted_session():
    credentials = Credentials()
    credentials.set_etebase(USERNAME, "fake-session", SERVER)
    credentials.save()
    return etesync_cache._etesync_cache.fresh_for_user(USERNAME, read_only=False)[0]


@pytest.mark.parametrize("hosted", [True, False])
@pytest.mark.parametrize("method", ["PUT", "DELETE"])
def test_wait_pulls_remote_edit_before_opening_writer_session(dav_world, monkeypatch, hosted, method):
    if hosted:
        _hosted_session()
    collection = dav_world.add_collection("contacts")
    dav_world.add_item(collection)
    etag = dav_world.collection()._get("contact-1.vcf").etag
    incoming = SdkItem("remote-contact-1", {"name": "contact-1", "dav_href": "contact-1.vcf"},
                       _vcard("contact-1", "Remote revision").encode())
    thread = Mock()
    order = []
    original = storage.etesync_for_user

    def open_session(account, **options):
        if options.get("read_only") is False:
            order.append("writer")
        return original(account, **options)

    def wait(timeout):
        dav_world.service()._apply_pulled_item(
            collection, dav_world.remote.store.load(collection.eb_col), dav_world.remote.item_mgr, incoming
        )
        order.append("wait")
        return True

    thread.wait_for_sync.side_effect = wait
    monkeypatch.setattr(storage, "start_sync_thread", lambda _: thread)
    monkeypatch.setattr(storage, "etesync_for_user", open_session)
    body = _vcard("contact-1", "Local revision") if method == "PUT" else b""
    response = dav_world.request(method, f"/{USERNAME}/contacts/contact-1.vcf", body, {"HTTP_IF_MATCH": etag})
    assert response.status == 412
    thread.wait_for_sync.assert_called_once_with(20)
    assert order == ["wait", "writer"]
    assert "Remote revision" in dav_world.collection()._get("contact-1.vcf").serialize()
    assert not models.ItemEntity.select().where(models.ItemEntity.new | models.ItemEntity.dirty).exists()


@pytest.mark.parametrize("offline", [False, True], ids=["timeout", "sync-failed"])
def test_personal_dav_falls_back_to_cache_without_a_plan_request(dav_world, monkeypatch, offline):
    # Upgrade an existing cache without losing the account's sync position.
    models.User.update(stoken="before-upgrade").where(models.User.id == dav_world.user.id).execute()
    dav_world.database.execute_sql('ALTER TABLE "user" DROP COLUMN free_restrictions')
    session = _hosted_session()
    assert session.user.stoken == "before-upgrade"
    assert session.user.free_restrictions is None
    thread = Mock()
    if offline:
        thread.wait_for_sync.side_effect = RuntimeError("offline")
    else:
        thread.wait_for_sync.return_value = False
    monkeypatch.setattr(storage, "start_sync_thread", lambda _: thread)
    lookup = Mock(return_value=hosted_plan.UNKNOWN)
    monkeypatch.setattr(hosted_plan, "for_service", lookup)
    dav_world.add_collection("contacts")
    _calendar(dav_world, "generated", "active")
    base = f"/{USERNAME}/contacts/"
    assert dav_world.request("PROPFIND", base, PROPS).status == 207
    thread.wait_for_sync.assert_not_called()
    assert dav_world.request("PUT", base + "new.vcf", _vcard("new", "New")).status == 201
    thread.wait_for_sync.assert_called_once_with(20)
    assert dav_world.request("GET", base + "new.vcf").status == 200
    assert dav_world.request("PROPPATCH", base, PATCH).status == 207
    assert create(dav_world, "first", "MKCALENDAR").status == 201
    assert f"/{USERNAME}/generated/" in _home_listing(dav_world)
    assert models.ItemEntity.select().where(models.ItemEntity.new | models.ItemEntity.dirty).exists()
    assert thread.wait_for_sync.call_args_list == [call(20)] * 3
    lookup.assert_not_called()


def test_free_dav_enforces_selection_and_preserves_export_and_deletion(dav_world, monkeypatch):
    session = _hosted_session()
    lookup = Mock(side_effect=[FREE, hosted_plan.UNKNOWN])
    monkeypatch.setattr(hosted_plan, "for_service", lookup)
    session.sync()
    with pytest.raises(StorageException, match="Hosted plan unavailable"):
        session.sync()
    # DAV sessions must recover the last confirmed restrictions from the cache.
    dav_world.database.close()
    dav_world.database.connect()
    world = dav_world
    for uid in ("personal", "shared", "extra", "old"):
        world.add_item(world.add_collection(uid))
    base = f"/{USERNAME}/"
    assert world.request("GET", base + "old/contact-1.vcf").status == 200
    assert world.request("PROPPATCH", base + "old/", PATCH).status == 403
    assert world.request("PUT", base + "old/new.vcf", _vcard("new", "New")).status == 403
    assert world.request("PROPFIND", base + "extra/", PROPS).status == 403
    for uid in ("personal", "shared"):
        assert world.request("PUT", base + uid + "/new.vcf", _vcard("new", "New")).status == 201
    assert world.request("DELETE", base + "old/contact-1.vcf").status in (200, 204)
    assert create(world).status == 403
    _calendar(world, "generated", "active")
    assert base + "generated/" not in _home_listing(world)
    assert create(world, "first", "MKCALENDAR").status == 201
    assert create(world, "second", "MKCALENDAR").status == 403
    assert lookup.call_count == 2
    monkeypatch.setattr(hosted_plan, "for_service", lambda _: hosted_plan.Plan("premium"))
    # Simulate the confirmed upgrade without uploading the fixture's pending edits.
    monkeypatch.setattr(session, "sync_collection_list", Mock())
    monkeypatch.setattr(session, "list", Mock(return_value=[]))
    session.sync()
    assert create(world, "second", "MKCALENDAR").status == 201


@pytest.mark.parametrize("plan", [hosted_plan.Plan("free"), hosted_plan.Plan("premium")])
def test_offline_denied_share_stays_hidden_until_removal_page(dav_world, monkeypatch, plan):
    session = _hosted_session()
    monkeypatch.setattr(hosted_plan, "for_service", Mock(side_effect=[FREE, plan, plan]))
    session.sync()
    share = dav_world.add_collection("extra")
    item = dav_world.add_item(share)
    path = f"/{USERNAME}/extra/contact-1.vcf"
    assert dav_world.request("GET", path).status == 403

    listing = dav_world.remote.col_mgr.list
    listing.side_effect = [
        SimpleNamespace(data=[], done=False, stoken="partial", removed_memberships=[RemovedCollection("other")]),
        ConnectionError(),
    ]
    with pytest.raises(ConnectionError):
        session.sync()
    dav_world.database.close()
    assert models.User.get_by_id(session.user.id).stoken == "partial"
    assert models.ItemEntity.get_by_id(item.id).collection_id == share.id
    assert dav_world.request("GET", path).status == 403

    listing.side_effect = [
        SimpleNamespace(data=[], done=True, stoken="complete", removed_memberships=[RemovedCollection("extra")]),
    ]
    session.sync()
    assert models.User.get_by_id(session.user.id).stoken == "complete"
    assert models.CollectionEntity.get_by_id(share.id).deleted
    assert models.ItemEntity.get_or_none(models.ItemEntity.id == item.id) is None
    assert dav_world.request("GET", path).status == 404


def test_upgrade_does_not_reopen_removed_share_with_denied_pending_edit(tmp_path, monkeypatch):
    world = _World(tmp_path)
    world.service.remote_url = SERVER
    pending = world.pending_edit(BROKEN)
    denied = hosted_plan.Plan("free", owned=frozenset({HEALTHY}), incoming=frozenset({BROKEN}))
    monkeypatch.setattr(hosted_plan, "for_service", Mock(side_effect=[denied, hosted_plan.Plan("premium")]))
    with pytest.raises(StorageException, match="Shared collection paused"):
        world.service.sync()

    world.collection_pages.append(SimpleNamespace(
        data=[], done=True, stoken="removed", removed_memberships=[RemovedCollection(BROKEN)],
    ))
    world.item_mgrs[BROKEN].transaction.side_effect = PermissionDenied("synthetic")
    with pytest.raises(PermissionDenied):
        world.service.sync()
    assert hosted_plan.dav_access(world.service).paused(BROKEN)
    assert not hosted_plan.dav_access(world.service).paused(HEALTHY)
    assert models.ItemEntity.get_by_id(pending.id).dirty
    assert models.User.get_by_id(world.user.id).stoken == "removed"


def test_downgrade_outage_and_server_refusal_retain_exact_pending_change(tmp_path, monkeypatch):
    world = _World(tmp_path)
    pending = world.pending_edit(BROKEN)
    transaction = world.item_mgrs[BROKEN].transaction
    paused = hosted_plan.Plan("free", frozenset({BROKEN, HEALTHY}), editable=frozenset({HEALTHY}))
    for plan in (paused, hosted_plan.UNKNOWN):
        monkeypatch.setattr(hosted_plan, "for_service", lambda _: plan)
        with pytest.raises(StorageException):
            world.service.sync()
        transaction.assert_not_called()
    monkeypatch.setattr(hosted_plan, "for_service", lambda _: hosted_plan.Plan("premium"))
    transaction.side_effect = PermissionDenied("hosted_limit")
    with pytest.raises(PermissionDenied):
        world.service.sync()
    kept = models.ItemEntity.get_by_id(pending.id)
    assert kept.dirty and kept.eb_item == pending.eb_item
    transaction.side_effect = None
    world.service.sync()
    assert not models.ItemEntity.get_by_id(pending.id).dirty
    assert transaction.call_count == 2


@pytest.mark.parametrize("plan", [FREE, hosted_plan.UNKNOWN])
def test_premium_work_stops_before_provider_or_publisher_access(monkeypatch, plan):
    monkeypatch.setattr(hosted_plan, "read", lambda *_: plan)
    service = Mock()
    service.dav_plan = hosted_plan.LEGACY
    with pytest.raises(external_dav.DavResult) as unavailable:
        external_dav.ExternalDavView(service, Mock())
    assert unavailable.value.status == (503 if plan.unavailable else 403)
    provider = Mock()
    with pytest.raises(ReplicaUnavailable):
        external_host.connect(service.etebase, USERNAME, SERVER, Mock(), provider, "user", "secret",
                              current=lambda: True, confirm=lambda _: True)
    provider.discover.assert_not_called()
    with pytest.raises(ReplicaUnavailable):
        external_host.run_scope(service.etebase, SimpleNamespace(server=SERVER), Mock(), current=lambda: True)
    request = Mock()
    outbound_sharing.Publisher().poll(service, Mock(), Mock(), request=request)
    request.assert_not_called()
    monkeypatch.setattr(birthdays, "_has_cached_own_active_calendar", lambda _: True)
    engine = Mock()
    monkeypatch.setattr(birthdays, "reconcile_birthdays", engine)
    assert birthdays.reconcile_after_sync(service)["status"] == "skipped"
    engine.assert_not_called()
