# Frequently Asked Questions

## General

### What is SilentSuite?

SilentSuite syncs calendars, contacts, tasks and notes with end-to-end encryption by default. With [External sharing](./external-sharing.md), the server keeps a readable copy of each collection you share with an outside app. For scheduling, it keeps combined busy times and bookings instead.

### Is SilentSuite free?

Yes. A hosted **Free** account needs no card and has no time limit. It includes one calendar, one address book, one task list and one notebook with up to 10 notes. You can also accept one encrypted share and use the [Bridge](./apps/dav-bridge.md) to sync calendars, contacts and tasks with desktop apps. Free has a storage limit, and the app shows how much you have used.

Self-hosting is free too, with every feature unlocked. See [Self-Hosting](/self-hosting/) for details.

### What happens to my backups if I delete my account?

Files you exported or backed up to your own cloud storage stay there. Remove those copies yourself if you no longer want them. For hosted backups, see the [privacy policy](https://silentsuite.io/privacy). A deletion request marked **accepted** is still pending. If Settings asks you to type DELETE, that action only closes the billing account. Contact info@silentsuite.io to remove your hosted sync data too.

### What does Premium cost?

**Premium** costs **€36 a year** at the Early Adopter price. The future Standard price is €48 a year. Premium adds more collections and notes, encrypted sharing with others, [External sharing](./external-sharing.md), [connected calendars](./connected-calendars.md) and the [Birthdays calendar](./calendar.md#birthdays-calendar).

Card payments renew each year until you cancel. A year prepaid with Bitcoin, Lightning or Monero does not renew. New accounts can request a full refund within 14 days of their first payment.

Accounts created before the Free plan opened on December 23, 2026 keep their earlier [Terms](https://silentsuite.io/terms), including the 30-day refund, until we email about a change.

### What happens when Premium ends?

New accounts return to Free and keep their data. You choose which collections and up to 10 notes to edit. Extra shared collections and External sharing pause until you upgrade again. Connected calendars also stop syncing. You can still export or delete your data.

### What platforms are supported?

SilentSuite currently supports the web, Android, and compatible desktop clients. iOS is listed separately below as roadmap work:

- **Web:** The web app is live at [app.silentsuite.io](https://app.silentsuite.io). It also has [Notes](./notes.md).
- **Android:** A dedicated Android sync adapter is available from [Google Play](https://play.google.com/store/apps/details?id=io.silentsuite.android), [F-Droid](https://f-droid.org/packages/io.silentsuite.android), Obtainium, Zapstore, and [GitHub Releases](https://github.com/silentsuite-io/silentsuite/releases). It also has notes.
- **iOS:** Planned. Native iOS sync is not supported yet, and the scope and timing of a native app haven't been decided. The EteSync iOS app does not work with silentsuite.io accounts. The web app works in an iOS browser but does not sync with native iOS Calendar, Contacts, or Reminders.
- **Desktop:** Use the [SilentSuite Bridge](./apps/dav-bridge.md) with supported CalDAV/CardDAV apps (Thunderbird, macOS Calendar, GNOME Calendar, and more). The Bridge does not sync notes.

## Privacy & Security

### Can SilentSuite read my data?

By default, SilentSuite cannot read the contents of your encrypted collections. Only your devices hold the keys. If you [connect a calendar](./connected-calendars.md), the server can read your provider login and the events in that calendar. If you use [External sharing](./external-sharing.md), the server can read the collections you share or, for scheduling, your combined busy times and bookings. [Revoke the share](./external-sharing.md#stop-sharing) to delete its readable copy and login.

### What encryption does SilentSuite use?

SilentSuite uses the [Etebase protocol](https://www.etebase.com/) with XChaCha20-Poly1305 for encryption and Argon2 for key derivation. See [How Encryption Works](./encryption-explained.md) for details.

### Can I reset my password?

No. Your encryption keys are derived from your password, and the server never has access to them. If you forget your password, your data cannot be recovered. Still signed in somewhere? Don't log out there, and first export your data under **Settings → Export**. Use a password manager.

### Are imports and exports also private?

Yes. Both happen entirely in your browser: `.ics` and `.vcf` files are parsed and encrypted (or decrypted and written out) locally, so the import and export tools do not send plaintext to the server. Your browser also encrypts [Markdown notes you import](./import-notes.md) and decrypts notes you export.

### Can SilentSuite back up my data automatically?

Automatic backups are experimental and off by default. They are not available yet on the hosted service. When available, they will require Premium. Self-hosted server operators can choose whether to offer them. The server saves encrypted copies to your own Nextcloud or another WebDAV server. You open a copy on your computer with your password, without a SilentSuite server. The server keeps a login to your cloud for this, and anyone who gets a backup file can try to guess your password. See [Automatic backups](./automatic-backups.md) before you turn it on.

You can also save a copy yourself at any time under **Settings → Export**. Those files are not encrypted.

## Apps & Devices

### How do I install the Android app?

Use the same channel for install and updates:

- **Google Play:** recommended if you installed from Play and want Play-managed updates.
- **F-Droid:** the [official F-Droid package](https://f-droid.org/packages/io.silentsuite.android). Release timing can differ from GitHub Releases.
- **Obtainium / Zapstore / GitHub Releases:** independent channels for open app-store installation, GitHub-managed updates, or direct APK downloads. In *Settings → Mobile app*, the QR code opens the [Android installation guide](https://docs.silentsuite.io/user-guide/apps/android), while the separate APK link opens the latest GitHub Release.

### How does the desktop Bridge work?

It runs a small CalDAV/CardDAV server bound to `localhost:37358`. Supported desktop clients such as Thunderbird, Calendar on macOS and Evolution connect to that local address. The Bridge encrypts and decrypts against your silentsuite.io or self-hosted account, so local DAV access does not require External sharing. The download link is in **Settings → Desktop bridge** in the web app; for installation, see [SilentSuite Bridge](./apps/dav-bridge.md).

### Will offline edits sync when I reconnect?

It depends on the change. The web app queues some edits, such as marking a contact as a favorite, in encrypted storage and retries them when you reconnect. You can create events in your SilentSuite calendars offline, and with an offline copy ready you can also create tasks and notes in existing lists and notebooks you can edit. New contacts need a connection. If the app reports that the save failed, try again when you are online. If the browser cannot store a change, for example because the disk is full, the change is not queued, and the web app says that it failed. Logging out deletes changes that have not synced yet, so **Log out** first says how many there are and offers to sync them. On the hosted service with "Keep me signed in on this device" off, closing the tab can lose them too, so the web app asks before you close or reload a tab while changes wait. No question appears in Safari on iPhone and iPad, in a tab you have not clicked or typed in since it loaded, or when the browser crashes or closes the tab itself.

For Notes in the web app, edits to a note that is already open queue this way and are sent when you reconnect, unless the note changed somewhere else in the meantime or you can no longer edit its notebook. On the hosted service with "Keep me signed in on this device" off, they can be lost if you close the tab before they are sent. Moving a note, saving one as a copy and deleting a notebook need a connection. See [Offline](./notes.md#offline) in the Notes guide.

To read your data after a reload without a connection, turn on the [offline copy](./apps/web.md#keep-an-offline-copy-experimental) (Experimental) first. Wait for the copy to finish saving before going offline.

### Why do I see a certificate mismatch when switching Android install channels?

Android only allows an app update when the installed app and the update APK are signed with the same certificate. Google Play uses Play App Signing, so the APK installed from Play can have a different certificate than the developer-signed package distributed through GitHub Releases, Zapstore, and official F-Droid.

SilentSuite's known Android signing certificate SHA-256 hashes are:

- **Google Play app signing certificate:** `2e10d9ef90276e755bddf086391d7e0c933589c6d36e4e43fae59a7babcb8a49`
- **Developer-signed release certificate for GitHub Releases, Zapstore, and official F-Droid builds:** `8035a4ff1511e2045c579c905d26e93af6009b239e741ef78542ae04e7a7ca79`

If you installed from Google Play, update through Google Play. GitHub Releases, Zapstore, and official F-Droid currently share the developer release certificate, so an update between those channels can install without a certificate mismatch. Stay on the channel you installed from if you want that store to keep managing updates. Switching between Google Play and a developer-signed channel may require uninstalling and reinstalling the app. A certificate mismatch warning in that situation is expected and does not by itself indicate a compromised build.

## Self-Hosting

### Can I run SilentSuite on my own server?

Yes. See the [Self-Hosting guide](/self-hosting/) for instructions. Self-hosting gives you full data sovereignty and all features unlocked with no subscription.

### What do I need to self-host?

A Linux server with Docker, 1 GB RAM minimum, a domain name, and a reverse proxy you control (Caddy, nginx, Traefik or Cloudflare Tunnel) for TLS. See [Requirements](/self-hosting/requirements) for full details.

### How can I support SilentSuite if I self-host?

The simplest way is to subscribe to yearly hosted Premium. You can keep using your own server. You can also make a one-time donation in Bitcoin, Lightning or Monero. Both are optional and don't change what your server can do. See [Support the project](https://silentsuite.io/support).

### Can one account use both a self-hosted server and the hosted service?

No. An account belongs to a single server, which you pick when you sign up. To move later, use the web app: on the old server, export each calendar, task list, and address book under **Settings → Export**, then import each file under **Settings → Import** on the new one.

If you import your contacts and turn on **Birthdays** on the new server, skip the old Birthdays calendar file. SilentSuite generates those events from contacts, so importing the file too can give you duplicate birthdays.

Before leaving the old server, [export your notebooks](./notes.md#export). Unzip the archive and [import the Markdown files](./import-notes.md) on the new server. Select **Restore SilentSuite export headers** to recover the original titles and dates.
