"""Changes that a collection refuses since the member may only read it.

So do changes waiting for a collection that was deleted or left elsewhere.
They can be downloaded and discarded on the dashboard. Real code under test: the
file-backed cache, the DAV application and the dashboard routes. Stubbed: the SDK
managers. All literals are synthetic.
"""

import copy
import json
import subprocess
import xml.etree.ElementTree as ET
from types import SimpleNamespace

import pytest
import vobject
from etebase import CollectionAccessLevel, etebase_python

from silentsuite_bridge import refused_changes
from silentsuite_bridge.local_cache import models
from silentsuite_bridge.web import Web, _dashboard_csrf_token, _render_dashboard
from tests.dav_fixtures import SdkItem, dav_world  # noqa: F401
from tests.mock_etebase import RemovedCollection
from tests.test_carddav_remote_delete_convergence import SYNC_REPORT, _vcard
from tests.test_macos_dav_discovery import DAV, USERNAME
from tests.test_web_dashboard import NODE, _extract_js_function, _post_environ

READ_ONLY = CollectionAccessLevel.ReadOnly
READ_WRITE = CollectionAccessLevel.ReadWrite
SHARED = f"/{USERNAME}/shared/"
ROUTE = "/.web/api/accounts/refused-changes"
REFUSED = "You need write access to write to this collection"


def _set_access(world, level, uid="shared"):
    """The next collection list tells the Bridge about the member's new role."""
    current = world.remote.store.load(_collection(uid).eb_col)
    current.access_level = level
    world.remote.queue_collection_page(current, stoken=f"list-{level}")
    return current


def _collection(uid="shared"):
    return models.CollectionEntity.get(models.CollectionEntity.uid == uid)


def _rows(uid="shared"):
    return list(
        models.ItemEntity.select().where(models.ItemEntity.collection == _collection(uid))
        .order_by(models.ItemEntity.id).tuples()
    )


def _report(world, token=""):
    """(token, {href: ETag, or None for a deleted item}) as a DAV client sees it."""
    response = world.request("REPORT", SHARED, SYNC_REPORT.replace(b"{token}", token.encode()))
    assert response.status == 207
    root = ET.fromstring(response.body)
    seen = {}
    for entry in root.findall(f"{DAV}response"):
        href = entry.findtext(f"{DAV}href").rsplit("/", 1)[-1]
        gone = "404" in (entry.findtext(f"{DAV}status") or "")
        seen[href] = None if gone else entry.findtext(f"{DAV}propstat/{DAV}prop/{DAV}getetag")
    return root.findtext(f"{DAV}sync-token"), seen


def _edit(world, uid, name):
    item = world.service().get("shared").get(uid)
    item.content = _vcard(uid, name)
    item.save()


@pytest.fixture
def shared(dav_world):
    """One edited, one deleted and one new contact, made before the role changed."""
    row = dav_world.add_collection("shared", access_level=READ_WRITE)
    server = {}
    for uid in ("edited", "deleted", "untouched"):
        item = dav_world.remote.store.load(dav_world.add_item(row, uid).eb_item)
        server[item.uid] = item
    before, _seen = _report(dav_world)
    assert dav_world.request("PUT", SHARED + "edited.vcf", _vcard("edited", "Changed")).status in (201, 204)
    assert dav_world.request("DELETE", SHARED + "deleted.vcf").status == 200
    assert dav_world.request("PUT", SHARED + "new.vcf", _vcard("new", "Local only")).status == 201
    after, _seen = _report(dav_world)
    on_server = _set_access(dav_world, READ_ONLY)
    dav_world.service().pull_collection_list()

    remote = dav_world.remote
    remote.item_mgr.fetch.side_effect = lambda uid: copy.deepcopy(server[uid])
    remote.item_mgr.fetch_updates.return_value = SimpleNamespace(data=[])
    remote.item_mgr.transaction.side_effect = etebase_python.Error(REFUSED)
    remote.col_mgr.fetch.side_effect = lambda _uid: copy.deepcopy(on_server)
    return SimpleNamespace(
        world=dav_world, server=server, on_server=on_server, before=before, after=after,
    )


def _pending():
    (entry,) = refused_changes.pending(USERNAME)
    return entry


def _discard(entry):
    return refused_changes.discard(USERNAME, entry["collection"], entry["state"])


