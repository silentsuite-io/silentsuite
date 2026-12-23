#!/usr/bin/env python3
"""Refuse a hosted Web deployment that announces a release people cannot get.

The hosted Web app deploys from main, where the next release's version and What's
new text can land days before that release is published. This checks that the
version the Web app names is a published release with every Android, Bridge and
self-host asset. It only reads the public release.

Usage: scripts/verify-web-announced-release.py
Requires GITHUB_REPOSITORY; GITHUB_TOKEN is optional.
"""

from __future__ import annotations

import json
import os
import re
import sys
import urllib.error
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from umbrella_release_contract import InventoryError, components  # noqa: E402

ROOT = Path(__file__).resolve().parents[1]


class AnnouncementError(RuntimeError):
    """The Web app names a release that is not completely published."""


def announced_version(root: Path) -> str:
    constants = (root / "apps/web/app/lib/constants.ts").read_text(encoding="utf-8")
    versions = re.findall(r"^export const DISPLAY_VERSION = '([^']+)'$", constants, re.MULTILINE)
    if len(versions) != 1:
        raise AnnouncementError("constants.ts must declare DISPLAY_VERSION exactly once")
    notes = json.loads((root / "apps/web/release-notes/current.json").read_text(encoding="utf-8"))
    if notes.get("version") != versions[0]:
        raise AnnouncementError(
            f"DISPLAY_VERSION is {versions[0]}, but the What's new text is for {notes.get('version')}"
        )
    return versions[0]


def published_release(tag: str) -> dict:
    base = os.environ.get("GITHUB_API_URL", "https://api.github.com").rstrip("/")
    request = urllib.request.Request(f"{base}/repos/{os.environ['GITHUB_REPOSITORY']}/releases/tags/{tag}")
    request.add_header("Accept", "application/vnd.github+json")
    request.add_header("X-GitHub-Api-Version", "2022-11-28")
    if os.environ.get("GITHUB_TOKEN"):
        request.add_header("Authorization", f"Bearer {os.environ['GITHUB_TOKEN']}")
    try:
        with urllib.request.urlopen(request, timeout=60) as response:
            return json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as error:
        if error.code == 404:
            raise AnnouncementError(f"{tag} is not a published release") from error
        raise AnnouncementError(f"could not read release {tag}: HTTP {error.code}") from error
    except (OSError, ValueError) as error:
        raise AnnouncementError(f"could not read release {tag}: {error}") from error


def verify_release(tag: str, release: dict) -> None:
    if release.get("tag_name") != tag or release.get("draft") is not False:
        raise AnnouncementError(f"{tag} is not a published release")
    uploaded = {asset["name"] for asset in release.get("assets", []) if asset.get("state") == "uploaded"}
    missing = [
        f"{component} is missing {', '.join(sorted(set(names) - uploaded))}"
        for component, names in components(tag).items()
        if set(names) - uploaded
    ]
    if missing:
        raise AnnouncementError(f"release {tag} is incomplete: {'; '.join(missing)}")


def main() -> int:
    tag = f"v{announced_version(ROOT)}"
    components(tag)  # Refuses a malformed version before it becomes part of a URL.
    verify_release(tag, published_release(tag))
    print(f"The Web app names {tag}, which is published with Android, Bridge and self-host assets.")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (AnnouncementError, InventoryError) as error:
        print(f"::error::Refusing to deploy Web: {error}", file=sys.stderr)
        sys.exit(1)
