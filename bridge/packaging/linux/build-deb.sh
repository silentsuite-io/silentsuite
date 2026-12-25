#!/bin/bash
# Builds the Debian/Ubuntu package from an assembled folder: the program, NOTICES,
# SOURCE.txt, BUILD-INFO.json and README-dev-build.txt.
# Usage: build-deb.sh SOURCE_ROOT OUTPUT.deb [VERSION_SUFFIX]
set -euo pipefail
source_root=$1
output=$2
suffix=${3:-}
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../../.." && pwd)
version=$(sed -n 's/^version = "\([^"]*\)"/\1/p' "$repo/bridge/pyproject.toml")
[ -n "$version" ] || { echo "No version in pyproject.toml" >&2; exit 1; }
version=${version/-/\~}$suffix  # 1.0~beta sorts before 1.0

stage=$(mktemp -d)
chmod 0755 "$stage"
trap 'rm -r "$stage"' EXIT
app=$stage/opt/silentsuite-bridge
install -d "$stage/opt" "$stage/DEBIAN" "$stage/usr/share/doc/silentsuite-bridge-desktop"
cp -a "$source_root/silentsuite-bridge-desktop" "$app"
cp -a "$source_root/NOTICES" "$source_root/SOURCE.txt" "$source_root/BUILD-INFO.json" "$app/"
cp "$source_root/README-dev-build.txt" "$app/README.txt"
cp "$here/apparmor-profile" "$app/"
install -D -m 0644 "$here/silentsuite-bridge-desktop.desktop" -t "$stage/usr/share/applications"
install -D -m 0644 "$repo/apps/web/app/icon.svg" \
  "$stage/usr/share/icons/hicolor/scalable/apps/silentsuite-bridge-desktop.svg"
cat > "$stage/usr/share/doc/silentsuite-bridge-desktop/copyright" <<TEXT
SilentSuite Bridge is licensed under the GNU AGPL, version 3 only.
Source: https://github.com/silentsuite-io/silentsuite
Its licence, the licences of the bundled libraries and where to get their
source: /opt/silentsuite-bridge/NOTICES and /opt/silentsuite-bridge/SOURCE.txt
TEXT
chmod -R u=rwX,go=rX "$stage/opt" "$stage/usr"

# The libraries the bundle loads from the system; everything else is inside it.
cat > "$stage/DEBIAN/control" <<TEXT
Package: silentsuite-bridge-desktop
Version: $version
Architecture: amd64
Maintainer: SilentSuite <info@silentsuite.io>
Installed-Size: $(du -sk --apparent-size "$stage/opt" | cut -f1)
Depends: libc6 (>= 2.35), libstdc++6, libgcc-s1, libdrm2, libegl1, libgl1, libpulse0, libwayland-client0, libwayland-cursor0, libwayland-egl1, libwayland-server0, libx11-6, libx11-xcb1, libxcb1, libxcb-dri3-0, libxcb-glx0, libxcb-randr0, libxcb-shm0, libxcb-sync1, libxcb-xfixes0, libxext6, libxfixes3
Recommends: xdg-utils
Section: net
Priority: optional
Homepage: https://silentsuite.io
Description: Sync calendar and contacts apps with SilentSuite
 SilentSuite Bridge connects calendar and contacts apps on this computer to a
 SilentSuite account through CalDAV and CardDAV.
TEXT
install -m 0755 "$here/postinst" "$here/prerm" "$here/postrm" "$stage/DEBIAN/"
dpkg-deb --root-owner-group -Zxz --build "$stage" "$output"