def _post(action, entry, *, csrf_token=_dashboard_csrf_token):
    body = {"action": action, "username": USERNAME, "collection": entry["collection"], "state": entry["state"]}
    status, headers, response = Web.__new__(Web).post(
        _post_environ(body=json.dumps(body).encode(), csrf_token=csrf_token), "", ROUTE, None,
    )
    return status, headers, response


def test_discard_returns_every_item_to_the_server_version(shared):
    with pytest.raises(etebase_python.Error):
        shared.world.service().sync()
    entry = _pending()
    assert (entry["name"], entry["count"], entry["deleted"]) == ("Contacts", 3, 1)
    revision = _collection().dav_revision

    assert _discard(entry) is True

    # A client that saw the changes, and one that did not, both get all three.
    expected = {
        "edited.vcf": f'"{shared.server["remote-edited"].etag}"',
        "deleted.vcf": f'"{shared.server["remote-deleted"].etag}"',
        "new.vcf": None,
    }
    assert _report(shared.world, shared.after)[1] == expected
    assert _report(shared.world, shared.before)[1] == expected
    assert _collection().dav_revision == revision + 3
    assert b"Contact edited" in shared.world.request("GET", SHARED + "edited.vcf").body
    assert shared.world.request("GET", SHARED + "deleted.vcf").status == 200
    assert shared.world.request("GET", SHARED + "new.vcf").status == 404
    # The collection no longer fails and nothing is uploaded.
    shared.world.remote.item_mgr.transaction.reset_mock()
    shared.world.service().sync()
    shared.world.remote.item_mgr.transaction.assert_not_called()
    assert refused_changes.pending(USERNAME) == []


def test_new_item_whose_upload_answer_was_lost_stays(shared):
    (new,) = [row for row in models.ItemEntity.select() if row.uid == "new"]
    uploaded = shared.world.remote.store.load(new.eb_item)
    shared.world.remote.item_mgr.fetch_updates.return_value.data = [uploaded]

    assert _discard(_pending()) is True

    row = models.ItemEntity.get_by_id(new.id)
    assert not (row.deleted or row.dirty or row.new)
    assert shared.world.request("GET", SHARED + "new.vcf").status == 200


def test_server_item_hidden_by_a_new_item_appears_after_the_discard(shared):
    twin = SdkItem("remote-twin", {"name": "new", "dav_href": "new.vcf"}, _vcard("new", "Shared").encode())
    models.DavUnresolvedItem.create(
        collection=_collection(), remote_uid=twin.uid, eb_item=shared.world.remote.store.save(twin), attempts=8,
    )

    assert _discard(_pending()) is True
    shared.world.service().sync()

    assert b"Shared" in shared.world.request("GET", SHARED + "new.vcf").body
    assert models.DavUnresolvedItem.select().count() == 0


def test_discard_leaves_everything_when_an_edit_was_added(shared):
    entry = _pending()
    _edit(shared.world, "untouched", "Added since")
    rows = _rows()

    assert _discard(entry) is False
    assert _post("discard", entry)[0] == 409
    assert _post("download", entry)[0] == 409

    assert _rows() == rows
    assert _pending()["count"] == 4


def test_discard_leaves_everything_when_an_edit_changes_meanwhile(shared):
    entry, changed = _pending(), []

    def fetch(uid):
        if not changed:
            _edit(shared.world, "edited", "Changed again")
            changed.extend(_rows())
        return copy.deepcopy(shared.server[uid])

    shared.world.remote.item_mgr.fetch.side_effect = fetch

    assert _discard(entry) is False

    assert _rows() == changed
    assert _pending()["state"] != entry["state"]


def test_discard_leaves_everything_when_write_access_came_back(shared):
    entry, rows = _pending(), _rows()
    shared.on_server.access_level = READ_WRITE
    _set_access(shared.world, READ_WRITE)

    status, _headers, body = _post("discard", entry)

    assert status == 409 and "Nothing was discarded" in json.loads(body)["error"]
    assert _rows() == rows
    assert refused_changes.pending(USERNAME) == []


