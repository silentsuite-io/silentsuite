#!/usr/bin/env bash
set -euo pipefail

# Check out etebase-rs into native/core/vendor/etebase-rs with the same base revision
# and first two patches as the Android app. android/scripts/build-etebase-client-16kb.sh
# holds the revision and the patch checksums; they are read from there so that
# the two builds cannot drift apart. Works in Git Bash on Windows.

repo="$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)"
contract="$repo/android/scripts/build-etebase-client-16kb.sh"
target="$repo/native/core/vendor/etebase-rs"

pinned() {
  local value
  value="$(tr -d '\r' < "$contract" | sed -nE "s/^$1=\"([0-9a-f]+)\"$/\1/p")"
  [[ "$value" =~ ^[0-9a-f]+$ ]] || { echo "error: expected one $1 in $contract" >&2; exit 1; }
  printf '%s' "$value"
}

sha256() {
  if command -v sha256sum >/dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -c1-64
}

revision="$(pinned ETEBASE_RS_EXPECTED_COMMIT)"
patches="$(mktemp -d)"
trap 'rm -rf "$patches"' EXIT

rm -rf "$target"
mkdir -p "$target"
git -C "$target" init --quiet
# Windows would otherwise check out CRLF and the patches would not apply.
git -C "$target" config core.autocrlf false
git -C "$target" fetch --quiet --depth 1 https://github.com/etesync/etebase-rs.git "$revision"
git -C "$target" checkout --quiet --detach FETCH_HEAD
[[ "$(git -C "$target" rev-parse HEAD)" == "$revision" ]] || { echo "error: wrong etebase-rs revision" >&2; exit 1; }

# The order matters: the second patch is made on top of the first.
for patch in chunk-index:ETEBASE_RS_PATCH_SHA256 collection-mac:ETEBASE_RS_MAC_PATCH_SHA256; do
  file="$patches/${patch%%:*}.patch"
  tr -d '\r' < "$repo/android/scripts/etebase-rs-${patch%%:*}.patch" > "$file"
  expected="$(pinned "${patch##*:}")"
  actual="$(sha256 "$file")"
  [[ "$actual" == "$expected" ]] || { echo "error: $file has sha256 $actual, expected $expected" >&2; exit 1; }
  git -C "$target" apply "$file"
done

# Desktop clients need to show the invitation kind before accepting.
file="$patches/sharing.patch"
tr -d '\r' < "$repo/native/core/scripts/etebase-rs-sharing.patch" > "$file"
expected="34b57892fdf1e0e04e27d3874ec96798a05ffe4e84f218842b51e455c6090a1a"
[[ "$(sha256 "$file")" == "$expected" ]] || { echo "error: unexpected desktop sharing patch" >&2; exit 1; }
git -C "$target" apply "$file"

# Sign two-factor settings requests without copying login keys into application code.
file="$patches/security.patch"
tr -d '\r' < "$repo/native/core/scripts/etebase-rs-security.patch" > "$file"
expected="39a0ed98e072e876839934082e8a4ea8892395d4e4ca885dbd5e538bc8005838"
[[ "$(sha256 "$file")" == "$expected" ]] || { echo "error: unexpected desktop security patch" >&2; exit 1; }
git -C "$target" apply "$file"

# Use the same account-bound note link marker as the web client.
file="$patches/links.patch"
tr -d '\r' < "$repo/native/core/scripts/etebase-rs-links.patch" > "$file"
expected="1cebb120c9c618b4f77361c34b837193829a2ac32dcaa20c6d5823c9b574fe20"
[[ "$(sha256 "$file")" == "$expected" ]] || { echo "error: unexpected desktop link patch" >&2; exit 1; }
git -C "$target" apply "$file"

# Mirrored calendars require an explicit collection type, never a legacy metadata fallback.
file="$patches/replica.patch"
tr -d '\r' < "$repo/native/core/scripts/etebase-rs-replica.patch" > "$file"
expected="7fb38e988e6c8b410421f8190e205fd8e138f450b523ca6aeecab2fd97a5cf2c"
[[ "$(sha256 "$file")" == "$expected" ]] || { echo "error: unexpected desktop replica patch" >&2; exit 1; }
git -C "$target" apply "$file"
echo "etebase-rs $revision with six patches is in $target"
