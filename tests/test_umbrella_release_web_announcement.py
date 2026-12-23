"""The hosted Web app may only announce a release that is completely published."""

from __future__ import annotations

import importlib.util
import json
import sys
import urllib.error
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
from umbrella_release_contract import components, expected_assets  # noqa: E402

SPEC = importlib.util.spec_from_file_location(
    "verify_web_announced_release", ROOT / "scripts" / "verify-web-announced-release.py"
)
gate = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(gate)

TAG = "v1.2.3-beta"


def release(**changes) -> dict:
    assets = [{"name": name, "state": "uploaded"} for name in expected_assets(TAG)]
    return {"tag_name": TAG, "draft": False, "assets": assets, **changes}


def write_app(root: Path, version: str, notes_version: str) -> Path:
    constants = root / "apps/web/app/lib/constants.ts"
    notes = root / "apps/web/release-notes/current.json"
    constants.parent.mkdir(parents=True)
    notes.parent.mkdir(parents=True)
    constants.write_text(f"export const DISPLAY_VERSION = '{version}'\n", encoding="utf-8")
    notes.write_text(json.dumps({"version": notes_version}), encoding="utf-8")
    return root


def test_the_checked_in_web_version_can_be_read():
    assert gate.announced_version(ROOT)


def test_what_is_new_text_for_another_version_is_refused(tmp_path):
    with pytest.raises(gate.AnnouncementError, match="What's new text"):
        gate.announced_version(write_app(tmp_path, "1.2.3-beta", "1.2.2-beta"))


def test_a_complete_published_release_passes():
    gate.verify_release(TAG, release())


def test_a_draft_is_refused():
    with pytest.raises(gate.AnnouncementError, match="not a published release"):
        gate.verify_release(TAG, release(draft=True))


@pytest.mark.parametrize("component", ["android", "bridge", "self-host"])
def test_a_release_without_one_component_is_refused(component):
    absent = components(TAG)[component]
    assets = [asset for asset in release()["assets"] if asset["name"] not in absent]
    with pytest.raises(gate.AnnouncementError, match=f"{component} is missing"):
        gate.verify_release(TAG, release(assets=assets))


def test_an_asset_that_is_still_uploading_is_refused():
    assets = release()["assets"]
    assets[0]["state"] = "starter"
    with pytest.raises(gate.AnnouncementError, match="is incomplete"):
        gate.verify_release(TAG, release(assets=assets))


@pytest.mark.parametrize("status, message", [(404, "not a published release"), (500, "HTTP 500")])
def test_a_missing_or_unreadable_release_is_refused(monkeypatch, status, message):
    def refuse(request, timeout):
        assert request.full_url.endswith(f"/repos/example/app/releases/tags/{TAG}")
        raise urllib.error.HTTPError(request.full_url, status, "no", {}, None)

    monkeypatch.setenv("GITHUB_REPOSITORY", "example/app")
    monkeypatch.setattr(gate.urllib.request, "urlopen", refuse)
    with pytest.raises(gate.AnnouncementError, match=message):
        gate.published_release(TAG)