@pytest.mark.parametrize("failing", ["item", "new item", "collection", "unreadable item"])
def test_discard_leaves_everything_when_a_server_copy_is_missing(shared, failing):
    entry, rows, revision = _pending(), _rows(), _collection().dav_revision
    remote, lost = shared.world.remote, etebase_python.Error("connection lost")
    if failing == "item":
        # The first item was already read when the second one fails.
        remote.item_mgr.fetch.side_effect = [copy.deepcopy(shared.server["remote-edited"]), lost]
    elif failing == "new item":
        remote.item_mgr.fetch_updates.side_effect = lost
    elif failing == "collection":
        remote.col_mgr.fetch.side_effect = lost
    else:
        shared.server["remote-deleted"].content = None

    assert _post("discard", entry)[0] == 500

    assert _rows() == rows
    assert _collection().dav_revision == revision
    assert _pending() == entry


def test_discard_is_one_transaction(shared, monkeypatch):
    from silentsuite_bridge.local_cache import Etebase

    entry, rows, revision = _pending(), _rows(), _collection().dav_revision
    apply, calls = Etebase._apply_pulled_item, []

    def fail_on_the_second(self, *args, **kwargs):
        calls.append(1)
        if len(calls) == 2:
            raise RuntimeError("disk full")
        return apply(self, *args, **kwargs)

    monkeypatch.setattr(Etebase, "_apply_pulled_item", fail_on_the_second)

    with pytest.raises(RuntimeError):
        _discard(entry)

    assert _rows() == rows
    assert _collection().dav_revision == revision


def test_discard_touches_no_other_collection_or_account(shared):
    world = shared.world
    entry = _pending()
    own = world.add_collection("own")
    other_shared = world.add_collection("other-shared", access_level=READ_ONLY)
    someone = models.User.create(username="someone@example.test")
    foreign = world.add_collection("foreign", access_level=READ_ONLY)
    for row in (own, other_shared, foreign):
        item = world.add_item(row, "waiting")
        models.ItemEntity.update(dirty=True).where(models.ItemEntity.id == item.id).execute()
    models.CollectionEntity.update(local_user=someone).where(models.CollectionEntity.id == foreign.id).execute()
    others = ("own", "other-shared", "foreign")
    before = [(_rows(uid), _collection(uid).dav_revision) for uid in others]

    assert _discard(entry) is True

    assert [(_rows(uid), _collection(uid).dav_revision) for uid in others] == before
    # Only this account's read-only collection is offered next.
    assert [found["collection"] for found in refused_changes.pending(USERNAME)] == ["other-shared"]


@pytest.mark.parametrize("detail", [
    "PermissionDenied",
    "You do not have permission to perform this action.",
    "This action exceeds your hosted plan.",
    "Temporary server error",
    "Invalid token.",
])
def test_other_upload_failures_are_never_offered(dav_world, detail):
    row = dav_world.add_collection("shared", access_level=READ_WRITE)
    dav_world.add_item(row, "edited")
    _edit(dav_world, "edited", "Changed")
    dav_world.remote.item_mgr.transaction.side_effect = etebase_python.Error(detail)
    with pytest.raises(etebase_python.Error):
        dav_world.service().sync()

    assert refused_changes.pending(USERNAME) == []
    assert 'data-refused-account="' not in _render_dashboard()


def test_dashboard_row_names_the_collection_and_the_number_of_changes(shared):
    models.ItemEntity.update(dirty=False).where(models.ItemEntity.uid == "deleted").execute()
    hostile = shared.on_server
    hostile.meta["name"] = '"><script>x</script>{{CSRF_TOKEN}}'
    shared.world.remote.queue_collection_page(hostile, stoken="list-renamed")
    shared.world.service().pull_collection_list()

    html = _render_dashboard()

    name = "&quot;&gt;&lt;script&gt;x&lt;/script&gt;&#123;&#123;CSRF_TOKEN}}"
    assert f"{name} is read-only. 2 changes refused. <button" in html
    assert (
        f'data-confirm="Discard 2 changes in &quot;{name}&quot;? Download them first to keep a copy."'
    ) in html
    row = html[html.index('<div class="account-meta" data-refused-account="'):]
    assert row.index(">Download</button>") < row.index(">Discard refused changes</button>")


