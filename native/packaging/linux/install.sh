#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-only
# Installs SilentSuite Test for this user. With --remove it takes it away again.
set -euo pipefail

id=io.silentsuite.SilentSuite.Test
here=$(cd "$(dirname "$0")" && pwd)
program=$HOME/.local/opt/silentsuite-test
data=${XDG_DATA_HOME:-$HOME/.local/share}
entry=$data/applications/$id.desktop
service=$data/dbus-1/services/$id.service
icon=$data/icons/hicolor/512x512/apps/$id.png
config=${XDG_CONFIG_HOME:-$HOME/.config}

fail() {
  echo "$1" >&2
  exit 1
}

bus() {
  gdbus call --session --dest org.freedesktop.DBus --object-path /org/freedesktop/DBus \
    --method "org.freedesktop.DBus.$1" "${@:2}" 2>/dev/null
}

if [[ $(bus NameHasOwner "$id" || true) == *true* ]]; then
  fail "SilentSuite Test is running. Quit it first."
fi

if [[ ${1:-} == --remove ]]; then
  rm -f "$entry" "$service" "$icon" "$config/autostart/$id.desktop"
  rm -rf "$program" "${config:?}/$id"
  bus ReloadConfig >/dev/null || true
  echo "SilentSuite Test and its settings are removed. Still there: $data/$id, and its entries in the keyring."
  exit
fi

# Both files below have rules of their own for other characters.
[[ $program =~ ^[[:alnum:]/._\ @+-]+$ ]] || fail "SilentSuite Test cannot be installed in $program."
problems=$(ldd -r "$here/silentsuite" 2>&1 | grep -E 'not found|undefined symbol|not a dynamic' || true)
if [[ -n $problems ]]; then
  echo "$problems" >&2
  fail "SilentSuite Test needs GTK 4.14 and libadwaita 1.5, as in Ubuntu 24.04."
fi

mkdir -p "$program" "$(dirname "$entry")" "$(dirname "$service")" "$(dirname "$icon")"
if [[ $here != "$program" ]]; then
  cp -f "$here"/* "$program/"
fi
cp -f "$here/icon.png" "$icon"
cat > "$service" <<END
[D-BUS Service]
Name=$id
Exec="$program/silentsuite" --gapplication-service
END
# GNOME shows notifications only from an app that has this file.
cat > "$entry" <<END
[Desktop Entry]
Type=Application
Name=SilentSuite Test
Exec="$program/silentsuite"
Icon=$id
Categories=Office;Calendar;
DBusActivatable=true
StartupNotify=true
END
# The desktop does not look into a folder that was not there when it started.
bus ReloadConfig >/dev/null || true
echo "SilentSuite Test is installed. To remove it: \"$program/install.sh\" --remove"
