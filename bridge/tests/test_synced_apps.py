"""The dashboard names the apps that synced with the Bridge and when."""

import re
import time

import pytest

from silentsuite_bridge import activity
from silentsuite_bridge.radicale.creds import Credentials
from silentsuite_bridge.web import _render_dashboard
from tests.conftest import SAMPLE_VCALENDAR_VEVENT
from tests.dav_fixtures import dav_world  # noqa: F401
from tests.test_macos_dav_discovery import USERNAME

PROPS = b'<d:propfind xmlns:d="DAV:"><d:prop><d:displayname /></d:prop></d:propfind>'
THUNDERBIRD = "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Thunderbird/140.6.0"


@pytest.fixture(autouse=True)
def no_apps(monkeypatch):
    monkeypatch.setattr(activity, "_apps", {})


@pytest.mark.parametrize("agent, name", [
    (THUNDERBIRD, "Thunderbird"),
    ("DAVx5/4.5.8-ose (at.bitfire.davdroid)", "DAVx⁵"),
    ("org.tasks/14.8 (generic) Android/16", "Tasks.org"),
    ("Evolution/3.56.2", "Evolution or GNOME"),
    ("KDE DAV groupware client", "KDE"),
    ("CalDavSynchronizer/4.4", "Outlook CalDav Synchronizer"),
    ("vdirsyncer/0.20.0", "vdirsyncer"),
    ("macOS/15.7.7 (24G720) AddressBookCore/2695.500.71", "Apple Contacts"),
    ("macOS/12.7.4 (21H1105) CalendarAgent/961.4.2", "Apple Calendar"),
    ("Mac+OS+X/10.12.6 (16G29) CalendarAgent/386", "Apple Calendar"),
    ("macOS/13.2.1 (22D68) dataaccessd/1.0", "Apple Calendar"),
    ("iOS/18.3.2 (22D82) dataaccessd/1.0", "iPhone or iPad"),
    # Reminders on a Mac has called itself iOS too, so it names no device.
    ("iOS/10.15.4 (19E287) remindd/1.0", "Apple Reminders"),
    # An Android app that imitates an iPhone.
    ("CardDAV-Sync (Android) (like iOS/5.0.1 (9A405) dataaccessd/1.0) gzip", "CardDAV-Sync"),
    ("curl/8.5.0", "Other app"),
    ("<script>alert(1)</script>", "Other app"),
    ("", "Other app"),
    # Only adds the account on a Mac; it reads no calendar.
    ("macOS/15.7.7 (24G720) accountsd/1.0", None),
])
def test_app_names(agent, name):
    assert activity.app_name(agent) == name


def _sync(world, agent, path=f"/{USERNAME}/", **headers):
    return world.request("PROPFIND", path, PROPS, {"HTTP_USER_AGENT": agent, **headers})


def test_dashboard_lists_each_app_with_its_latest_sync(dav_world, monkeypatch):
    dav_world.add_collection("chosen", "etebase.vevent")
    now = time.time()
    monkeypatch.setattr(activity.time, "time", lambda: now - 7200)
    assert _sync(dav_world, "DAVx5/4.5.8-ose (at.bitfire.davdroid)").status == 207
    assert _sync(dav_world, THUNDERBIRD).status == 207
    monkeypatch.setattr(activity.time, "time", lambda: now)
    put = dav_world.request("PUT", f"/{USERNAME}/chosen/one.ics", SAMPLE_VCALENDAR_VEVENT,
                            {"HTTP_USER_AGENT": THUNDERBIRD}, content_type="text/calendar")
    assert put.status == 201

    page = _render_dashboard()

    def shown(at):
        return time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(at))
    row = re.search(r'<span class="info-label">Apps</span>\s*<span class="info-value">(.*?)</span>', page, re.S).group(1)
    assert row == f"Thunderbird: {shown(now)}<br>DAVx⁵: {shown(now - 7200)}"
    # The optional report never carries it.
    assert "Thunderbird" not in str(activity.snapshot(now, "test"))


def test_dashboard_has_no_apps_row_before_the_first_sync(dav_world):
    assert ">Apps<" not in _render_dashboard()
    assert "{{" not in _render_dashboard()


def test_only_a_successful_sync_of_the_signed_in_account_counts(dav_world):
    agent = {"HTTP_USER_AGENT": THUNDERBIRD}
    assert _sync(dav_world, THUNDERBIRD, HTTP_AUTHORIZATION="Basic bm9ib2R5Ondyb25n").status == 401
    assert _sync(dav_world, THUNDERBIRD, path=f"/{USERNAME}/absent/").status == 404
    assert _sync(dav_world, THUNDERBIRD, path="/").status == 207
    assert dav_world.request("OPTIONS", f"/{USERNAME}/", headers=agent).status == 200
    assert activity.recent_apps([USERNAME]) == []


def test_account_without_a_report_identity_is_listed_too(dav_world):
    creds = Credentials()
    creds.content["users"][USERNAME].pop("reportGeneration", None)
    creds.save()
    assert _sync(dav_world, THUNDERBIRD).status == 207
    assert [name for name, _ in activity.recent_apps([USERNAME])] == ["Thunderbird"]


def test_apps_of_a_removed_account_are_forgotten():
    activity.note_app("one@example.com", THUNDERBIRD)
    activity.note_app("two@example.com", "vdirsyncer/0.20.0")
    activity.forget_apps("one@example.com")
    assert [name for name, _ in activity.recent_apps(["one@example.com", "two@example.com"])] == ["vdirsyncer"]
