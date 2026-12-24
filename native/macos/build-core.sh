#!/bin/bash
# Builds the shared core for Apple Silicon and puts the library and its Swift bindings where the
# Xcode project expects them. Run it before the first build and after a change in native/core.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
bindings=$(mktemp -d)
trap 'rm -rf "$bindings"' EXIT
export MACOSX_DEPLOYMENT_TARGET=15.0

cd "$here/../core"
target=${CARGO_TARGET_DIR:-target}
library=$target/aarch64-apple-darwin/release/libsilentsuite_core.a
scripts/prepare-etebase.sh
cargo build --locked --release --target aarch64-apple-darwin
cargo run --locked --features bindgen --bin uniffi-bindgen-swift -- \
  "$library" "$bindings" --swift-sources --headers \
  --modulemap --module-name SilentSuiteCoreFFI --modulemap-filename module.modulemap

mkdir -p "$here/Core/include" "$here/SilentSuite/Generated"
cp "$library" "$here/Core/"
cp "$bindings/SilentSuiteCoreFFI.h" "$bindings/module.modulemap" "$here/Core/include/"
cp "$bindings/SilentSuiteCore.swift" "$here/SilentSuite/Generated/"
