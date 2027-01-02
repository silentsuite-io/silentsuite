"""A DAV client may delete a whole collection only when this account administers it.

The sync server refuses a collection delete from a member who is not an admin.
Bridge used to mark the collection deleted and dirty first, so the refused push
would fail on every sync while the collection stayed hidden from DAV. Bridge
now refuses the DELETE itself and leaves the collection as it was.

The role can still change while a deletion waits to be uploaded. The second half
covers that: the refused deletion is undone from the server's current copy.
"""

import copy
import xml.etree.ElementTree as ET

import pytest
from etebase import CollectionAccessLevel, etebase_python

from silentsuite_bridge.local_cache import models
from silentsuite_bridge.radicale import application, storage
from tests.dav_fixtures import SdkCollection, dav_world  # noqa: F401
from tests.test_carddav_remote_delete_convergence import SYNC_REPORT
from tests.test_macos_dav_discovery import USERNAME

PROPS = b'<d:propfind xmlns:d="DAV:"><d:prop><d:displayname /></d:prop></d:propfind>'


def _seed(world, uid, access_level):
    obj = SdkCollection(uid, "etebase.vcard", {"name": "Contacts " + uid})
    obj.access_level = access_level
    return models.CollectionEntity.create(local_user=world.user, uid=uid, eb_col=world.remote.store.save(obj))


def test_shared_read_write_collection_delete_is_refused_and_nothing_changes(dav_world):
    row = _seed(dav_world, "shared-contacts", CollectionAccessLevel.ReadWrite)
    path = f"/{USERNAME}/shared-contacts/"

    response = dav_world.request("DELETE", path)

    assert response.status == 403
    row = models.CollectionEntity.get_by_id(row.id)
    assert not row.deleted
    assert not row.dirty
    assert dav_world.request("PROPFIND", path, PROPS).status == 207


def test_administered_collection_delete_still_works(dav_world):
    row = _seed(dav_world, "own-contacts", CollectionAccessLevel.Admin)
    path = f"/{USERNAME}/own-contacts/"
    other_id = row.id + 1000
    storage._RENDERED_UIDS[row.id] = (None, {1: (b"digest", "deleted-uid")})
    storage._RENDERED_UIDS[other_id] = (None, {2: (b"digest", "kept-uid")})

    assert dav_world.request("DELETE", path).status == 200

    row = models.CollectionEntity.get_by_id(row.id)
    assert row.deleted and row.dirty
    # The deleted collection's plaintext UIDs leave memory; other collections keep theirs.
    assert set(storage._RENDERED_UIDS) == {other_id}
    assert dav_world.request("PROPFIND", path, PROPS).status == 404


def test_role_change_learned_during_the_request_still_answers_403(dav_world, monkeypatch):
    # The early check saw a cached admin role; the sync inside the request found
    # the account is now read/write, so the storage guard refuses the delete.
    row = _seed(dav_world, "demoted-contacts", CollectionAccessLevel.ReadWrite)
    monkeypatch.setattr(application, "_collection_delete_denied", lambda *_: False)

    response = dav_world.request("DELETE", f"/{USERNAME}/demoted-contacts/")

    assert response.status == 403
    row = models.CollectionEntity.get_by_id(row.id)
    assert not row.deleted
    assert not row.dirty


ADMIN_REQUIRED = "Only collection admins can delete the collection."
CHOSEN = f"/{USERNAME}/chosen/"


def _shared(world, access_level=CollectionAccessLevel.Admin):
    """A synced collection that a DAV client created at its own path."""
    row = world.add_collection("shared", access_level=access_level)
    models.CollectionEntity.update(dav_href="chosen").where(
        models.CollectionEntity.id == row.id
    ).execute()
    return models.CollectionEntity.get_by_id(row.id)


def _row(world):
    return models.CollectionEntity.get(
        (models.CollectionEntity.local_user == world.user)
        & (models.CollectionEntity.uid == "shared")
    )