@pytest.mark.parametrize("action", ["download", "discard"])
@pytest.mark.parametrize("csrf_token", [None, "wrong"])
def test_requests_without_the_dashboard_token_do_nothing(shared, action, csrf_token):
    entry, rows = _pending(), _rows()

    status, _headers, body = _post(action, entry, csrf_token=csrf_token)

    assert status == 403 and b"FN:" not in body
    assert _rows() == rows
    environ = _post_environ(body=b"{}", csrf_token=_dashboard_csrf_token, host="evil.example.com")
    assert Web.__new__(Web).post(environ, "", ROUTE, None)[0] == 404


@pytest.mark.parametrize("body", [b"[]", b"{}", b'{"action":"discard","username":"a","collection":["shared"],"state":"x"}'])
def test_malformed_requests_are_rejected(body):
    environ = _post_environ(body=body, csrf_token=_dashboard_csrf_token)
    assert Web.__new__(Web).post(environ, "", ROUTE, None)[0] == 400


def test_download_holds_every_change_and_changes_nothing(shared, caplog):
    caplog.set_level("DEBUG", logger="silentsuite-bridge")
    entry, rows = _pending(), _rows()

    status, headers, body = _post("download", entry)

    assert status == 200
    assert headers["Content-Type"].startswith("text/vcard")
    assert headers["Content-Disposition"] == 'attachment; filename="refused-changes.vcf"'
    assert headers["Cache-Control"] == "no-store"
    cards = list(vobject.readComponents(body.decode()))
    assert [card.fn.value for card in cards] == ["Changed", "Local only", "Refused changes: 1 deleted"]
    assert b"\r\nX-SILENTSUITE-DELETED:deleted\r\n" in body
    assert _rows() == rows
    assert _post("discard", entry)[0] == 200
    for private in (USERNAME, "Local only", "remote-edited", "new.vcf"):
        assert private not in caplog.text


def _event(uid, zone="Europe/Berlin"):
    return (
        "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\n"
        f"BEGIN:VTIMEZONE\r\nTZID:{zone}\r\nBEGIN:STANDARD\r\nDTSTART:19701025T030000\r\n"
        "TZOFFSETFROM:+0200\r\nTZOFFSETTO:+0100\r\nEND:STANDARD\r\nEND:VTIMEZONE\r\n"
        f"BEGIN:VEVENT\r\nUID:{uid}\r\nDTSTART;TZID={zone}:20270101T100000\r\nSUMMARY:{uid}\r\n"
        "BEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:-PT5M\r\nEND:VALARM\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
    ).encode()


def test_calendar_file_merges_events_and_lists_what_has_no_entry():
    body = refused_changes.build_file(".ics", [
        ("one", False, _event("one")),
        ("two", False, _event("two")),
        ("gone\r\nEND:VEVENT", True, None),
        ("broken", False, b"\xff\xfe"),
        ("card", False, _vcard("card", "Not an event").encode()),
        ("sealed", False, None),
    ]).decode()

    assert body.count("BEGIN:VCALENDAR") == body.count("END:VCALENDAR\r\n") == 1
    assert body.count("BEGIN:VTIMEZONE") == 1
    assert body.count("BEGIN:VEVENT") == body.count("BEGIN:VALARM") == 2
    assert "SUMMARY:Refused changes: 1 deleted and 3 unreadable\r\n" in body
    assert "X-SILENTSUITE-DELETED:gone\\nEND:VEVENT\r\n" in body
    for uid in ("broken", "card", "sealed"):
        assert f"X-SILENTSUITE-UNREADABLE:{uid}\r\n" in body
    assert "X-SILENTSUITE-CONTENT;ENCODING=BASE64;VALUE=BINARY://4=\r\n" in body
    assert body.count("X-SILENTSUITE-CONTENT") == 2


