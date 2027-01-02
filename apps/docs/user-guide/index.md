# User Guide

How-to guides for using SilentSuite -- your private, end-to-end encrypted sync for calendar, contacts, tasks, and notes.

---

| Guide | Description |
|---|---|
| [Getting Started](./getting-started.md) | Create an account and set up your first device |
| [Collections](./collections.md) | What happens when you remove a member from a shared collection |
| [Calendar](./calendar.md) | How to manage your encrypted calendar |
| [Contacts](./contacts.md) | How to manage your encrypted contacts |
| [Tasks](./tasks.md) | How to manage your encrypted tasks |
| [Notes](./notes.md) | How to manage your encrypted Markdown notes, and [what the server can and can't see](./notes-server-sees.md) about them |
| [Connected Calendars](./connected-calendars.md) | Sync calendars from another provider over CalDAV |
| [External Sharing](./external-sharing.md) | Give an app or AI agent access to chosen collections (shared collections are not end-to-end encrypted) |
| [Automatic Backups](./automatic-backups.md) | Let the server save encrypted copies to your own Nextcloud or WebDAV server (experimental) |
| [How Encryption Works](./encryption-explained.md) | Understand what's encrypted, how, and why it matters |
| [Apps & Integrations](./apps/index.md) | Set up the web app, Android, desktop apps and other calendar and contacts apps |
| [FAQ](./faq.md) | Frequently asked questions |
| [Reporting a Problem](./reporting-a-problem.md) | Send a problem report or feature request, and what it includes |

---

## Where to Use SilentSuite

- **Web:** [app.silentsuite.io](https://app.silentsuite.io), which works offline and can be [installed](./apps/web.md) on a desktop or phone.
- **Android:** Install through [Google Play](https://play.google.com/store/apps/details?id=io.silentsuite.android), [F-Droid](https://f-droid.org/packages/io.silentsuite.android), Obtainium, Zapstore, or a signed APK from GitHub Releases. In *Settings → Mobile app*, the QR code opens the [Android installation guide](https://docs.silentsuite.io/user-guide/apps/android), and a separate link opens the latest signed APK.
- **Desktop (CalDAV / CardDAV):** the [SilentSuite Bridge](./apps/dav-bridge.md) runs a local DAV server for supported clients such as Thunderbird, Calendar on macOS, Evolution and GNOME Calendar. The download link is in *Settings → Desktop bridge*.
- **iOS:** [Install the web app on iPhone or iPad](./apps/web.md#install-on-iphone-or-ipad). It doesn’t sync with Apple Calendar, Contacts or Reminders on these devices. A native app is [planned](./apps/ios.md), but its scope and timing haven't been decided. EteSync for iOS is not a supported or working SilentSuite client.

## How SilentSuite Works

Your devices encrypt your SilentSuite collections before syncing them. If you [connect a calendar](./connected-calendars.md), the server can read your provider login and the events in that calendar. [External sharing](./external-sharing.md) gives the server a readable copy of the collections you share, or busy times and any bookings for scheduling.

Here’s how encrypted sync works.

```
Your Device          SilentSuite Server          Your Other Device
    |                      |                          |
    |-- encrypt locally -->|                          |
    |                      |-- stores ciphertext ---->|
    |                      |                          |-- decrypt locally
    |                      |                          |
    |   Server never has the keys. Never sees plaintext.
```
