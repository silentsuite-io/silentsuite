#!/usr/bin/env bash
# Run from bridge/ after installing its hash-locked build/runtime requirements.
set -euo pipefail

[[ "$(uname -sm)" == "Darwin x86_64" ]]
build=$(mktemp -d)
trap 'rm -rf "$build"' EXIT
# Build the static libraries from a reviewed input even when the runner image changes.
version=3.5.10
digest=809c73022dfbda5dc7c6c6908cb838d59cbbace61c02f4e6b5cbf0b3c456ca03
openssl_dir="$build/openssl"
(
  cd "$build"
  curl -fsSL --retry 3 "https://github.com/openssl/openssl/releases/download/openssl-$version/openssl-$version.tar.gz" -o source.tar.gz
  echo "$digest  source.tar.gz" | shasum -a 256 -c -
  tar -xzf source.tar.gz
  cd "openssl-$version"
  ./Configure darwin64-x86_64-cc no-shared no-tests --prefix="$openssl_dir" --libdir=lib
  make -j"$(sysctl -n hw.ncpu)" build_libs
  make install_dev
)
test -f "$openssl_dir/lib/libcrypto.a"
test -f "$openssl_dir/lib/libssl.a"
runner_python=$(command -v python)
"$runner_python" -m venv "$build/venv"
python -m pip --python "$build/venv/bin/python" install --disable-pip-version-check \
  --require-hashes --only-binary=:all: -r requirements-cryptography-build.txt
PATH="$build/venv/bin:$PATH" OPENSSL_DIR="$openssl_dir" OPENSSL_STATIC=1 MATURIN_PEP517_ARGS=--locked \
  "$runner_python" -m pip --python "$build/venv/bin/python" wheel --disable-pip-version-check --no-cache-dir \
    --no-deps --no-build-isolation --check-build-dependencies --require-hashes --no-binary=cryptography \
    -w "$build/wheel" -r requirements-cryptography-sdist.txt
python -m pip install --disable-pip-version-check --no-deps --no-index "$build"/wheel/cryptography-*.whl
linked=$(python -c 'from cryptography.hazmat.backends.openssl.backend import backend; print(backend.openssl_version_text())')
echo "cryptography linked against $linked (source SHA-256 $digest)"
[[ "$linked" == "OpenSSL $version "* ]]
