# SilentSuite for macOS

A SwiftUI app on the shared core in `native/core`. The core still answers with a made-up account,
so the screens for signing in, saving and signing out work, but nothing reaches a server or is
stored.

- Minimum macOS: 15. It is the oldest version the app is tested on (GitHub's `macos-15`
  runner), and every Apple Silicon Mac can run it.
- Architecture: Apple Silicon (`arm64`) only.
- Needs Xcode 16 or later and Rust.

```sh
native/macos/build-core.sh
xcodebuild test -project native/macos/SilentSuite.xcodeproj -scheme SilentSuite \
  -destination 'platform=macOS,arch=arm64'
```