def test_calendar_file_keeps_different_rules_of_one_time_zone_name():
    zone = "Customized Time Zone"
    west = _event("west", zone).replace(b"+0200", b"-0700").replace(b"+0100", b"-0800")
    west = west.replace(b"SUMMARY:west", b"EXDATE;VALUE=DATE-TIME;TZID=\"Customized \r\n Time Zone\":20270102T100000\r\n"
                        b"DESCRIPTION:Use ;TZID=Customized Time Zone:")
    body = refused_changes.build_file(".ics", [
        ("east", False, _event("east", zone)),
        ("west", False, west),
        ("also-west", False, west.replace(b"UID:west", b"UID:also-west")),
        ("also-east", False, _event("also-east", zone)),
    ]).decode()

    zones = {
        block.split("TZID:")[1].split("\r\n")[0]: block.split("TZOFFSETTO:")[1][:5]
        for block in body.split("BEGIN:VTIMEZONE")[1:]
    }
    assert zones == {zone: "+0100", f"{zone} 2": "-0800"}
    events = {
        block.split("UID:")[1].split("\r\n")[0]: block for block in body.split("BEGIN:VEVENT")[1:]
    }
    for uid in ("east", "also-east"):
        assert f"DTSTART;TZID={zone}:20270101T100000" in events[uid]
    for uid in ("west", "also-west"):
        assert f'DTSTART;TZID="{zone} 2":20270101T100000' in events[uid]
        assert f'EXDATE;VALUE=DATE-TIME;TZID="{zone} 2":20270102T100000' in events[uid]
        assert "DESCRIPTION:Use ;TZID=Customized Time Zone:" in events[uid]


@pytest.mark.parametrize("zone", [
    "Europe/Berlin", "America/Argentina/Buenos_Aires", "Etc/GMT+5", "UTC", "CET", "EST5EDT", "Japan",
    "W. Europe Standard Time", "Central Standard Time (Mexico)", "Russia Time Zone 3", "UTC-11",
])
def test_calendar_file_never_renames_a_zone_that_apps_know(zone):
    other = _event("two", zone).replace(b"BEGIN:STANDARD", b"X-LIC-LOCATION:Somewhere\r\nBEGIN:STANDARD")
    body = refused_changes.build_file(".ics", [("one", False, _event("one", zone)), ("two", False, other)]).decode()
    assert body.count(f"TZID:{zone}\r\n") == body.count("BEGIN:VTIMEZONE") == 1
    assert body.count(f"DTSTART;TZID={zone}:20270101T100000\r\n") == 2


@pytest.mark.parametrize("zone", ["Customized Time Zone", "tzone://Microsoft/Custom", "TZ1"])
def test_calendar_file_does_not_take_a_made_up_zone_for_a_known_one(zone):
    assert not refused_changes._KNOWN_ZONE.fullmatch(zone)


def test_file_without_deletions_has_only_the_changes():
    body = refused_changes.build_file(".ics", [("one", False, _event("one"))])
    assert b"VJOURNAL" not in body and b"X-SILENTSUITE" not in body


@pytest.mark.skipif(NODE is None, reason="node is required to execute dashboard JavaScript")
def test_dashboard_asks_before_discarding_and_reloads_changed_rows(shared):
    html = _render_dashboard()
    functions = "\n".join(_extract_js_function(html, name) for name in ("handleJsonResponse", "refusedChanges"))
    harness = r"""
const assert = require('node:assert/strict');
let answer, reply, requests, synced, reloaded, removed, message, notice;
global.window = {SILENTSUITE_DASHBOARD_CSRF: 'csrf-test'};
global.confirm = (text) => { assert.equal(text, 'data-confirm'); return answer; };
global.setAccountStatus = (text) => { message = text; };
global.triggerSync = () => { synced += 1; };
global.location = {reload: () => { reloaded += 1; }};
global.sessionStorage = {setItem: (_key, value) => { notice = value; }};
global.fetch = async (url, options) => {
    assert.equal(url, '/.web/api/accounts/refused-changes');
    assert.equal(options.headers['X-SilentSuite-CSRF'], 'csrf-test');
    requests.push(JSON.parse(options.body));
    return reply;
};
const json = (status, body) => ({ok: status === 200, status, json: async () => body});
async function run(confirmed, response) {
    answer = confirmed; reply = response; requests = []; synced = reloaded = removed = 0; message = notice = null;
    const buttons = [{disabled: false}, {disabled: false}];
    const row = {getAttribute: (name) => name, querySelectorAll: () => buttons, remove: () => { removed += 1; }};
    await refusedChanges({parentNode: row}, 'discard');
    return buttons.every(button => button.disabled);
}
(async () => {
    assert.equal(await run(false, null), false);
    assert.equal(requests.length, 0);

    await run(true, json(200, {ok: true}));
    assert.deepEqual(requests, [{
        action: 'discard', username: 'data-refused-account', collection: 'data-collection', state: 'data-state',
    }]);
    assert.deepEqual([removed, synced, reloaded], [1, 1, 0]);

    await run(true, json(409, {error: 'different now'}));
    assert.deepEqual([removed, synced, reloaded, notice], [0, 0, 1, 'different now']);

    assert.equal(await run(true, json(500, {error: 'failed'})), false);
    assert.deepEqual([removed, synced, reloaded, message], [0, 0, 0, 'failed']);
})().catch(error => { console.error(error); process.exitCode = 1; });
"""
    result = subprocess.run([NODE, "-e", functions + harness], capture_output=True, text=True, timeout=30)
    assert result.returncode == 0, result.stderr


