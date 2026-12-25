# Desktop core

The part the Linux, macOS and Windows apps share. `CoreClient::open` signs in to a server, shows its
calendars and changes their events. The app gives it a `SecretStore` for the session. On the hosted
service Billing says whether the account may be used and changed; a self-hosted server is never asked
that. `CoreClient::fake` keeps made-up data in memory, for building the screens. The interface is
provisional.

The apps contain screens and platform integration. They do not read iCalendar, encrypt or talk to
a server: three versions of that code could each damage the same calendar in their own way.

## Rules of the interface

- No call blocks. Each is `async` in Rust and Swift and returns a `Task` in C#.
- `ChangeListener` is called on a thread of the core. Move to the UI thread, then read again what
  it names.
- A save is one of four things: saved, waiting, a conflict or refused. The core keeps a waiting
  change with its draft in `waiting_changes` until it is saved, replaced or discarded. Never save it
  a second time: `retry_change` first looks at what the server has.
- An entry that ended in a conflict or was refused keeps what the user typed. Open the editor with
  its draft and save with `replaces`.
- `days` returns finished days for the month, the week and the agenda. Pass `device_zone()` as the
  display zone.
- Close the editor on `Saved` and `Waiting`. After any other answer keep it open with what the user
  typed.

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

## Tests

`cargo test` needs no network. `tests/round-trip.mjs` runs `tests/round_trip.rs` against the repo's
own sync server, with the web app's library as the other client. It needs the host names and
certificates that `native-core.yml` sets up on its runners.

## Etebase

`scripts/prepare-etebase.sh` puts etebase-rs in `vendor/`, at the revision and with the patches the
Android app uses. Run it once before the first `cargo` command. etebase-rs is LGPL-2.1-only; its notices stay in that copy.
