#!/bin/bash
# Installs, starts, updates and removes the desktop app from its real disk image (#171).
# For throwaway CI Macs: it writes to /Applications and to this user's Library.
set -euo pipefail
dmg=$1
name="SilentSuite Bridge"
app="/Applications/$name.app"
exe="$app/Contents/MacOS/$name"
login_item="$HOME/Library/LaunchAgents/io.silentsuite.bridge.desktop.plist"
port=47393
url="http://127.0.0.1:$port"
work=$(mktemp -d)
data="$work/data"
mnt="$work/mnt"
mkdir "$mnt"

ok() { echo "ok - $1"; }
fail() { echo "FAILED: $1" >&2; tail -30 "$work"/*.log "$data"/*.log >&2 || true; exit 1; }
wait_for() {  # seconds, command...
  local end=$((SECONDS + $1)); shift
  until "$@"; do [ $SECONDS -lt $end ] || return 1; sleep 0.5; done
}
dashboard() { curl -fsS -m 5 "$url/.web" 2>/dev/null; }
serves() { dashboard >/dev/null; }
running() { pgrep -f "^$app/" >/dev/null; }  # the app and its browser helpers
stopped() { ! running; }
start() {  # the way Finder starts it
  open "$app" --stdout "$work/app.log" --stderr "$work/app.log" \
    --env "SILENTSUITE_DATA_DIR=$data" --env "SILENTSUITE_LISTEN_PORT=$port"
  wait_for 120 serves || fail "$1 serves its dashboard"
  ok "$1 serves its dashboard"
}
quit() {
  pkill -TERM -f "^$exe"
  wait_for 30 stopped || fail "the app and its browser helpers stop"
  ok "the app and its browser helpers stop"
}
start_at_login() {  # true or false
  local token
  token=$(dashboard | sed -n 's/.*SILENTSUITE_DASHBOARD_CSRF = "\([^"]*\)".*/\1/p')
  curl -fsS -m 10 -H "Content-Type: application/json" -H "X-SilentSuite-CSRF: $token" -H "Origin: $url" \
    -d "{\"startAtLogin\": $1}" "$url/.web/api/settings" >/dev/null
}
install_app() {
  hdiutil attach "$dmg" -nobrowse -readonly -mountpoint "$mnt" >/dev/null
  [ "$(readlink "$mnt/Applications")" = /Applications ] || fail "the disk image has the Applications link"
  for file in NOTICES/AGPL-3.0.txt SOURCE.txt BUILD-INFO.json README-dev-build.txt; do
    [ -s "$mnt/$file" ] || fail "$file is in the disk image"
  done
  ditto "$mnt/$name.app" "$app"
  hdiutil detach "$mnt" >/dev/null || { sleep 5; hdiutil detach -force "$mnt" >/dev/null; }
}

traces() {  # an empty graphics cache folder of the browser component may stay
  { find "$HOME/Library" /Library/LaunchAgents /Library/LaunchDaemons -iname "*silentsuite*" 2>/dev/null || true; } | sort |
    while read -r path; do
      if [ "$path" != "$HOME/Library/Caches/$name" ] || [ -n "$(find "$path" -type f)" ]; then echo "$path"; fi
    done
}

[ ! -e "$app" ] || fail "the app is not installed before the test"
[ ! -e "$login_item" ] || fail "no start-at-login entry exists before the test"
before=$(traces)
install_app
ok "the disk image holds the app, the Applications link, licence texts and source notice"
# With a broken seal macOS calls a download damaged and offers no way to open it.
codesign --verify --deep --strict "$app" || fail "the app's seal is intact"
ok "the app's seal is intact"
info() { plutil -extract "$1" raw "$app/Contents/Info.plist"; }
version=$(sed -n 's/^version = "\([0-9.]*\).*/\1/p' "$(dirname "$0")/../pyproject.toml")
[ "$(info CFBundleShortVersionString)" = "$version" ] || fail "the app has version $version"
cmp -s "$app/Contents/Resources/$(info CFBundleIconFile)" "$(dirname "$0")/../packaging/macos/silentsuite-bridge.icns" \
  || fail "the app has the SilentSuite icon"
ok "the app has version $version and the SilentSuite icon"

start "the installed app"
start_at_login true || fail "start at login can be changed in the app"
[ "$(plutil -extract ProgramArguments.0 raw "$login_item")" = "$exe" ] || fail "start at login starts the installed app"
start_at_login false || fail "start at login can be changed back in the app"
[ ! -e "$login_item" ] || fail "start at login can be turned off again"
ok "start at login can be turned on and off"
quit

rm -r "$app"
install_app
start "the replaced app"
quit

rm -r "$app"
[ -d "$data" ] || fail "accounts and settings stay on the computer"
left=$(traces)
[ "$left" = "$before" ] || { echo "$left"; fail "only accounts and settings stay"; }
ok "removing it left only accounts and settings"
rm -r "$work"