@pytest.mark.parametrize("cached_access", [READ_ONLY, READ_WRITE])
def test_refused_items_with_queued_rename_need_independent_access_check(shared, cached_access):
    world = shared.world
    _set_access(world, cached_access)
    world.service().pull_collection_list()
    world.service().get("shared").update_meta({"name": "Queued name", "color": "#112233"})
    queued, rows = _collection().eb_col, _rows()
    assert refused_changes.pending(USERNAME) == []

    world.remote.col_mgr.transaction.side_effect = etebase_python.Error(REFUSED)
    with pytest.raises(etebase_python.Error, match=REFUSED):
        world.service().sync()

    world.remote.col_mgr.fetch.assert_called_once_with("shared")
    entry = _pending()
    assert (entry["name"], entry["count"]) == ("Queued name", 3)
    assert _post("download", entry)[0] == 200
    assert _rows() == rows
    other = world.add_collection("other")
    waiting = world.add_item(other, "waiting")
    models.ItemEntity.update(dirty=True).where(models.ItemEntity.id == waiting.id).execute()
    pending = _rows("other")
    assert _discard(entry) is True
    assert _rows("other") == pending
    assert _collection().dirty and _collection().eb_col == queued
    assert refused_changes.pending(USERNAME) == []
    assert b"Contact edited" in world.request("GET", SHARED + "edited.vcf").body


def test_restored_access_blocks_discard_even_with_queued_rename(shared):
    world = shared.world
    world.service().get("shared").update_meta({"name": "Queued name"})
    queued, rows = _collection().eb_col, _rows()
    with pytest.raises(etebase_python.Error, match=REFUSED):
        world.service().sync_collection("shared")
    entry = _pending()
    shared.on_server.access_level = READ_WRITE
    assert _discard(entry) is False
    assert refused_changes.pending(USERNAME) == []
    assert _collection().dirty and _collection().eb_col == queued
    assert _rows() == rows


@pytest.mark.parametrize("reason", ["offline", "deleted", "wrong collection", "unverified", "write restored"])
def test_failed_role_recheck_with_queued_rename_hides_previous_offer(shared, reason):
    world = shared.world
    world.service().get("shared").update_meta({"name": "Queued name"})
    queued, rows = _collection().eb_col, _rows()
    with pytest.raises(etebase_python.Error, match=REFUSED):
        world.service().sync_collection("shared")
    entry = _pending()
    if reason == "offline":
        world.remote.col_mgr.fetch.side_effect = OSError("offline")
    elif reason == "deleted":
        shared.on_server.delete()
    elif reason == "wrong collection":
        shared.on_server.uid = "other"
    elif reason == "unverified":
        shared.on_server.verify = lambda: False
    else:
        _set_access(world, READ_WRITE)
        world.service().pull_collection_list()
    if reason != "write restored":
        with pytest.raises(etebase_python.Error, match=REFUSED):
            world.service().sync_collection("shared")
    assert refused_changes.pending(USERNAME) == []
    assert _discard(entry) is False
    assert _collection().dirty and _collection().eb_col == queued
    assert _rows() == rows


def test_second_rename_during_discard_preserves_both_metadata_and_items(shared):
    world = shared.world
    world.service().get("shared").update_meta({"name": "First name"})
    with pytest.raises(etebase_python.Error, match=REFUSED):
        world.service().sync_collection("shared")
    entry, rows = _pending(), _rows()

    def fetch(_uid):
        world.service().get("shared").update_meta({"name": "Second name"})
        return copy.deepcopy(shared.on_server)

    world.remote.col_mgr.fetch.side_effect = fetch
    assert _discard(entry) is False
    assert _collection().dirty
    assert world.service().get("shared").meta["name"] == "Second name"
    assert _rows() == rows
    assert _post("download", entry)[0] == 409


