<div align="center">

<img src="./.github/assets/logo-shield.svg" alt="SilentSuite arrows mark" width="82" />

# SilentSuite

**Your day, private by design**

Sync your calendar, tasks, contacts and notes with end-to-end encryption by default.

[![Release](https://img.shields.io/github/v/release/silentsuite-io/silentsuite?logo=github&label=release)](https://github.com/silentsuite-io/silentsuite/releases/latest)
[![License: AGPL-3.0](https://img.shields.io/badge/License-AGPL--3.0-0A1018.svg)](./LICENSE)
[![Stars](https://img.shields.io/github/stars/silentsuite-io/silentsuite?style=flat&logo=github)](https://github.com/silentsuite-io/silentsuite/stargazers)

[**Open the web app**](https://app.silentsuite.io) · [Android](https://docs.silentsuite.io/user-guide/apps/android) · [Desktop Bridge](https://docs.silentsuite.io/user-guide/apps/dav-bridge) · [Self-host](#self-host) · [Documentation](https://docs.silentsuite.io)

<a href="https://silentsuite.io">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./.github/assets/product-showcase-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="./.github/assets/product-showcase-light.png" />
    <img src="./.github/assets/product-showcase-light.png" alt="SilentSuite calendar on a laptop and phone" width="100%" />
  </picture>
</a>

[Website](https://silentsuite.io) · [Latest release](https://github.com/silentsuite-io/silentsuite/releases/latest) · [Security model](https://silentsuite.io/security) · [Contribute](#help-test-and-contribute)

</div>

## Use the apps you like

Plan a trip on your laptop. Check the departure time in your phone’s calendar, find your host in Contacts and tick off your packing list on the train.

| Where | What you can do |
| --- | --- |
| **Web** | Manage calendars, tasks and address books in your browser. Import existing data or export a copy. |
| **Android** | Sync with compatible calendar, contacts and task apps. Apps with permission can read those local copies. |
| **Desktop** | Connect Thunderbird, Apple Calendar and other CalDAV or CardDAV clients through the local Bridge. |
| **[Notes](https://docs.silentsuite.io/user-guide/notes)** | Write Markdown notes on the web and Android. Notes is experimental and off by default. |

SilentSuite is in public beta. A native iOS app is planned. EteSync for iOS is incompatible with SilentSuite. Push notifications and OAuth-based Google or iCloud imports are also unavailable in this beta. See the [roadmap](./ROADMAP.md) for what’s next.

## Your devices hold the keys

A train ticket and a reminder to pause deliveries can reveal when your home is empty. A note about a spare key can reveal how to get in.

Your device encrypts each record before uploading it. The sync server passes the encrypted copy to your other devices, which decrypt it locally.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./.github/assets/encryption-flow-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="./.github/assets/encryption-flow-light.png" />
  <img src="./.github/assets/encryption-flow-light.png" alt="Readable calendar, task, and contact data is encrypted before reaching the server and decrypted on another trusted device" width="100%" />
</picture>

**What the hosted service sees.** Account and billing records, IP addresses, storage usage and sync timing are visible to the service. By default, the contents of your events, tasks, contacts and notes stay encrypted.

**What changes when you share.** Inviting another SilentSuite user to a notebook keeps the notes end-to-end encrypted. Experimental [External sharing](https://docs.silentsuite.io/user-guide/external-sharing) gives the server a readable copy of each collection you connect to an outside app. Availability sharing exposes combined busy times. Scheduling also exposes bookings.

<details>
<summary><strong>Protocol, Bridge and security limits</strong></summary>

SilentSuite builds on [Etebase](https://www.etebase.com/) and the open-source work of EteSync. Its cryptographic building blocks include XChaCha20-Poly1305, Argon2id and libsodium.

The Bridge decrypts records on your computer. By default it serves plaintext DAV only on `localhost`. You can opt into a [private-network listener](https://docs.silentsuite.io/user-guide/apps/dav-bridge). Notes are unavailable through the Bridge.

</details>

SilentSuite has not yet completed an independent third-party security audit. Read the [security model](https://silentsuite.io/security) and [disclosure policy](./SECURITY.md).

## Get started

### Hosted service

[Create an account](https://app.silentsuite.io/signup) to use SilentSuite’s hosted server. Check [current plans](https://silentsuite.io/#pricing) for pricing and billing terms. You can also [run your own server](#self-host) for free.

### Android and desktop Bridge

- **Android** · [Google Play](https://play.google.com/store/apps/details?id=io.silentsuite.android) · [F-Droid](https://f-droid.org/packages/io.silentsuite.android) · [Other installation options](https://docs.silentsuite.io/user-guide/apps/android), including Obtainium, Zapstore and the signed APK.
- **Desktop** · [Download the Bridge](https://github.com/silentsuite-io/silentsuite/releases/latest) and follow the [setup guide](https://docs.silentsuite.io/user-guide/apps/dav-bridge).

### Self-host

Install a published release with the installer:

```bash
curl -fsSL https://raw.githubusercontent.com/silentsuite-io/silentsuite/main/self-host/install.sh | bash
```

It verifies the release bundle and the server image, then writes `.env` (with the verified image digest) and `etebase-server.ini` before it starts anything. A plain clone has neither file, so `docker compose up` in `self-host/` will not start the stack on its own.

Next steps, including the reverse proxy: [Quick Start](https://docs.silentsuite.io/self-hosting/quick-start). Full guide: [Self-host SilentSuite](https://docs.silentsuite.io/self-hosting/)

## Help test and contribute

Useful contributions include:

- Android testing across device models and Android versions
- Bridge compatibility reports for Thunderbird, Apple Calendar, Evolution, GNOME Calendar, and other DAV clients
- Fresh-server self-hosting verification
- Translation proposals reviewed by fluent human speakers
- Documentation and privacy-claim review

Browse the open [good first issues](https://github.com/silentsuite-io/silentsuite/issues?q=is%3Aissue%20is%3Aopen%20label%3A%22good%20first%20issue%22), read the [contributing guide](./CONTRIBUTING.md), or open a [GitHub issue](https://github.com/silentsuite-io/silentsuite/issues).

Do not include passwords, recovery material, private calendar/contact data, or other secrets in reports. Send security disclosures to <security@silentsuite.io> rather than opening a public issue. See the [security policy](./SECURITY.md).

### Contributors

Thanks to everyone helping build SilentSuite, from code and translations to testing and documentation.

<a href="https://github.com/silentsuite-io/silentsuite/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=silentsuite-io/silentsuite" alt="GitHub contributors to SilentSuite" />
</a>

[Meet the code contributors](https://github.com/silentsuite-io/silentsuite/graphs/contributors) · [Find a way to contribute](./CONTRIBUTING.md)

<details>
<summary><strong>Community and integrations</strong></summary>

Featured on [PrivacyTools.io](https://privacytools.io/app/silentsuite) and [AlternativeTo](https://alternativeto.net/software/silentsuite/). Listed in [F-Droid](https://f-droid.org/packages/io.silentsuite.android/), [android-foss](https://github.com/offa/android-foss#-synchronisation), [Awesome Android Apps](https://github.com/fiedri/awesome-android-apps/blob/main/content/ALL_APPS.md) and [IzzyOnDroid's calendar and contact sync list](https://android.izzysoft.de/applists/category/named/office_calendar_sync?lang=en). Works with [Tasks.org](https://github.com/tasks/tasks/blob/main/CHANGELOG.md) and [KashCal](https://github.com/KashCal/KashCal#device-calendar).

### Stargazers

If SilentSuite is useful to you, a star helps others discover the project.

<a href="https://www.star-history.com/#silentsuite-io/silentsuite&Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=silentsuite-io/silentsuite&amp;type=Date&amp;theme=dark" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=silentsuite-io/silentsuite&amp;type=Date" />
    <img src="https://api.star-history.com/svg?repos=silentsuite-io/silentsuite&amp;type=Date" alt="SilentSuite GitHub stars over time" width="100%" />
  </picture>
</a>

[See everyone who starred SilentSuite](https://github.com/silentsuite-io/silentsuite/stargazers)

</details>

## Documentation

- [User guide](https://docs.silentsuite.io/user-guide/)
- [Self-hosting](https://docs.silentsuite.io/self-hosting/)
- [Roadmap](./ROADMAP.md)
- [Contributing](./CONTRIBUTING.md)
- [Translating SilentSuite](./TRANSLATING.md)
- [Security model](https://silentsuite.io/security)
- [Hosted documentation](https://docs.silentsuite.io)

<details>
<summary><strong>Developer information</strong></summary>

### Run locally

```bash
git clone https://github.com/silentsuite-io/silentsuite.git
cd silentsuite
pnpm install
pnpm dev
```

The Etebase sync server, CalDAV/CardDAV Bridge, and Android adapter have separate setup requirements. See the [Development Setup guide](./apps/docs/contributing/dev-setup.md) for the complete development environment.

### Repository map

| Path | Purpose |
|---|---|
| [`apps/web/`](./apps/web/) | Hosted web client |
| [`apps/docs/`](./apps/docs/) | Documentation site |
| [`packages/`](./packages/) | Shared TypeScript packages |
| [`server/`](./server/) | Etebase sync server |
| [`bridge/`](./bridge/) | Local CalDAV/CardDAV Bridge |
| [`android/`](./android/) | Android sync adapter |
| [`self-host/`](./self-host/) | Docker self-hosting setup |
| [`docs/`](./docs/) | Project documentation |

The marketing site and hosted billing/accounts API live separately and have no cryptographic responsibilities.

</details>

## License

SilentSuite is a multi-license repository:

- **Server, web client, self-host, and documentation** ([`server/`](./server/), [`apps/web/`](./apps/web/), [`self-host/`](./self-host/), and the docs tree): [AGPL-3.0-only](./LICENSE).
- **Bridge** ([`bridge/`](./bridge/)): see [`bridge/LICENSE`](./bridge/LICENSE) (GNU AGPL v3 or later).
- **Android sync adapter** ([`android/`](./android/)): [GPL-3.0-only](./android/LICENSE), reflecting its Android/EteSync/DAVx5/bitfire lineage.
- A subtree may include a `LICENSE` statement of its own; see that file for the applicable terms for the subtree.

[Third-party logo notices](./apps/docs/app-logo-notices.md)

> [!NOTE]
> SilentSuite has moved from the `silent-suite` personal account to the **silentsuite-io** organization: [github.com/silentsuite-io/silentsuite](https://github.com/silentsuite-io/silentsuite). Old links and clones redirect automatically.
