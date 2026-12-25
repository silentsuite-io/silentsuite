#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-only
# Installs the packed app, starts it the way the desktop does, and removes it: start.sh <archive>
# It needs an X server, a D-Bus session and an empty home folder.
set -euo pipefail

id=io.silentsuite.SilentSuite.Test
folder="$HOME/Downloads/SilentSuite Test"
mkdir -p "$HOME/Downloads"
tar -xzf "$1" -C "$HOME/Downloads"
"$folder/install.sh"
rm -r "$folder"
desktop-file-validate "$HOME/.local/share/applications/$id.desktop"

openbox &
gapplication launch "$id"
timeout 60 xdotool search --sync --onlyvisible --name '^SilentSuite Test$' >/dev/null
process=$(pgrep -x silentsuite)
[[ $(readlink "/proc/$process/exe") == "$HOME/.local/opt/silentsuite-test/silentsuite" ]]

remove="$HOME/.local/opt/silentsuite-test/install.sh"
if "$remove" --remove; then
  echo "It was removed while it ran" >&2
  exit 1
fi
kill "$process"
timeout 20 tail --pid="$process" -f /dev/null
"$remove" --remove
left=$(find "$HOME" -type f -path '*ilent*uite*' ! -path "$HOME/.local/share/$id/*")
[[ -z $left ]] || { echo "Still there: $left" >&2; exit 1; }
echo "Installed, started, removed"
