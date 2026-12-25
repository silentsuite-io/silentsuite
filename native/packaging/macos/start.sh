#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-only
# Unpacks the app and waits for its sign-in, which it shows only once the core is open: start.sh <archive>
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
folder=$(mktemp -d)
ditto -x -k "$1" "$folder"
app="$folder/SilentSuite Test/SilentSuite Test.app"
codesign --verify --strict "$app"
open "$app"
osascript "$here/sign-in.applescript"
# It is the one just unpacked.
pkill -f "$app/Contents/MacOS/SilentSuite"
echo "Started"
