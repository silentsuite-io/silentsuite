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
# Usage: run-mtls-runtime.sh CERT_DIR OUT_DIR   (CERT_DIR from tests/mtls/certs.sh)
set -euo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
certs="$(cd -- "$1" && pwd)"
mkdir -p "$2"
out="$(cd -- "$2" && pwd)"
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

status=0
timeout --signal=TERM --kill-after=10s 900s adb shell am instrument -w -r \
  -e class io.silentsuite.sync.mtls.MtlsRuntimeTest -e mtlsServer https://localhost:8443/ \
  "${component}" | tr -d '\r' | tee "${out}/instrumentation.txt" || status=$?

for shot in notification-en advanced-none-en advanced-selected-en advanced-selected-de; do
  adb exec-out run-as "${package}" cat "files/mtls-screenshots/${shot}.png" > "${out}/${shot}.png" || true
done

# One test that ran: a skipped (assumption, -4) or ignored (-3) test also ends in "OK (1 test)".
if [[ "${status}" -ne 0 ]] || ! grep -qx 'OK (1 test)' "${out}/instrumentation.txt" \
    || grep -Eq '^INSTRUMENTATION_STATUS_CODE: -[2-4]$' "${out}/instrumentation.txt"; then
  echo "MtlsRuntimeTest did not pass" >&2
  exit 1
fi
