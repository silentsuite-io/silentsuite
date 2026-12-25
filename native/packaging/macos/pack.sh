#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-only
# Builds the macOS app of a checkout and packs it: pack.sh <checkout> <folder for the archive>
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
source=$(cd "$1" && pwd)
out=$(mkdir -p "$2" && cd "$2" && pwd)
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT

commit=$(git -C "$source" rev-parse --short=9 HEAD)
date=$(git -C "$source" log -1 --format=%cs)

"$source/native/macos/build-core.sh"
xcodebuild build -quiet -project "$source/native/macos/SilentSuite.xcodeproj" -scheme SilentSuite \
  -destination 'platform=macOS,arch=arm64' -derivedDataPath "$stage/build" \
  SILENTSUITE_COMMIT="$commit" SILENTSUITE_DATE="$date"

folder="$stage/SilentSuite Test"
mkdir "$folder"
# The name of the folder is not a part of the signature.
ditto "$stage/build/Build/Products/Release/SilentSuite.app" "$folder/SilentSuite Test.app"
info="$folder/SilentSuite Test.app/Contents/Info.plist"
# With `exit`, because the bash of macOS goes on after a `[[ ]]` that is not true.
expect() {
  local found
  found=$(plutil -extract "$1" raw "$info")
  [[ $found == "$2" ]] || { echo "$1 is $found and not $2" >&2; exit 1; }
}
expect CFBundleName "SilentSuite Test"
# Otherwise nobody could say which build a tester has.
expect SilentSuiteCommit "$commit"
expect SilentSuiteDate "$date"
python3 "$here/../notices.py" --source "$source" --commit "$(git -C "$source" rev-parse HEAD)" \
  --crates "$source/native/core/Cargo.toml" aarch64-apple-darwin \
  --generator 'uniffi_bindgen (MPL-2.0) https://crates.io/crates/uniffi_bindgen' "$folder"
# Other tools lose parts of the signature.
ditto -c -k --keepParent "$folder" "$out/SilentSuite-Test-macos-arm64.zip"
