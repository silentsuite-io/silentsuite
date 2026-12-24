#!/usr/bin/env bash
set -euo pipefail

# Start the app, wait for its window and save what it draws.
# Usage: xvfb-run -a -s "-screen 0 1100x760x24" dbus-run-session -- screenshot.sh <app> <png>

app="$1"
png="$2"

# There is no graphics card on the runner.
export GSK_RENDERER=cairo LIBGL_ALWAYS_SOFTWARE=1
"$app" &
pid=$!
trap 'kill "$pid" 2>/dev/null || true' EXIT

timeout 30 xdotool search --sync --onlyvisible --name '^SilentSuite$' >/dev/null
sleep 3
kill -0 "$pid"
import -window root "$png"
