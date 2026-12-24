# SilentSuite for macOS

A SwiftUI app. It shows synthetic data until the shared core in `native/core` is connected.

- Minimum macOS: 15. It is the oldest version the app is tested on (GitHub's `macos-15`
  runner), and every Apple Silicon Mac can run it.
- Architecture: Apple Silicon (`arm64`) only.
- Xcode 16 or later opens `SilentSuite.xcodeproj`.

```sh
xcodebuild test -project native/macos/SilentSuite.xcodeproj -scheme SilentSuite \
  -destination 'platform=macOS,arch=arm64'
```
