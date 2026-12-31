"""Owner publication and connected-calendar masking with synthetic data."""
from datetime import datetime, timezone

import pytest

from etebase_server.fastapi.test_list_limits import _add_collection
from etebase_server.hosted_caldav import test_control

from . import dav_ical, dav_v2, service
from .test_dav_v2 import grant_for, owner as owner
from .test_persistence import EVENT_NAME, ics, native_write

pytestmark = pytest.mark.django_db(transaction=True)


def test_native_publication_rejects_missing_or_rebound_items(owner):
    collection = _add_collection(owner[0])
    item = native_write(collection)
    grant, _ = grant_for(owner[0], native=collection)
    scope = service.resolve_scope(grant)
    now = datetime.now(timezone.utc)
    binding = dict(sourceUid=collection.uid, nativeUid=item["uid"], nativeEtag=item["content"]["uid"], href=EVENT_NAME)
    with pytest.raises(service.ShareError):
        dav_v2.publish(grant, scope, {"full": []}, now)
    dav_v2.publish(grant, scope, {"full": [dict(binding, ics=ics())]}, now)
    assert dav_v2.bindings(grant, scope) == [binding]
    with pytest.raises(service.ShareError):
        dav_v2.publish(grant, scope, {"full": [dict(binding, ics=ics(), href="other.ics")]}, now)


def test_connected_busy_is_masked_and_excludes_cancelled_and_transparent(owner):
    source = test_control.active(owner)
    grant, _ = grant_for(owner[0], hosted=source)
    now = datetime(2098, 12, 31, tzinfo=timezone.utc)
    grant.coverage_start = now
    event = ics("20990101T120000Z", "20990101T130000Z")
    for marker in ("STATUS:CANCELLED", "TRANSP:TRANSPARENT"):
        test_control.member(source, ics=event.replace("END:VEVENT", marker + "\r\nEND:VEVENT"))
    assert dav_v2.merged_busy(grant, now) == []
    recurring = event.replace("END:VEVENT", "RRULE:FREQ=DAILY;COUNT=3\r\nEXDATE:20990102T120000Z\r\nEND:VEVENT")
    test_control.member(source, ics=recurring)
    busy = dav_v2.merged_busy(grant, now)
    assert [b["start"][:10] for b in busy] == ["2099-01-01", "2099-01-03"]
    assert all(set(b) == {"id", "start", "end"} for b in busy)
    test_control.member(source, ics="invalid")
    blocked = dav_v2.merged_busy(grant, now)
    assert len(blocked) == 1
    assert blocked[0]["end"] == service.utc_string(grant.coverage_end)


def test_connected_exclusions_use_the_projection_budget():
    start = datetime(2099, 1, 1, tzinfo=timezone.utc)
    end = datetime(2099, 1, 4, tzinfo=timezone.utc)
    event = ics("20990101T120000Z", "20990101T130000Z").replace(
        "END:VEVENT", "EXDATE:20990101T120000Z,20990102T120000Z\r\nEND:VEVENT"
    )
    budget = [1]
    with pytest.raises(dav_ical.UnsupportedTimeFilter):
        list(dav_v2._windows(event, timezone.utc, start, end, budget))
    assert budget[0] < 0
