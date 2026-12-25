#!/bin/bash
# Installs, starts, updates and removes the desktop app with its real .deb package (#171).
# For throwaway CI machines: it installs a system package. Run it under xvfb-run.
set -euo pipefail
deb=$(realpath "$1")
app=/opt/silentsuite-bridge
exe=$app/silentsuite-bridge-desktop
menu=/usr/share/applications/silentsuite-bridge-desktop.desktop
profile=/etc/apparmor.d/silentsuite-bridge-desktop
port=47392
work=$(mktemp -d)
export HOME=$work/home XDG_CONFIG_HOME=$work/home/.config XDG_RUNTIME_DIR=$work/run
export SILENTSUITE_DATA_DIR=$work/data SILENTSUITE_LISTEN_PORT=$port
mkdir -p -m 0700 "$XDG_CONFIG_HOME" "$XDG_RUNTIME_DIR"

ok() { echo "ok - $1"; }
fail() { echo "FAILED: $1" >&2; tail -30 "$work"/app*.log >&2 || true; exit 1; }
wait_for() {  # seconds, command...
  local end=$((SECONDS + $1)); shift
  until "$@"; do [ $SECONDS -lt $end ] || return 1; sleep 0.5; done
}
dashboard() { curl -fsS -m 5 "http://127.0.0.1:$port/.web" 2>/dev/null; }
serves() { dashboard >/dev/null; }
pids() {  # of the app and its browser helpers
  local link
  for link in /proc/[0-9]*/exe; do
    case "$(sudo readlink "$link" || true)" in "$app"/*) link=${link#/proc/}; echo "${link%/exe}" ;; esac
  done
}
running() { [ -n "$(pids)" ]; }
stopped() { ! running; }
start() { "$exe" --background > "$work/app-$1.log" 2>&1 & wait_for 90 serves || fail "$1: the app serves its dashboard"; ok "$1: the app serves its dashboard"; }
# Chromium's outer sandbox layer: a browser helper in a user namespace of its own.
sandboxed() {
  local own pid space
  own=$(readlink /proc/self/ns/user)
  for pid in $(pids); do
    space=$(sudo readlink "/proc/$pid/ns/user") || continue
    [ "$space" = "$own" ] || return 0
  done
  return 1
}

[ ! -e $app ] || fail "the app is not installed before the test"
sudo apt-get install -y --no-install-recommends "$deb"
[ -x $exe ] || fail "the program is in $app"
for file in NOTICES/AGPL-3.0.txt SOURCE.txt BUILD-INFO.json README.txt; do
  [ -s "$app/$file" ] || fail "$file is installed"
done
ok "the program, licence texts and source notice are installed"
desktop-file-validate $menu || fail "the menu entry is valid"
[ -s /usr/share/icons/hicolor/scalable/apps/silentsuite-bridge-desktop.svg ] || fail "the icon is installed"
ok "the menu entry and icon are installed"
[ -z "$(find $app ! -user root -print -quit)" ] || fail "everything belongs to root"
[ -z "$(find $app ! -type l -perm /022 -print -quit)" ] || fail "only root can change the program"
ok "only root can change the program"
if [ -e /etc/apparmor.d/abi/4.0 ]; then
  [ -e $profile ] || fail "the AppArmor profile is installed"
else
  [ ! -e $profile ] || fail "older AppArmor versions get no profile"
fi

# With a window, as from the menu.
"$exe" > "$work/app-window.log" 2>&1 &
wait_for 90 serves || fail "the installed app serves its dashboard"
wait_for 30 sandboxed || fail "the browser sandbox has its own user namespace"
ok "the installed app runs with the full browser sandbox"
page=$(dashboard) || fail "the dashboard still answers"
grep -q 'id="startAtLoginToggle"[^>]*data-editable="true"' <<< "$page" || fail "start at sign-in can be changed in the app"
ok "start at sign-in can be changed in the app"

# Update over the running app.
running || fail "the app is still running before the update"
sudo dpkg -i "$deb"
wait_for 10 stopped || fail "the update closed the running app"
ok "the update closed the running app and its browser helpers"
start "after the update"

running || fail "the app is still running before it is removed"
sudo apt-get remove -y silentsuite-bridge-desktop
wait_for 10 stopped || fail "removing it closed the running app"
for path in $app $menu $profile; do
  [ ! -e $path ] || fail "$path is gone"
done
[ -d "$SILENTSUITE_DATA_DIR" ] || fail "accounts and settings stay on the computer"
ok "removing it left only accounts and settings"
rm -r "$work"
