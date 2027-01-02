"""Renaming or recolouring a collection never undoes what another device did to it.

Real code under test: the file-backed cache and the DAV application. Stubbed: the SDK
managers, with a server that checks the revision like the sync server does. All
literals are synthetic.
"""

import copy

import pytest
from etebase import CollectionAccessLevel, etebase_python

from silentsuite_bridge.local_cache import models
from tests.dav_fixtures import SdkCollection, dav_world  # noqa: F401
from tests.test_dav_collection_paths import PROPS
from tests.test_macos_dav_discovery import USERNAME

PATH = f"/{USERNAME}/family/"
RECOLOUR = b"""<d:propertyupdate xmlns:d="DAV:" xmlns:i="http://apple.com/ns/ical/"><d:set><d:prop>
<i:calendar-color>#112233</i:calendar-color></d:prop></d:set></d:propertyupdate>"""


class _Server:
    """Holds one collection. ``stoken`` stands in for its revision."""

    def __init__(self, world):
        self.current = SdkCollection("family", "etebase.vevent", {"name": "Family", "color": "#000000"})
        self.current.access_level = CollectionAccessLevel.ReadWrite
        self.current.stoken = "rev-0"
        self.revision = 0
        self.writes = 0
        self.before_write = None
        models.CollectionEntity.create(
            local_user=world.user, uid="family", stoken="rev-0", eb_col=world.remote.store.save(self.current)
        )
        world.remote.col_mgr.fetch.side_effect = lambda _uid: copy.deepcopy(self.current)
        world.remote.col_mgr.upload.side_effect = self._store
        world.remote.col_mgr.transaction.side_effect = self._transaction

    def _store(self, col, _options):
        self.writes += 1
        self.revision += 1
        col.stoken = f"rev-{self.revision}"
        self.current = copy.deepcopy(col)

    def _transaction(self, col, options):
        if self.before_write:
            self.before_write()
        if col.stoken != self.current.stoken:
            raise etebase_python.Error("Items failed to validate")
        self._store(col, options)

    def change_elsewhere(self, **meta):
        self.revision += 1
        self.current.stoken = f"rev-{self.revision}"
        self.current.meta.update(meta)


@pytest.fixture
def server(dav_world):
    return _Server(dav_world)


def _row():
    return models.CollectionEntity.get(models.CollectionEntity.uid == "family")


def _name_and_colour(collection):
    return collection.meta["name"], collection.meta["color"]


def test_recolouring_keeps_a_name_changed_elsewhere(dav_world, server):
    assert dav_world.request("PROPPATCH", PATH, RECOLOUR).status == 207
    server.change_elsewhere(name="Family 2027")

    dav_world.service().push_collection_list()

    assert _name_and_colour(server.current) == ("Family 2027", "#112233")
    assert _name_and_colour(dav_world.service().get("family")) == ("Family 2027", "#112233")
    assert not _row().dirty


def test_two_changes_made_here_are_both_sent(dav_world, server):
    dav_world.service().get("family").update_meta({"name": "Ours", "color": "#000000"})
    dav_world.service().get("family").update_meta({"name": "Ours", "color": "#112233"})
    server.change_elsewhere(description="Set elsewhere")

    dav_world.service().push_collection_list()

    assert server.current.meta == {"name": "Ours", "color": "#112233", "description": "Set elsewhere"}


def test_recolouring_never_brings_back_a_collection_deleted_elsewhere(dav_world, server):
    assert dav_world.request("PROPPATCH", PATH, RECOLOUR).status == 207
    server.change_elsewhere()
    server.current.deleted = True

    dav_world.service().push_collection_list()

    assert server.current.deleted and server.writes == 0
    row = _row()
    assert row.deleted and not row.dirty
    assert dav_world.request("PROPFIND", PATH, PROPS).status == 404


def test_change_that_loses_the_second_race_waits_for_the_next_sync(dav_world, server):
    dav_world.service().get("family").update_meta({"color": "#112233"})
    server.before_write = lambda: server.change_elsewhere(name=f"Family {server.revision}")

    with pytest.raises(etebase_python.Error):
        dav_world.service().push_collection_list()

    assert _row().dirty and server.writes == 0
    server.before_write = None
    dav_world.service().push_collection_list()
    assert _name_and_colour(server.current) == ("Family 1", "#112233")
    assert not _row().dirty


@pytest.mark.parametrize("changed_elsewhere", [False, True])
def test_change_queued_by_an_earlier_version_never_replaces_a_newer_one(dav_world, server, changed_elsewhere):
    dav_world.service().get("family").update_meta({"name": "Ours"})
    models.CollectionEntity.update(changed_meta=None).execute()
    if changed_elsewhere:
        server.change_elsewhere(name="Theirs")

    dav_world.service().push_collection_list()

    expected = "Theirs" if changed_elsewhere else "Ours"
    assert server.current.meta["name"] == expected
    assert dav_world.service().get("family").meta["name"] == expected
    assert not _row().dirty


def test_setting_the_same_values_queues_nothing(dav_world, server):
    dav_world.service().get("family").update_meta({"name": "Family", "color": "#000000"})

    assert not _row().dirty
