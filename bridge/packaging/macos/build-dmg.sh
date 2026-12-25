#!/bin/bash
# Builds the macOS disk image from an assembled folder: SilentSuite Bridge.app, NOTICES,
# SOURCE.txt, BUILD-INFO.json and README-dev-build.txt. The texts sit beside the app:
# adding files to the app would break its seal, and macOS would call it damaged.
# Usage: build-dmg.sh SOURCE_ROOT OUTPUT.dmg
set -euo pipefail
source_root=$1
output=$2
stage=$(mktemp -d)
trap 'rm -r "$stage"' EXIT
ditto "$source_root" "$stage"
ln -s /Applications "$stage/Applications"
# hdiutil sometimes finds its own temporary volume busy.
for attempt in 1 2 3 4 5; do
  if hdiutil create -volname "SilentSuite Bridge" -srcfolder "$stage" -fs HFS+ -format ULMO -ov "$output"; then
    exit 0
  fi
  sleep $((attempt * 5))
done
echo "hdiutil could not create $output" >&2
exit 1
