#!/bin/bash
set -euo pipefail

scratch=$(mktemp -d "$RUNNER_TEMP/ios-test.XXXXXX")
device=
cleanup() {
  if [[ -n "$device" ]]; then
    xcrun simctl shutdown "$device" || true
    xcrun simctl delete "$device" || true
  fi
  rm -rf "$scratch"
  rm -f ios/SilentSuiteUITests/Fixture.txt
}
trap cleanup EXIT
mkdir "$RUNNER_TEMP/ios-evidence"
xcodebuild -version
git rev-parse HEAD
node --test ios/test/paths.test.mjs
node desktop/build-bundle.mjs fixture ios/WebBundle --ios
bash desktop/test/fixtures/make-certs.sh "$scratch/ca"
# Pick an iPhone/runtime pair already installed by the runner image.
pair=$(xcrun simctl list devices available -j | jq -er '
  [.devices | to_entries[] | select(.key | contains(".iOS-")) |
    .key as $runtime | .value[] | select(.name | startswith("iPhone")) |
    [$runtime, .deviceTypeIdentifier]] | sort | last | @tsv')
echo "$pair"
defaults write com.apple.iphonesimulator ConnectHardwareKeyboard -bool NO
device=$(xcrun simctl create SilentSuite "${pair#*$'\t'}" "${pair%%$'\t'*}")
xcrun simctl bootstatus "$device" -b
xcrun simctl keychain "$device" add-root-cert "$scratch/ca/ca.pem"
node ios/test/run.mjs "$scratch" "$device"