def _server(world, *, detail=ADMIN_REQUIRED, access_level=CollectionAccessLevel.ReadWrite):
    """The server's copy: it refuses deletions with ``detail`` and records other uploads."""
    copy_on_server = world.remote.store.load(_row(world).eb_col)
    copy_on_server.access_level = access_level
    uploads = []

    def upload(col, _options):
        uploads.append(copy.deepcopy(col))
        if col.deleted:
            raise etebase_python.Error(detail)

    world.remote.col_mgr.upload.side_effect = upload
    world.remote.col_mgr.transaction.side_effect = upload
    world.remote.col_mgr.fetch.side_effect = lambda _uid: copy.deepcopy(copy_on_server)
    return copy_on_server, uploads


def _cached(world):
    return world.remote.store.load(_row(world).eb_col)


def test_refused_queued_delete_shows_the_collection_again(dav_world):
    row = _shared(dav_world)
    edited = dav_world.add_item(row)
    _copy, uploads = _server(dav_world)
    models.ItemEntity.update(dirty=True).where(models.ItemEntity.id == edited.id).execute()
    assert dav_world.request("DELETE", CHOSEN).status == 200
    assert dav_world.request("PROPFIND", CHOSEN, PROPS).status == 404

    dav_world.service().sync()

    row = _row(dav_world)
    assert not row.deleted and not row.dirty
    # The path the client chose works again, not only the collection's own uid.
    assert row.dav_href == "chosen"
    assert dav_world.request("PROPFIND", CHOSEN, PROPS).status == 207
    # The waiting item edit was uploaded, not dropped with the deletion.
    (sent, _deps, _options) = dav_world.remote.item_mgr.transaction.call_args.args
    assert [item.uid for item in sent] == ["remote-contact-1"]
    # The refused upload is not repeated, and the known role is current.
    dav_world.service().sync()
    assert len(uploads) == 1
    assert dav_world.request("DELETE", CHOSEN).status == 403


def test_refused_queued_delete_does_not_bring_back_a_deleted_collection(dav_world):
    _shared(dav_world)
    on_server, _uploads = _server(dav_world)
    dav_world.service().get("shared").delete()
    on_server.deleted = True

    dav_world.service().push_collection_list()

    row = _row(dav_world)
    assert row.deleted and not row.dirty
    assert dav_world.request("PROPFIND", CHOSEN, PROPS).status == 404


def test_refused_queued_delete_keeps_a_waiting_rename(dav_world):
    _shared(dav_world)
    on_server, uploads = _server(dav_world)
    on_server.meta["description"] = "Set by another member"
    dav_world.service().get("shared").update_meta({"name": "Renamed", "color": "#112233"})
    dav_world.service().get("shared").delete()

    dav_world.service().push_collection_list()

    row = _row(dav_world)
    assert row.dirty and not row.deleted
    dav_world.service().push_collection_list()
    assert not _row(dav_world).dirty
    assert not uploads[-1].deleted
    assert uploads[-1].meta == {
        "name": "Renamed", "color": "#112233", "description": "Set by another member",
    }


def test_refused_queued_delete_sends_only_the_colour_changed_here(dav_world):
    _shared(dav_world)
    on_server, uploads = _server(dav_world)
    on_server.meta["name"] = "Team contacts"
    dav_world.service().get("shared").update_meta({"name": "Contacts", "color": "#112233"})
    dav_world.service().get("shared").delete()

    dav_world.service().push_collection_list()
    dav_world.service().push_collection_list()

    assert uploads[-1].meta == {"name": "Team contacts", "color": "#112233"}


def test_refused_queued_delete_takes_a_rename_made_by_another_member(dav_world):
    _shared(dav_world)
    on_server, uploads = _server(dav_world)
    on_server.meta["name"] = "Team contacts"
    dav_world.service().get("shared").delete()

    dav_world.service().push_collection_list()

    assert not _row(dav_world).dirty
    assert _cached(dav_world).meta["name"] == "Team contacts"
    assert len(uploads) == 1