def _waiting_edits(world, access_level=READ_WRITE):
    """One edited and one new contact that were not uploaded yet, and one synced one."""
    row = world.add_collection("shared", access_level=access_level)
    for uid in ("edited", "untouched"):
        world.add_item(row, uid)
    assert world.request("PUT", SHARED + "edited.vcf", _vcard("edited", "Changed")).status in (201, 204)
    assert world.request("PUT", SHARED + "new.vcf", _vcard("new", "Local only")).status == 201
    world.remote.item_mgr.fetch_updates.return_value = SimpleNamespace(data=[])


def _tombstone(world):
    current = world.remote.store.load(_collection().eb_col)
    current.delete()
    return current


@pytest.fixture(params=["deleted", "left"])
def gone(request, dav_world):
    """The collection was deleted, or this member removed from it, while edits waited."""
    _waiting_edits(dav_world)
    if request.param == "deleted":
        dav_world.remote.queue_collection_page(_tombstone(dav_world), stoken="list-gone")
    else:
        dav_world.remote.queue_collection_page(stoken="list-gone")
        dav_world.remote.collection_pages[-1].removed_memberships = [RemovedCollection("shared")]
    return dav_world


def _assert_nothing_uploaded(world):
    world.remote.item_mgr.transaction.assert_not_called()
    world.remote.col_mgr.upload.assert_not_called()


def test_edits_waiting_for_a_collection_that_is_gone_can_be_downloaded_and_discarded(gone):
    gone.service().sync()

    assert gone.request("PROPFIND", SHARED).status == 404
    assert gone.request("PUT", SHARED + "later.vcf", _vcard("later", "Later")).status >= 400
    _assert_nothing_uploaded(gone)
    gone.remote.col_mgr.transaction.assert_not_called()
    entry = _pending()
    assert (entry["name"], entry["count"], entry["deleted"]) == ("Contacts", 2, 0)
    assert "Contacts is no longer available. 2 changes refused. <button" in _render_dashboard()
    status, _headers, body = _post("download", entry)
    assert status == 200
    assert b"Changed" in body and b"Local only" in body

    assert _discard(entry) is True

    assert refused_changes.pending(USERNAME) == []
    assert not models.ItemEntity.select().where(models.ItemEntity.dirty | models.ItemEntity.new).exists()
    gone.service().sync()
    _assert_nothing_uploaded(gone)


def test_waiting_edits_are_uploaded_when_the_collection_comes_back(gone):
    back = gone.remote.store.load(_collection().eb_col)
    back.stoken = "restored"
    gone.service().sync()
    gone.remote.queue_collection_page(back, stoken="list-back")

    gone.service().sync()

    (sent, _deps, _options) = gone.remote.item_mgr.transaction.call_args.args
    assert len(sent) == 2 and "remote-edited" in [item.uid for item in sent]
    assert not _collection().deleted
    assert refused_changes.pending(USERNAME) == []
    assert b"Changed" in gone.request("GET", SHARED + "edited.vcf").body


def test_collection_an_earlier_version_kept_after_its_deletion_is_settled(dav_world):
    _waiting_edits(dav_world)
    # That version ignored the deletion and queued the unchanged collection instead.
    models.CollectionEntity.update(dirty=True).execute()
    tombstone = _tombstone(dav_world)
    dav_world.remote.col_mgr.transaction.side_effect = etebase_python.Error("Items failed to validate")
    dav_world.remote.col_mgr.fetch.side_effect = lambda _uid: copy.deepcopy(tombstone)

    dav_world.service().sync()

    _assert_nothing_uploaded(dav_world)
    assert _pending()["count"] == 2
    assert dav_world.request("PROPFIND", SHARED).status == 404


def test_edits_in_a_collection_deleted_here_are_not_listed(dav_world):
    _waiting_edits(dav_world, CollectionAccessLevel.Admin)
    assert dav_world.request("DELETE", SHARED).status == 200
    dav_world.remote.queue_collection_page(_tombstone(dav_world), stoken="list-gone")

    dav_world.service().sync()

    assert _collection().deleted and not _collection().dirty
    assert refused_changes.pending(USERNAME) == []
