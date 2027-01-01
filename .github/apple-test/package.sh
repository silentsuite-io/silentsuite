#!/bin/bash
set -euo pipefail
test "$(uname -m)" = arm64
test "$(git rev-parse HEAD)" = "$2"
kind=$1
out="$RUNNER_TEMP/$kind"
mkdir "$out"
{ git rev-parse HEAD; sw_vers; xcodebuild -version; uname -m; } > "$out/build.txt"
scripts="$GITHUB_WORKSPACE/scripts/.github/apple-test"
case "$kind" in
  baseline|candidate)
    native/macos/build-core.sh
    xcodebuild build-for-testing -quiet -project native/macos/SilentSuite.xcodeproj -scheme SilentSuite \
      -destination 'platform=macOS,arch=arm64' -derivedDataPath "$RUNNER_TEMP/app"
    mv "$RUNNER_TEMP/app/Build/Products" "$out/products"
    codesign --verify --deep --strict "$out/products/Release/SilentSuite.app"
    ;;
  phone|loopback)
    pnpm --filter @silentsuite/web... install --frozen-lockfile
    if [[ $kind = phone ]]; then
      node desktop/build-bundle.mjs fixture ios/WebBundle --ios
      node --input-type=module <<'JS'
import {writeFileSync} from 'node:fs'
import {FIXTURE_PASSWORD} from './desktop/test/lib.mjs'
writeFileSync('ios/SilentSuiteUITests/Fixture.txt', FIXTURE_PASSWORD, {flag:'wx'})
JS
      for mode in fixture production; do
        if [[ $mode = production ]]; then
          mv ios/WebBundle "$RUNNER_TEMP/fixture-assets"
          : > ios/SilentSuiteUITests/Fixture.txt
          node desktop/build-bundle.mjs production ios/WebBundle --ios
          flags=()
        else
          flags=(SWIFT_ACTIVE_COMPILATION_CONDITIONS=IOS_FIXTURE)
        fi
        xcodebuild build-for-testing -quiet -project ios/SilentSuite.xcodeproj -scheme SilentSuite \
          -destination 'generic/platform=iOS Simulator' -derivedDataPath "$RUNNER_TEMP/build-$mode" \
          ARCHS=arm64 ONLY_ACTIVE_ARCH=YES ${flags[@]+"${flags[@]}"}
        mv "$RUNNER_TEMP/build-$mode/Build/Products" "$out/$mode"
        app="$out/$mode/Release-iphonesimulator/SilentSuite.app"
        codesign --verify --deep --strict "$app"
        node -e 'const m=require(process.argv[1]); if(m.profile!=="ios-store" || m.config!==process.argv[2])process.exit(1)' "$app/WebBundle/manifest.json" "$mode"
      done
    else
      node desktop/build-bundle.mjs fixture "$out/browser"
      cp "$scripts/"{rehearse.sh,serve.mjs,local-ca.sh} "$out/"
      cp "$(command -v node)" "$out/node"
      mkdir -p "$out/desktop/test" "$out/packages/core/node_modules"
      cp desktop/destinations.mjs "$out/desktop/"
      cp desktop/test/lib.mjs "$out/desktop/test/"
      cp -R desktop/test/fixtures "$out/desktop/test/"
      mkdir "$out/server"
      cp -R server/{etebase_server,manage.py,LICENSE,NOTICE,licenses} "$out/server/"
      git archive HEAD package.json packages/core/package.json pnpm-lock.yaml pnpm-workspace.yaml patches .npmrc | tar -xf - -C "$out"
      (cd "$out" && pnpm --filter @silentsuite/core install --prod --ignore-scripts --frozen-lockfile)
      "$out/node" -e "require(require.resolve('etebase',{paths:[process.argv[1]]}))" "$out/packages/core"
      export UV_PYTHON_INSTALL_DIR="$RUNNER_TEMP/managed"
      uv python install 3.12
      python=$(uv python find --managed-python 3.12)
      cp -R "$(cd "$(dirname "$python")/.." && pwd -P)" "$out/python"
      sed -nE 's/^([A-Za-z0-9._-]+)(\[standard\])?(==[^ ]+).*/\1\3/p' server/requirements.txt > "$RUNNER_TEMP/constraints.txt"
      uv pip install --python "$out/python/bin/python3" --target "$out/python/lib/python3.12/site-packages" --only-binary=:all: -r server/requirements.in/base.txt -c "$RUNNER_TEMP/constraints.txt"
    fi
    ;;
  *) exit 2 ;;
esac
cp LICENSE "$out/LICENSE"
if find "$out" -type f \( -name "*.key" -o -name "*.p12" -o -name "*.mobileprovision" -o -name "*.sqlite3" -o -name ".env" \) | grep .; then exit 1; fi
cd "$GITHUB_WORKSPACE"
COPYFILE_DISABLE=1 tar -czf "test-build-$kind.tgz" -C "$RUNNER_TEMP" "$kind"
shasum -a 256 "test-build-$kind.tgz" > "test-build-$kind.sha256"