def test_refused_queued_delete_leaves_a_reused_path_to_the_new_collection(dav_world):
    _shared(dav_world)
    _server(dav_world)
    dav_world.service().get("shared").delete()
    newer = dav_world.add_collection("newer")
    models.CollectionEntity.update(dav_href="chosen").where(
        models.CollectionEntity.id == newer.id
    ).execute()

    dav_world.service().push_collection_list()

    row = _row(dav_world)
    assert not row.deleted and row.dav_href is None
    assert models.CollectionEntity.get_by_id(newer.id).dav_href == "chosen"
    assert dav_world.request("PROPFIND", f"/{USERNAME}/shared/", PROPS).status == 207


def test_refused_queued_delete_makes_clients_list_everything_again(dav_world):
    # The role was already current, so the restored collection is byte-identical
    # to the one the token was issued for.
    row = _shared(dav_world, access_level=CollectionAccessLevel.ReadWrite)
    dav_world.add_item(row)
    _server(dav_world)
    first = dav_world.request("REPORT", CHOSEN, SYNC_REPORT.replace(b"{token}", b""))
    token = ET.fromstring(first.body).findtext("{DAV:}sync-token")
    assert token
    dav_world.service().get("shared").delete()

    dav_world.service().push_collection_list()

    old = dav_world.request("REPORT", CHOSEN, SYNC_REPORT.replace(b"{token}", token.encode()))
    assert old.status == 403 and b"valid-sync-token" in old.body
    fresh = dav_world.request("REPORT", CHOSEN, SYNC_REPORT.replace(b"{token}", b""))
    assert fresh.status == 207 and b"contact-1.vcf" in fresh.body


@pytest.mark.parametrize("detail", [
    "Temporary server error",
    "PermissionDenied",
    "You do not have permission to perform this action.",
    "This action exceeds your hosted plan.",
])
def test_queued_delete_stays_queued_after_any_other_failure(dav_world, detail):
    _shared(dav_world)
    _server(dav_world, detail=detail)
    dav_world.service().get("shared").delete()

    with pytest.raises(etebase_python.Error):
        dav_world.service().push_collection_list()

    row = _row(dav_world)
    assert row.deleted and row.dirty
    dav_world.remote.col_mgr.fetch.assert_not_called()


@pytest.mark.parametrize("reason", ["server copy unavailable", "admin again", "unknown rename"])
def test_refused_delete_stays_queued_when_undoing_is_not_safe(dav_world, reason):
    _shared(dav_world)
    on_server, _uploads = _server(dav_world)
    dav_world.service().get("shared").delete()
    if reason == "server copy unavailable":
        dav_world.remote.col_mgr.fetch.side_effect = etebase_python.Error("connection lost")
    elif reason == "admin again":
        on_server.access_level = CollectionAccessLevel.Admin
    else:
        # Queued by an earlier version, which did not note a waiting rename.
        models.CollectionDeletion.delete().execute()
        on_server.meta["name"] = "Team contacts"

    with pytest.raises(etebase_python.Error, match="Only collection admins"):
        dav_world.service().push_collection_list()

    row = _row(dav_world)
    assert row.deleted and row.dirty
    assert _cached(dav_world).meta["name"] == "Contacts"


def test_delete_queued_by_an_earlier_version_is_undone(dav_world):
    _shared(dav_world)
    _server(dav_world)
    dav_world.service().get("shared").delete()
    models.CollectionDeletion.delete().execute()

    dav_world.service().push_collection_list()

    row = _row(dav_world)
    assert not row.deleted and not row.dirty
    assert dav_world.request("PROPFIND", f"/{USERNAME}/shared/", PROPS).status == 207


def test_accepted_delete_leaves_no_record(dav_world):
    _shared(dav_world)
    dav_world.service().get("shared").delete()
    assert models.CollectionDeletion.select().count() == 1

    dav_world.service().push_collection_list()

    row = _row(dav_world)
    assert row.deleted and not row.dirty
    assert models.CollectionDeletion.select().count() == 0
