#!/usr/bin/env python3
"""Render the SilentSuite Umbrel community app store from self-host/umbrel/silentsuite.

  umbrel-community-store-render.py OUT

Writes OUT/umbrel-app-store.yml, OUT/README.md and OUT/silentsuite-silentsuite/, replacing that
app folder if it exists. Standard library only.

Umbrel requires every community app id to start with the store id, and derives container
hostnames (<app-id>_<service>_1) from the app id. umbrelOS also sources the exports.sh of every
installed app together, so the APP_* names and entropy labels get the store app id too: the
community app can then sit next to an official `silentsuite` app without sharing a variable.
Nothing else changes; each replacement must match, so a renamed source string fails here.
"""

from __future__ import annotations

import re
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "self-host/umbrel/silentsuite"
STORE_ID = "silentsuite"
STORE_NAME = "SilentSuite"
SOURCE_APP_ID = "silentsuite"
APP_ID = f"{STORE_ID}-{SOURCE_APP_ID}"
STORE_URL = "https://github.com/silentsuite-io/umbrel-store"
ICON = "https://raw.githubusercontent.com/silentsuite-io/silentsuite/main/self-host/dokploy/silentsuite/silentsuite.svg"

STORE_YML = f'id: "{STORE_ID}"\nname: "{STORE_NAME}"\n'
README = f"""# SilentSuite community app store for umbrelOS

End-to-end encrypted calendar, contacts, tasks and notes on your Umbrel.

## Install

1. In umbrelOS, open the App Store.
2. Click the three dots in the top-right corner and choose **Community App Stores**.
3. Paste `{STORE_URL}` and click **Add**.
4. Open the SilentSuite store and install **SilentSuite**.

## Create your account

1. Open SilentSuite and choose **Sign up**.
2. Enter the password Umbrel shows for SilentSuite as the installation password.
3. Choose your own account password. It encrypts your data and cannot be recovered.

Full guide: https://docs.silentsuite.io/self-hosting/umbrel

## Support

Report problems at https://github.com/silentsuite-io/silentsuite/issues.

## How this store is built

Each version is generated from `self-host/umbrel/silentsuite` in
[silentsuite-io/silentsuite](https://github.com/silentsuite-io/silentsuite) by
`scripts/umbrel-community-store-render.py`. Change the source there, not here.
"""

# Relative path -> list of (pattern, replacement, expected match count).
HOST = re.compile(rf"(?<![\w-]){SOURCE_APP_ID}_(router|web|server|postgres)_1\b")
HOST_TO = rf"{APP_ID}_\1_1"
VAR = (re.compile(r"\bAPP_SILENTSUITE_"), "APP_" + APP_ID.upper().replace("-", "_") + "_")
SEED = (re.compile(rf"\bapp-{SOURCE_APP_ID}-seed-"), f"app-{APP_ID}-seed-")
REPLACEMENTS = {
    "umbrel-app.yml": [
        (re.compile(rf"^id: {SOURCE_APP_ID}$", re.M), f"id: {APP_ID}\nicon: {ICON}", 1),
        # A community store has no app store pull request; Umbrel expects its repository here.
        (re.compile(r'^submission: ""$', re.M), f"submission: {STORE_URL}", 1),
    ],
    "docker-compose.yml": [(HOST, HOST_TO, 4), (*VAR, 3)],
    "exports.sh": [(*VAR, 2), (*SEED, 2)],
}


def render(out: Path) -> None:
    app_dir = out / APP_ID
    out.mkdir(parents=True, exist_ok=True)
    if app_dir.exists():
        shutil.rmtree(app_dir)
    shutil.copytree(SOURCE, app_dir)
    for rel, rules in REPLACEMENTS.items():
        path = app_dir / rel
        text = path.read_text()
        for pattern, replacement, expected in rules:
            text, count = pattern.subn(replacement, text)
            if count != expected:
                sys.exit(f"{rel}: {pattern.pattern} matched {count} times, expected {expected}")
        path.write_text(text)
    for path in app_dir.rglob("*"):
        if path.is_file() and HOST.search(path.read_text()):
            sys.exit(f"{path.relative_to(out)}: unreplaced official hostname")
    (out / "umbrel-app-store.yml").write_text(STORE_YML)
    (out / "README.md").write_text(README)


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    render(Path(sys.argv[1]))
