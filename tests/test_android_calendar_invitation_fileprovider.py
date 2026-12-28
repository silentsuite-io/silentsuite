"""Contracts for safe calendar invitation attachment sharing."""

from pathlib import Path
import xml.etree.ElementTree as ET


ROOT = Path(__file__).resolve().parents[1]
PROVIDER_PATHS = ROOT / "android/app/src/main/res/xml/log_paths.xml"


def test_calendar_invitation_cache_directory_is_narrowly_authorized():
    paths = ET.parse(PROVIDER_PATHS).getroot()
    allowed = [(entry.tag, entry.attrib["name"], entry.attrib["path"]) for entry in paths]

    # Everything another app can be handed a file from. Never a whole storage root.
    assert sorted(allowed) == [
        ("cache-path", "calendar-invitations", "calendar-invitations/"),
        ("cache-path", "debug-info", "debug-info/"),
        ("external-files-path", "debug", "debug/"),
    ]
