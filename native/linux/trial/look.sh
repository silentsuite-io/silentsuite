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
field() { "$probe" keys cmd+a cmd+c; sleep 0.5; echo "$1: '$(pbpaste)'"; }

"$@" > "$out/app.txt" 2>&1 &
pid=$!
say "window"; "$probe" wait "$pid"
"$probe" front "$pid"; sleep 3
"$probe" windows "$pid"
shot month-light; screen screen-light

say "screen reader"; "$probe" ax "$pid" > "$out/ax-main.txt"; tail -1 "$out/ax-main.txt"; wc -l "$out/ax-main.txt"
# The same through System Events, in case the tool has no permission.
osascript -e "tell application \"System Events\" to get {role, name, description} of UI elements of window 1 of (first process whose unix id is $pid)" | cut -c1-600

say "memory after 10 s"; sleep 7
ps -o rss=,%cpu= -p "$pid"; footprint "$pid" 2>/dev/null | grep -i "footprint" | head -3

say "shortcuts"
"$probe" keys ctrl+2; sleep 1; shot week-by-ctrl-2
"$probe" keys cmd+n; sleep 1; shot after-cmd-n
"$probe" keys ctrl+n; sleep 2; shot editor-by-ctrl-n
"$probe" ax "$pid" > "$out/ax-editor.txt"; tail -1 "$out/ax-editor.txt"

say "accents"
"$probe" keys alt+e e alt+u u alt+c; sleep 0.5
echo "still set" | pbcopy; field "typed e with accent, u with dots, c with cedilla"
shot accents

say "clipboard"
printf 'Größe 日本 👍' | pbcopy; "$probe" keys cmd+a cmd+v; sleep 0.5
echo "still set" | pbcopy; field "pasted and copied"
"$probe" keys cmd+a cmd+x; sleep 0.5; echo "cut: '$(pbpaste)'"
"$probe" keys cmd+z; sleep 0.5; echo "still set" | pbcopy; field "after undo"

say "input method"
"$probe" ime com.apple.inputmethod.Kotoeri.RomajiTyping com.apple.inputmethod.Kotoeri.RomajiTyping.Japanese
"$probe" front "$pid"
"$probe" keys cmd+a n i h o n g o; sleep 1; screen ime-typing
"$probe" keys space; sleep 1; "$probe" keys space; sleep 1; screen ime-choosing
"$probe" keys return; sleep 1
"$probe" ime com.apple.keylayout.US; "$probe" front "$pid"
echo "still set" | pbcopy; field "after the input method"
shot ime-done

say "Escape, then the menu bar"
"$probe" keys escape; sleep 1; shot after-escape
"$probe" keys cmd+,; sleep 1; shot after-cmd-comma; "$probe" keys escape

say "dark"
osascript -e 'tell application "System Events" to tell appearance preferences to set dark mode to true'; sleep 3
shot dark; screen screen-dark
osascript -e 'tell application "System Events" to tell appearance preferences to set dark mode to false'; sleep 2

say "end"
ps -o rss= -p "$pid" || echo "IT IS NOT RUNNING ANY MORE"
"$probe" keys cmd+q; sleep 2
if kill -0 "$pid" 2>/dev/null; then echo "Command-Q did not end it"; kill "$pid"; else echo "Command-Q ended it"; fi
cat "$out/app.txt"
