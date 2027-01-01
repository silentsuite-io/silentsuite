#!/bin/bash
# Run from the unpacked test directory, on a disposable account.
set -euo pipefail
umask 077
work=$(mktemp -d)
device=
server=
cleanup() {
  if [[ -n $server ]]; then kill "$server" || true; wait "$server" || true; fi
  if [[ -n $device ]]; then xcrun simctl shutdown "$device" || true; xcrun simctl delete "$device"; fi
  rm -r "$work"
}
trap cleanup EXIT
if [[ ${1:-both} != phone ]]; then
  for build in baseline candidate; do
    codesign --verify --deep --strict "$build/products/Release/SilentSuite.app"
    ditto "$build/products/Release/SilentSuite.app" "$work/SilentSuite.app"
    codesign --verify --deep --strict "$work/SilentSuite.app"
    mv "$work/SilentSuite.app" "$work/$build.app"
  done
  xcodebuild test-without-building -xctestrun candidate/products/*.xctestrun \
    -destination 'platform=macOS,arch=arm64' -parallel-testing-enabled NO \
    -only-testing:SilentSuiteUITests/CalendarTests/testSixWeekMonthFitsAndOverflowOpensTheWeek
fi
[[ ${1:-both} != mac ]] || exit 0
bash loopback/local-ca.sh "$work/ca"
loopback/node loopback/serve.mjs "$work" &
server=$!
for ((i=0;i<60;i++)); do
  [[ ! -f $work/ready ]] || break
  kill -0 "$server"
  sleep 1
done
test -f "$work/ready"
curl -fsS --cacert "$work/ca/ca.pem" https://app.ss-fixture.test:8443/ -o /dev/null
pair=$(xcrun simctl list devices available -j | loopback/node -e '
const devices=JSON.parse(require("fs").readFileSync(0)).devices
for(const runtime of Object.keys(devices).sort().reverse()) {
 const phone=devices[runtime].find(d=>d.name.startsWith("iPhone"))
 if(phone && runtime.includes(".iOS-")) { console.log(phone.deviceTypeIdentifier+" "+runtime); process.exit(0) }
}
process.exit(1)')
echo "$pair"
defaults write com.apple.iphonesimulator ConnectHardwareKeyboard -bool NO
device=$(xcrun simctl create SilentSuiteTest "${pair% *}" "${pair#* }")
xcrun simctl bootstatus "$device" -b
xcrun simctl keychain "$device" add-root-cert "$work/ca/ca.pem"
for testname in Production Hosted Recovery Views; do
  mode=fixture
  if [[ $testname == Production ]]; then mode=production; fi
  xcrun simctl install "$device" "phone/$mode/Release-iphonesimulator/SilentSuite.app"
  xcodebuild test-without-building -quiet -xctestrun phone/"$mode"/*.xctestrun \
    -destination "platform=iOS Simulator,id=$device" -parallel-testing-enabled NO \
    "-only-testing:SilentSuiteUITests/SignIn/test$testname"
  xcrun simctl uninstall "$device" io.silentsuite.ios
done
loopback/node loopback/serve.mjs "$work" verify
