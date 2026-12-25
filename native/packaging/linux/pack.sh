#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-only
# Builds the Linux app of a checkout and packs it: pack.sh <checkout> <folder for the archive>
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
source=$(cd "$1" && pwd)
out=$(mkdir -p "$2" && cd "$2" && pwd)
SILENTSUITE_COMMIT=$(git -C "$source" rev-parse --short=9 HEAD)
SILENTSUITE_DATE=$(git -C "$source" log -1 --format=%cs)
export SILENTSUITE_COMMIT SILENTSUITE_DATE
export CARGO_PROFILE_RELEASE_STRIP=debuginfo

"$source/native/core/scripts/prepare-etebase.sh"
cd "$source/native/linux"
cargo build --locked --release
# Otherwise nobody could say which build a tester has.
grep -aqF "$SILENTSUITE_COMMIT" target/release/silentsuite
grep -aqF "$SILENTSUITE_DATE" target/release/silentsuite

stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
folder="$stage/SilentSuite Test"
mkdir "$folder"
cp target/release/silentsuite "$here/install.sh" "$folder/"
cp "$source/apps/web/public/icon-512.png" "$folder/icon.png"
python3 "$here/../notices.py" --source "$source" --commit "$(git -C "$source" rev-parse HEAD)" \
  --crates Cargo.toml x86_64-unknown-linux-gnu "$folder"
tar -czf "$out/SilentSuite-Test-linux-x64.tar.gz" --owner=0 --group=0 --numeric-owner \
  -C "$stage" "SilentSuite Test"
