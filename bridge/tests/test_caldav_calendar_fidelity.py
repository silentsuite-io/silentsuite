"""A calendar item keeps its field values when it is served over CalDAV and saved back.

The calendar side of ``test_carddav_vcard_fidelity``: vobject cut every property it
has no rule for at the first unescaped comma. The checks compare unfolded text, because
parsing it with vobject again would hide exactly that loss.
"""
import re

import pytest
import vobject

from silentsuite_bridge import config
from silentsuite_bridge.radicale import storage as bridge_storage  # noqa: F401 - registers the behaviors
from tests.test_birthdays_boundaries import _put
from tests.test_carddav_remote_delete_convergence import (
    COLLECTION_UID,
    _bridge,
    _remote_collection,
    _remote_item,
    _service,
)
from tests.test_carddav_vcard_fidelity import _lines, _name
from tests.test_macos_dav_discovery import USERNAME
from tests.test_vcard_nickname_list import _call

EVENT = "event.ics"

# Lines vobject has no rule for; all were cut, changed or made the response fail.
PASSED_THROUGH = [
    pytest.param(
        'X-APPLE-STRUCTURED-LOCATION;VALUE=URI;X-ADDRESS="Street 1, Town";X-TITLE=Café:geo:52.52,13.40',
        id="apple-location",
    ),
    pytest.param(
        'X-ALT-DESC;FMTTYPE=text/html:<p style="a:b;c:d">Hello, you\\nthere</p>', id="html-description"
    ),
    pytest.param(
        "CONFERENCE;FEATURE=AUDIO,VIDEO;VALUE=URI:https://meet.example.test/a?b=1,2;c", id="conference"
    ),
    pytest.param("IMAGE;VALUE=URI:data:image/png;base64,QUJD", id="image-data-uri"),
    pytest.param("IMAGE;ENCODING=BASE64;VALUE=BINARY:QUJD", id="image-base64"),
    pytest.param("X-TEST:" + "ü,;\\," * 40, id="folded"),
    pytest.param("X-TEST:a\\, b\\; c\\\\d\\", id="backslashes"),
    pytest.param("X-TEST:", id="empty"),
]

# Text properties vobject knows, written the way it writes them.
KNOWN = [
    "SUMMARY:One\\, two\\; three",
    "DESCRIPTION:Line\\nbreak\\, comma",
    "LOCATION:Room\\, floor",
    "CATEGORIES:One,Two\\, too",
    "RESOURCES:Beamer,Board",
    "COMMENT:a\\, b",
    "CONTACT:Person\\, Synthetic",
    'ATTENDEE;CN="Person, Synthetic":mailto:a@example.test',
    "EXDATE:20260102T100000Z,20260103T100000Z",
]


def _calendar(*lines, component="VEVENT", root=()):
    return "\r\n".join([
        "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Synthetic//Test//EN", *root,
        f"BEGIN:{component}", "UID:event", "DTSTAMP:20260101T000000Z", "DTSTART:20260101T100000Z",
        *lines, f"END:{component}", "END:VCALENDAR", "",
    ])


def _round_trip(text):
    return re.sub(r"\r\n ", "", vobject.readOne(text).serialize()).split("\r\n")


@pytest.mark.parametrize("line", PASSED_THROUGH)
def test_line_is_served_as_stored_and_survives_an_unrelated_edit(tmp_path, monkeypatch, line):
    app, database, user, remote, _direct = _bridge(tmp_path, monkeypatch)
    monkeypatch.setattr(config, "E2EE_LOCK_PREFIX", False)
    collection = _remote_collection("col-1")
    collection.collection_type = "etebase.vevent"
    collection.content = b""
    item = _remote_item(
        "remote-event", _calendar(line), meta={"name": "event", "dav_href": EVENT}, etag="etag-event"
    )
    remote.queue_collection_page(collection, stoken="list-1")
    remote.queue_item_page(item, stoken="items-1")
    _service(database, user, remote).sync()

    status, served = _call(app, "GET", EVENT)
    assert status.startswith("200")
    assert _lines(served, _name(line)) == [line]

    edited = served.replace("BEGIN:VEVENT\r\n", "BEGIN:VEVENT\r\nPRIORITY:1\r\n")
    assert _put(app, f"/{USERNAME}/{COLLECTION_UID}/{EVENT}", edited).startswith("2")
    stored = item.content.decode()
    assert _lines(stored, "PRIORITY") == ["PRIORITY:1"]
    assert _lines(stored, _name(line)) == [line]


@pytest.mark.parametrize("component", ["VEVENT", "VTODO", "VJOURNAL"])
@pytest.mark.parametrize("line", PASSED_THROUGH)
def test_every_item_type_keeps_the_line(component, line):
    assert line in _round_trip(_calendar(line, component=component))


def test_alarm_and_calendar_lines_are_kept():
    alarm = [
        "ATTACH;ENCODING=BASE64;VALUE=BINARY:QUJD", "SUMMARY:a\\, b", "X-TEST:a,b;c",
    ]
    root = ["X-WR-CALNAME:Home, work; more"]
    lines = _round_trip(_calendar(
        "BEGIN:VALARM", "ACTION:DISPLAY", "TRIGGER:-PT5M", "DESCRIPTION:c\\, d", *alarm, "END:VALARM",
        root=root,
    ))
    for line in [*alarm, *root, "DESCRIPTION:c\\, d", "TRIGGER:-PT5M"]:
        assert line in lines


def test_a_value_never_adds_a_content_line():
    lines = _round_trip(_calendar(
        "X-TEST;ENCODING=QUOTED-PRINTABLE:a=0D=0AATTENDEE:mailto:a@example.test=0Ab=0Dc"
    ))
    assert [line for line in lines if line.startswith(("X-TEST", "ATTENDEE", "b", "c"))] == [
        "X-TEST:a\\nATTENDEE:mailto:a@example.test\\nb\\nc"
    ]


@pytest.mark.parametrize("line", KNOWN)
def test_known_properties_are_written_as_before(line):
    assert line in _round_trip(_calendar(line))


def test_time_zone_definitions_keep_the_vobject_rule():
    for behavior in (vobject.icalendar.VTimezone, vobject.icalendar.DaylightOrStandard):
        assert behavior.defaultBehavior is vobject.icalendar.TextBehavior
    zone = [
        "BEGIN:VTIMEZONE", "TZID:Synthetic/Zone", "BEGIN:STANDARD", "DTSTART:20250101T000000",
        "TZNAME:A\\, B", "TZOFFSETFROM:+0200", "TZOFFSETTO:+0100", "END:STANDARD", "END:VTIMEZONE",
    ]
    assert set(zone) <= set(_round_trip(_calendar(root=zone)))
