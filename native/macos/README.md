# SilentSuite for macOS

A SwiftUI app on the shared core in `native/core`. It signs in to a server and shows and changes its
events, tasks and contacts. The session is kept in the login keychain. With the argument `--demo` the
app shows a made-up account, where everything works in memory only. `--failing-key-store` and
`--no-key-store` take the keychain away from the app, for the tests.

Reminders are off at first. While they are on, closing the window leaves the app running.
`ReminderTests` needs Notification Center and somebody who allows the app its notifications;
`native-macos.yml` has both. `--again` keeps what was chosen in the made-up account before.

- Minimum macOS: 15. It is the oldest version the app is tested on (GitHub's `macos-15`
  runner), and every Apple Silicon Mac can run it.
- Architecture: Apple Silicon (`arm64`) only.
- Needs Xcode 16 or later and Rust.

```sh
native/macos/build-core.sh
xcodebuild test -project native/macos/SilentSuite.xcodeproj -scheme SilentSuite \
  -destination 'platform=macOS,arch=arm64'
```

`ServerTests` is skipped there. It needs the repo's own sync server, which `test/run.mjs` starts;
`native-macos.yml` shows how to prepare it.
