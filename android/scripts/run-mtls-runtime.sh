#!/usr/bin/env bash
# Mutual TLS runtime lane: MtlsRuntimeTest against the tests/mtls Caddy proxy, which the
# workflow already runs on the host's port 8443. adb forwards the emulator's localhost:8443
# to it: Caddy requires the TLS server name to match the Host header once client
# authentication is on, and a client sends no server name for an IP address such as 10.0.2.2.
#
# The test package becomes the device owner of this throwaway emulator and delegates
# certificate installation and selection to the app, so the test can put its synthetic keys
# into Android's KeyChain without the system dialogs. Screenshots go to OUT_DIR.
#
# With "web", OwnServerWebAppTest then drives the packaged web app on an account at https://localhost:8444/sync/,
# one process per step. Before its second step the port is closed: the server is out of reach until the third.
# This runs apart from the required test: hosted emulators often die while they draw the whole web app.
# Then OUT_DIR/emulator-died exists, and the run says nothing about the app.
#
# Usage: run-mtls-runtime.sh CERT_DIR OUT_DIR [web]   (CERT_DIR from tests/mtls/certs.sh)
set -euo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
certs="$(cd -- "$1" && pwd)"
mkdir -p "$2"
out="$(cd -- "$2" && pwd)"
web="${3:-}"
rm -f "${out}/emulator-died"
cd "${script_dir}/.."

package=io.silentsuite.android
test_package=io.silentsuite.android.test
fixture=/data/local/tmp/mtls

timeout --signal=TERM --kill-after=10s 1500s \
  ./gradlew app:installDebug app:installDebugAndroidTest --no-daemon -PrequireEtebase16Kb=true

adb shell dpm set-device-owner "${test_package}/io.silentsuite.sync.mtls.MtlsDeviceAdmin"
delegated="$(adb shell am broadcast --include-stopped-packages \
  -n "${test_package}/io.silentsuite.sync.mtls.MtlsCertificateDelegation" | tr -d '\r')"
if ! grep -q 'result=1' <<<"${delegated}"; then
  echo "certificate delegation failed: ${delegated}" >&2
  exit 1
fi

adb reverse tcp:8443 tcp:8443
adb shell mkdir -p "${fixture}"
for name in server-ca.pem allowed-key.pem allowed-chain.pem removed-key.pem removed-chain.pem \
    untrusted-key.pem untrusted-chain.pem; do
  adb push "${certs}/${name}" "${fixture}/${name}" >/dev/null
done

component="$(adb shell pm list instrumentation | tr -d '\r' \
  | sed -n "s|^instrumentation:\([^ ]*\) (target=${package})\$|\1|p")"
if [[ "$(printf '%s\n' "${component}" | grep -c .)" -ne 1 ]]; then
  echo "expected exactly one instrumentation targeting ${package}, got: ${component}" >&2
  exit 1
fi

# One test that ran: a skipped (assumption, -4) or ignored (-3) test also ends in "OK (1 test)".
run_test() {  # result file, class, instrumentation arguments
  local result="${out}/$1.txt" class="$2" status=0
  shift 2
  timeout --signal=TERM --kill-after=10s 900s adb shell am instrument -w -r \
    -e class "${class}" "$@" \
    "${component}" | tr -d '\r' | tee "${result}" || status=$?
  if [[ "${status}" -ne 0 ]] || ! grep -qx 'OK (1 test)' "${result}" \
      || grep -Eq '^INSTRUMENTATION_STATUS_CODE: -[2-4]$' "${result}"; then
    echo "${class} did not pass ($*)" >&2
    return 1
  fi
}

# Written while the tests run: an emulator that dies takes its log buffer with it.
adb logcat > "${out}/logcat.txt" 2>/dev/null &
logcat=$!

failed=0
run_test instrumentation io.silentsuite.sync.mtls.MtlsRuntimeTest -e mtlsServer https://localhost:8443/ || failed=1

web_user="web$(od -An -N5 -tx1 /dev/urandom | tr -d ' \n')"
web_password="$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
web_step() {
  run_test "own-server-$1" io.silentsuite.sync.mtls.OwnServerWebAppTest \
    -e ownServerWeb "$1" -e ownServerUser "${web_user}" -e ownServerPassword "${web_password}"
}
if [[ "${failed}" -eq 0 && "${web}" == web ]]; then
  adb reverse tcp:8444 tcp:8444
  web_step signIn \
    && adb reverse --remove tcp:8444 && web_step offline \
    && adb reverse tcp:8444 tcp:8444 && web_step signOut || failed=1
fi

# Every adb call waits for a device, so without a limit a dead emulator would use up the job's time.
kill "${logcat}" 2>/dev/null || true
for shot in $(timeout 60s adb shell run-as "${package}" ls files/mtls-screenshots 2>/dev/null | tr -d '\r'); do
  timeout 60s adb exec-out run-as "${package}" cat "files/mtls-screenshots/${shot}" > "${out}/${shot}" || true
done
if [[ "${failed}" -ne 0 ]]; then
  [[ "$(timeout 20s adb get-state 2>/dev/null)" == device ]] || touch "${out}/emulator-died"
  exit 1
fi
rm -f "${out}/logcat.txt"
