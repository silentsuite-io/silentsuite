# Desktop core

The part the Linux, macOS and Windows apps share. For now it holds only the interface and an
in-memory fake, `CoreClient::fake`, so the apps can be built before the real core. The interface
is provisional.

The apps contain screens and platform integration. They do not read iCalendar, encrypt or talk to
a server: three versions of that code could each damage the same calendar in their own way.

## Rules of the interface

- No call blocks. Each is `async` in Rust and Swift and returns a `Task` in C#.
- `ChangeListener` is called on a thread of the core. Move to the UI thread, then read again what
  it names.
- `days` returns finished days for the month, the week and the agenda. Pass `device_zone()` as the
  display zone.
- Keep the editor open with what the user typed until a save answers `Saved`.

## Bindings

UniFFI is pinned to the version the C# generator supports.

Swift, in this folder:

```sh
cargo build --locked
cargo run --locked --features bindgen --bin uniffi-bindgen-swift -- \
  target/debug/libsilentsuite_core.a out --swift-sources --headers \
  --modulemap --module-name SilentSuiteCoreFFI --modulemap-filename module.modulemap
```

This writes `SilentSuiteCore.swift`, `SilentSuiteCoreFFI.h` and `module.modulemap`.

C#, with [uniffi-bindgen-cs](https://github.com/NordSecurity/uniffi-bindgen-cs) v0.12.1+v0.32.2:

```sh
cargo install uniffi-bindgen-cs --locked --git https://github.com/NordSecurity/uniffi-bindgen-cs \
  --rev b9c7a749336545753068aff0e454cefe392ae22d
cargo build --locked
uniffi-bindgen-cs target/debug/silentsuite_core.dll --library --out-dir out
```

The namespace is `SilentSuite.Core` and the class is `CoreClient`.

## Etebase

`scripts/prepare-etebase.sh` puts etebase-rs in `vendor/`, at the revision and with the patches the
Android app uses. Run it once before the first `cargo` command. etebase-rs is LGPL-2.1-only; its notices stay in that copy.
