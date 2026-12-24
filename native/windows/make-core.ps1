# SPDX-License-Identifier: AGPL-3.0-only
# Builds the shared Rust core as a Windows DLL and writes its C# bindings to Core/Generated.
# Run native/core/scripts/prepare-etebase.sh once before this, in Git Bash.
# Needs Rust with the MSVC toolchain, and uniffi-bindgen-cs on the PATH:
#   cargo install uniffi-bindgen-cs --locked --git https://github.com/NordSecurity/uniffi-bindgen-cs --rev b9c7a749336545753068aff0e454cefe392ae22d
# That revision (v0.12.1+v0.32.2) belongs to the uniffi version in native/core/Cargo.toml.
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$core = Resolve-Path "$PSScriptRoot/../core"
$generated = "$PSScriptRoot/Core/Generated"

# Link the C runtime into the DLL. A fresh Windows does not have vcruntime140.dll.
$env:RUSTFLAGS = '-C target-feature=+crt-static'

Push-Location $core
try {
    cargo build --release --locked --lib
    if (Test-Path $generated) { Remove-Item -Recurse $generated }
    New-Item -ItemType Directory $generated | Out-Null
    uniffi-bindgen-cs --library --no-format --out-dir $generated target/release/silentsuite_core.dll
}
finally {
    Pop-Location
}
