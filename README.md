<div align="center">

<img src="./.github/assets/logo-shield.svg" alt="SilentSuite arrows mark" width="82" />

# SilentSuite

**Your day, private by design**

Keep your calendar, tasks, contacts and notes in sync with end-to-end encryption.

[**Create a free account**](https://app.silentsuite.io/signup) · [**Self-host for free**](#self-host) · [Documentation](https://docs.silentsuite.io)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./.github/assets/day-dark.png" />
  <img src="./.github/assets/day-light.png" alt="SilentSuite showing the same week on a laptop and the daily agenda on a phone" width="100%" />
</picture>

</div>

SilentSuite is an open-source organizer for the web and Android. You can keep using familiar calendar and contacts apps, choose where your data lives and export a copy whenever you need it.

## One account for your day

<picture>
  <source media="(max-width: 720px) and (prefers-color-scheme: dark)" srcset="./.github/assets/tools-mobile-dark.png" />
  <source media="(max-width: 720px)" srcset="./.github/assets/tools-mobile-light.png" />
  <source media="(prefers-color-scheme: dark)" srcset="./.github/assets/tools-dark.png" />
  <img src="./.github/assets/tools-light.png" alt="Calendar with week and month views, tasks that sync to your phone, Markdown notes and favorite contacts" width="100%" />
</picture>

### Features

- **Share a calendar or list.** Invite someone to your family calendar or shopping list while keeping your other collections private.
- **Plan across time zones.** Set an event’s time zone and add a reminder before it starts.
- **Search contacts offline.** Find someone by name, phone number, email or organization.
- **Bring your own data.** Import calendars from ICS files and contacts from vCards.

## Get started

[Create a free hosted account](https://app.silentsuite.io/signup), or [self-host](#self-host) for free with every feature unlocked. Both use the same open protocol.

| Hosted plan | Price | What you get |
| --- | --- | --- |
| **Free** | €0, no card and no time limit | One calendar, one address book, one task list and one notebook with up to 10 notes. You can use the Desktop Bridge and accept one encrypted share. |
| **Premium** | €36 a year | More collections and notes, encrypted sharing with others, External sharing, connected calendars and the Birthdays calendar. |

€36 a year is the Early Adopter price. The future Standard price is €48 a year. Card payments renew each year until you cancel. New accounts can request a full refund within 14 days of their first payment. [Compare plans](https://silentsuite.io/#pricing)

| Platform | How to connect |
| --- | --- |
| [Web](https://app.silentsuite.io) | Sign in from a browser. Import calendars and contacts from ICS and vCard files. |
| [Android](https://docs.silentsuite.io/user-guide/apps/android) | Install from [Google Play](https://play.google.com/store/apps/details?id=io.silentsuite.android), [F-Droid](https://f-droid.org/packages/io.silentsuite.android/) or a signed APK. Choose which calendars, address books and task lists to sync. |
| [Desktop Bridge](https://docs.silentsuite.io/user-guide/apps/dav-bridge) | Connect Thunderbird, Apple Calendar and other CalDAV or CardDAV clients through the local Bridge. The Bridge works on both Free and Premium. |

Find the signed Android APK, desktop downloads and checksums in the [latest release](https://github.com/silentsuite-io/silentsuite/releases/latest).

### Self-host

Install a published release with the installer:

```bash
curl -fsSL https://raw.githubusercontent.com/silentsuite-io/silentsuite/main/self-host/install.sh | bash
```

It verifies the release bundle and the server image, then writes `.env` (with the verified image digest) and `etebase-server.ini` before it starts anything. A plain clone has neither file, so `docker compose up` in `self-host/` will not start the stack on its own.

Next steps, including the reverse proxy: [Quick Start](https://docs.silentsuite.io/self-hosting/quick-start). Full guide: [Self-host SilentSuite](https://docs.silentsuite.io/self-hosting/)

## What stays private

Your device encrypts each record before uploading it. Your other devices use your keys to read it. By default, the sync server sees an encrypted record where you see a name, appointment or note.

- **Hosted accounts.** The service can see account and billing records, IP addresses, storage usage and sync timing.
- **Local apps.** The Bridge decrypts records on your computer. Android apps with permission can read the local copies you sync.
- **[External sharing](https://docs.silentsuite.io/user-guide/external-sharing).** This optional feature creates a readable server copy of each collection you connect to an outside app. Availability sharing exposes busy times. Scheduling also exposes bookings.

SilentSuite is in public beta and has not completed an independent security audit. Read the [security model](https://silentsuite.io/security) or [report a vulnerability privately](./SECURITY.md).

## Project history

Tom Hacohen built [EteSync for Android](https://blog.etesync.com/first-release-and-future-plans/) on DAVdroid, now DAVx⁵, to sync contacts and calendars with end-to-end encryption. The EteSync team later made its sync technology available to other developers as [Etebase](https://blog.etesync.com/introducing-etebase-an-end-to-end-encrypted-sdk-and-backend/).

SilentSuite began in March 2026 as an independent fork of the [Etebase server](./server/ChangeLog.md), [EteSync Android app](./android/NOTICE) and [EteSync DAV bridge](./bridge/LICENSE).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./.github/assets/history-dark.svg" />
  <img src="./.github/assets/history-light.svg" width="480" alt="DAVdroid began in 2013. EteSync launched in 2017 and introduced Etebase in 2020. In 2026 SilentSuite forked in March, entered public beta in May, added encrypted sharing controls in June and made Notes available by default on the web in December." />
</picture>

<details>
<summary>Timeline and sources</summary>

- **September 2013** · The Android code traces back to a commit shared by [DAVdroid](https://github.com/bitfireAT/davx5-ose/commit/f92a3d77b5dcedd96a1f449b8104210e21f927ec) and [EteSync](https://github.com/etesync/android/commit/f92a3d77b5dcedd96a1f449b8104210e21f927ec).
- **2017** · Hacohen [adapted DAVdroid](https://github.com/etesync/android/commit/8b5f87c2d4f44463c55451590b1ccff9b4ceb4e6) and announced the [first Android release](https://blog.etesync.com/first-release-and-future-plans/) in February. A [desktop beta](https://blog.etesync.com/development-status-may-2017/) followed in June and a [web app](https://blog.etesync.com/announcing-the-etesync-progressive-web-app/) in December.
- **2020** · The team released [EteSync 2.0](https://blog.etesync.com/etesync-2-0-is-now-released/) in October and [introduced Etebase](https://blog.etesync.com/introducing-etebase-an-end-to-end-encrypted-sdk-and-backend/) in November.
- **March 2026** · The [first SilentSuite commit](https://github.com/silentsuite-io/silentsuite/commit/56a69903610eacf85b87cc0b367f6d1e78de1b6d) includes the [fork of Etebase Server 0.14.2](./server/ChangeLog.md).
- **May 2026** · SilentSuite released its [first public beta](https://github.com/silentsuite-io/silentsuite/releases/tag/v0.1.0-beta) on May 3.
- **June 2026** · [SilentSuite 0.3.0-beta](https://github.com/silentsuite-io/silentsuite/releases/tag/v0.3.0-beta) added controls for encrypted sharing.
- **December 2026** · EteSync continued development with [DAV 0.37.0](https://github.com/etesync/etesync-dav/releases/tag/v0.37.0), [Android 2.8.1](https://github.com/etesync/android/commit/39f38901bed24a010dda76323e1c33f8a393f113) and [Etebase Server 0.15.4](https://github.com/etesync/server/commit/e460783766d13bdf892e82bef90c0ae6a0fb23e6). [SilentSuite 0.6.0-beta](https://github.com/silentsuite-io/silentsuite/releases/tag/v0.6.0-beta) made Notes available by default on the web and introduced a free hosted plan.

</details>

## Contribute

Start with the [contributing guide](./CONTRIBUTING.md) and [good first issues](https://github.com/silentsuite-io/silentsuite/contribute). Testing a calendar client, improving a [translation](./TRANSLATING.md) or correcting a setup guide helps other people get started.

Thanks to everyone who has contributed to SilentSuite and to the [Etebase](https://www.etebase.com/) and [EteSync](https://www.etesync.com/) projects it builds on.

<a href="https://github.com/silentsuite-io/silentsuite/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=silentsuite-io/silentsuite" alt="GitHub contributors to SilentSuite" />
</a>

## GitHub stars

<a href="https://www.star-history.com/#silentsuite-io/silentsuite&Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=silentsuite-io/silentsuite&amp;type=Date&amp;theme=dark" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=silentsuite-io/silentsuite&amp;type=Date" />
    <img src="https://api.star-history.com/svg?repos=silentsuite-io/silentsuite&amp;type=Date" alt="SilentSuite GitHub stars over time" width="100%" />
  </picture>
</a>

## License

SilentSuite is a multi-license repository:

- **Server, web client, self-host, and documentation** ([`server/`](./server/), [`apps/web/`](./apps/web/), [`self-host/`](./self-host/), and the docs tree): [AGPL-3.0-only](./LICENSE).
- **Bridge** ([`bridge/`](./bridge/)): see [`bridge/LICENSE`](./bridge/LICENSE) (GNU AGPL v3 or later).
- **Android sync adapter** ([`android/`](./android/)): [GPL-3.0-only](./android/LICENSE), reflecting its Android/EteSync/DAVx5/bitfire lineage.
- A subtree may include a `LICENSE` statement of its own; see that file for the applicable terms for the subtree.

[Third-party logo notices](./apps/docs/app-logo-notices.md)
