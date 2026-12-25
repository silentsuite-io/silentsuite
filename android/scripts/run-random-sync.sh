#!/usr/bin/env bash
# Runs one method of RandomSyncRuntimeTest with the APKs in apks/. Test branch only.
set -euo pipefail

seed="${SEED:-$((GITHUB_RUN_NUMBER * 100000))}"
seed=$((seed + OFFSET * 10000))
if [[ "$(adb shell getprop ro.build.version.sdk | tr -d '\r')" == 29 ]]; then
  # Android 10 may start with a 16 MB heap; start it again with the emulator's settings.
  timeout 120 adb shell 'old=$(pidof zygote); su 0 setprop sys.boot_completed 0; su 0 setprop ctl.restart zygote
    until [ "$(getprop sys.boot_completed)" = 1 ]; do sleep 1; done; echo "zygote $old -> $(pidof zygote)"; input keyevent 82'
  sleep 10
fi
find apks -name '*.apk' -print0 | xargs -0 -n1 adb install -r -t
adb logcat -G 8M
adb logcat -c
adb logcat -v time RandomSync:I AndroidRuntime:E libc:F DEBUG:F '*:S' > random-sync-log.txt &
logcat=$!
timeout 3000 adb shell am instrument -w -r \
  -e class "io.silentsuite.sync.syncadapter.RandomSyncRuntimeTest#$TEST" \
  -e randomSeed "$seed" -e randomRounds "$ROUNDS" -e randomSeconds "$SECONDS_PER_TYPE" \
  io.silentsuite.android.test/io.silentsuite.sync.SilentSuiteTestRunner > random-sync-result.txt || true
sleep 2
kill "$logcat" || true
grep -E ' DONE | FAILED | SHORTEST |FATAL|could not clean' random-sync-log.txt | cut -c1-600 | tail -60 || true
tail -c 6000 random-sync-result.txt
grep -q '^OK (1 test)' random-sync-result.txt
