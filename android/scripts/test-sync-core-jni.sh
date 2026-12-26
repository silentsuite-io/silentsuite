#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-only
set -euo pipefail

# Run after build-etebase-client-16kb.sh: this reuses its pinned toolchain and the ARM64 library in its AAR.
cd "$(dirname "$0")/.."
source scripts/reproducible-build-contract.sh
ss_require_clean_toolchain_env
ss_canonical_rust_env
work=$(mktemp -d "${RUNNER_TEMP:?}/sync-core.XXXXXXXX")
trap 'rm -r -- "$work"' EXIT
export CARGO_TARGET_DIR="$work/target"
build=(cargo "+$SILENTSUITE_RELEASE_RUST_TOOLCHAIN" build --manifest-path sync-core/jni/Cargo.toml --release --locked --offline)

cargo "+$SILENTSUITE_RELEASE_RUST_TOOLCHAIN" test --manifest-path sync-core/jni/Cargo.toml --locked --offline

# A successful cross-build alone cannot detect a mismatched Java method signature.
"${build[@]}"
javac -d "$work" sync-core/jni/RustSyncPolicy.java
java -Xcheck:jni -Djava.library.path="$CARGO_TARGET_DIR/release" -cp "$work" io.silentsuite.sync.syncadapter.RustSyncPolicy

lib=libsilentsuite_sync_jni.so

# Package the ARM64 library and the classes checked above as a test-only APK for a phone
# (sync-core/jni/policytest/README.md). The signing key is throwaway: it is deleted with $work.
tools="${ANDROID_HOME:?}/build-tools/36.0.0"
android_jar="$ANDROID_HOME/platforms/android-36/android.jar"
policytest=sync-core/jni/policytest
stage="$work/policytest"
apk_dir="$RUNNER_TEMP/sync-policy-test-only"
apk="$apk_dir/sync-policy-test-only-arm64.apk"
mkdir -p "$stage/classes" "$stage/lib/arm64-v8a"
mkdir "$apk_dir"

javac -cp "$work:$android_jar" -d "$stage/classes" "$policytest/SyncPolicyInstrumentation.java"
"$tools/d8" --min-api 29 --lib "$android_jar" --output "$stage" \
    "$work/io/silentsuite/sync/syncadapter/RustSyncPolicy.class" \
    "$stage/classes/io/silentsuite/sync/policytest/SyncPolicyInstrumentation.class"
"$tools/aapt2" link --manifest "$policytest/AndroidManifest.xml" -I "$android_jar" -o "$stage/unaligned.apk"
unzip -p app/libs/client-2.3.2-16kb.aar "jni/arm64-v8a/$lib" >"$stage/lib/arm64-v8a/$lib"
# extractNativeLibs=false: Android maps the library from the APK, so store it uncompressed and 16 KB aligned.
(cd "$stage" && zip -qX unaligned.apk classes.dex && zip -qX0 unaligned.apk "lib/arm64-v8a/$lib")
"$tools/zipalign" -P 16 4 "$stage/unaligned.apk" "$stage/aligned.apk"

keytool -genkeypair -keystore "$stage/throwaway.p12" -storetype PKCS12 -storepass throwaway \
    -alias throwaway -keyalg RSA -keysize 2048 -dname "CN=Sync policy test only"
"$tools/apksigner" sign --ks "$stage/throwaway.p12" --ks-pass pass:throwaway \
    --v4-signing-enabled false --out "$apk" "$stage/aligned.apk"
"$tools/apksigner" verify "$apk"
"$tools/zipalign" -c -P 16 4 "$apk"
sha256sum "$apk"
