#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-only
# look.sh <folder for the results> <program> [arguments]: starts it and tries everything a user does.
# What fails is written down and does not stop the rest.
out=$1; shift
mkdir -p "$out"
exec > >(tee "$out/log.txt") 2>&1
probe=$RUNNER_TEMP/probe

say() { echo; echo "== $*"; }
shot() { screencapture -x -o -l "$("$probe" id "$pid")" "$out/$1.png" || echo "no picture $1"; }
screen() { screencapture -x "$out/$1.png"; }
# What is in the field that has the focus, through the clipboard.
field() {
  echo "NOTHING COPIED" | pbcopy; "$probe" keys cmd+a cmd+c
  for _ in $(seq 20); do [ "$(pbpaste)" = "NOTHING COPIED" ] || break; sleep 0.2; done
  echo "$1: '$(pbpaste)'"
}
# Types with an input method and says what came of it.
method() {
  local name=$1 source=$2; shift 2
  "$probe" ime "$source" | tail -1; sleep 4; "$probe" front "$pid" > /dev/null
  "$probe" keys cmd+a delete; sleep 0.5
  "$probe" keys "$@"; sleep 1; screen "method-$name"; "$probe" keys return; sleep 1
  "$probe" ime com.apple.keylayout.US > /dev/null; "$probe" front "$pid" > /dev/null
  field "$name"
}

"$@" > "$out/app.txt" 2>&1 &
pid=$!
say "window"; "$probe" wait "$pid"; "$probe" front "$pid"; sleep 6
cat "$out/app.txt"; shot month-light; screen screen-light
say "screen reader"; "$probe" ax "$pid" > "$out/ax-main.txt"; grep "^elements" "$out/ax-main.txt"
sed -n '/^AXMenuBar/,$p' "$out/ax-main.txt" | grep -v "Apple\|About This Mac" | sed -n 22,80p
say "memory"; ps -o rss=,%cpu= -p "$pid"; footprint "$pid" 2>/dev/null | grep -i "phys_footprint:"
sleep 8; echo "at rest:"; top -l 2 -s 3 -pid "$pid" -stats cpu | tail -1

say "editor by Command-N"; "$probe" keys cmd+2; sleep 2; shot week; "$probe" keys cmd+n; sleep 3; shot editor
"$probe" ax "$pid" > "$out/ax-editor.txt"; grep -n "focus" "$out/ax-editor.txt" | head -5
say "accents"; "$probe" keys alt+e e alt+u u alt+c; field "typed e with accent, u with dots, c with cedilla"
"$probe" ax "$pid" | grep "focused\|^focus" | head -5
say "clipboard"
printf 'Größe 日本 👍' | pbcopy; "$probe" keys cmd+a cmd+v; sleep 1; field "pasted"; shot pasted
echo "NOTHING CUT" | pbcopy; "$probe" keys cmd+a cmd+x; sleep 1; echo "cut: '$(pbpaste)'"
"$probe" keys cmd+z; sleep 1; field "after undo"
say "input methods"
method korean com.apple.inputmethod.Korean.2SetKorean g k s
method japanese com.apple.inputmethod.Kotoeri.RomajiTyping.Japanese n i h o n g o space
say "dark"
osascript -e 'tell application "System Events" to tell appearance preferences to set dark mode to true'; sleep 4
shot dark-editor; "$probe" keys cmd+a delete; "$probe" keys escape; sleep 2; shot dark
osascript -e 'tell application "System Events" to tell appearance preferences to set dark mode to false'; sleep 2
say "Tab"; for _ in 1 2 3 4; do "$probe" keys tab; "$probe" ax "$pid" | grep "^focus"; done
say "end"; "$probe" keys cmd+q; sleep 2
if kill -0 "$pid" 2>/dev/null; then echo "Command-Q did not end it"; shot after-cmd-q; kill "$pid"; else echo "Command-Q ended it"; fi
cat "$out/app.txt"
