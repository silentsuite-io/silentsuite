# Desktop core

The part the Linux, macOS and Windows apps share. `CoreClient::open` signs in to a server, shows
its calendars, tasks, contacts and Markdown notes. Hosted notes are currently read-only. The app gives it a `SecretStore` for
the session. On the hosted service Billing says whether the account may be used and changed; a
self-hosted server is never asked that. `CoreClient::fake` keeps made-up data in memory, for
building the screens. The interface is provisional.

The apps contain screens and platform integration. They do not read iCalendar or vCard, encrypt or
talk to a server: three versions of that code could each damage the same data in their own way.

## Rules of the interface

- No call blocks. Each is `async` in Rust and Swift and returns a `Task` in C#.
- `ChangeListener` is called on a thread of the core. Move to the UI thread, then read again what
  it names.
- Call `calendar_connections` after the first successful sync. On an own server this also starts
  discovery of private calendar mirrors, even if the server has no hosted calendar endpoint.
  Read `calendars` again on a calendar change. A calendar with `provider` is view-only.
  Use its entire ID for visibility because reconnecting can change its generation. Mirrors stay
  in memory and do not participate in editing, export, reminders or offline storage.
- A save is one of four things: saved, waiting, a conflict or refused. The core keeps a waiting
  change with its draft in `waiting_changes` until it is saved, replaced or discarded, and sends it
  by itself. Never save it a second time.
- A note that conflicts keeps the original draft and offers no revision. Show the newer version
  separately. Only an explicit “Save as a copy” may call `create_note` with that change ID as
  `replaces`. A waiting or saved copy already has its own ID in `NoteSave.current`. Never repeat
  a creation after a lost answer. Use the returned revision for the next edit of that copy.
- For events, tasks and contacts a conflict or refusal keeps what the user typed. Open the editor with
  its draft and save with its `revision` and `replaces`. If `schedule_replaced` is set, date and
  repeat are not the ones the user typed: say so in the editor.
- Without a `revision` a kept draft can only become something new: save it with `create_event`,
  `create_task` or `create_contact` and `replaces`.
- Each phone, email and address of a contact names the stored row it came from. Hand `stored_row`
  back as it was, so that what is not shown of that row stays.
- `days` returns finished days for the month, the week and the agenda. Pass `device_zone()` as the
  display zone.
- Show what `take_due_reminders` gives, once at the start and after each `CoreChange::Reminders`, while
  the user wants reminders. The app has no timer and no rule for it.
- Close the editor on `Saved` and `Waiting`. After any other answer keep it open with what the user
  typed.

## On the disk

With a stored session the core keeps an encrypted copy of the account and of the changes that
wait, so the app starts without a connection. `src/store.rs` says what someone who has the file can
read without the key. Signing out deletes it.

A change is stored before it is sent, and marked as sent before the server can have it. After a
crash or a lost answer the core first looks for it on the server, so nothing is saved twice.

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
Android app uses, followed by desktop patches for sharing, two-factor settings, note links and
checking explicit calendar collection types. Run it once before the first `cargo` command. etebase-rs is LGPL-2.1-only; its notices stay in that copy.
