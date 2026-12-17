<div align="center">

<img src="./.github/assets/logo-shield.svg" alt="SilentSuite arrows mark" width="82" />

# SilentSuite

**Your day, private by design**

Open-source, end-to-end encrypted sync for your calendar, tasks, contacts and notes.

**Free to [self-host](#self-host)** · [Start a free hosted trial](https://app.silentsuite.io/signup) · [Compare plans](https://silentsuite.io/#pricing)

<a href="https://silentsuite.io"><img src="./.github/assets/readme-day.png" alt="A week in SilentSuite Calendar on a laptop alongside a list of Markdown notes on a phone" width="100%" /></a>

[Web app](https://app.silentsuite.io) · [Android](https://docs.silentsuite.io/user-guide/apps/android) · [Desktop Bridge](https://docs.silentsuite.io/user-guide/apps/dav-bridge) · [Latest release](https://github.com/silentsuite-io/silentsuite/releases/latest) · [Docs](https://docs.silentsuite.io)

</div>

## Everything you need for the day

<img src="./.github/assets/readme-tools.png" alt="A weekly calendar, a task list, a travel note and favorite contacts" width="100%" />

- **Calendar** · Plan your week and share a calendar with family.
- **Tasks** · Make a list on your laptop and check things off on Android.
- **[Notes](https://docs.silentsuite.io/user-guide/notes)** · Write in Markdown and organize notes in notebooks. Enable experimental Notes on the web or Android.
- **Contacts** · Keep your address book in sync with your phone.

## Your devices hold the keys

Your device encrypts each record before it syncs. Your other devices decrypt it locally. The hosted service can see account and billing records, IP addresses, storage usage and sync timing.

Use compatible Android apps or connect desktop clients through the local CalDAV/CardDAV Bridge. These apps can read the records you sync to them.

Experimental [External sharing](https://docs.silentsuite.io/user-guide/external-sharing) creates a readable server copy of each collection you connect. Availability sharing exposes busy times. Scheduling also exposes bookings.

SilentSuite is in public beta and has not completed an independent security audit. [Read the security model](https://silentsuite.io/security) · [Report a vulnerability](./SECURITY.md)

### Self-host

Install a published release with the installer:

```bash
curl -fsSL https://raw.githubusercontent.com/silentsuite-io/silentsuite/main/self-host/install.sh | bash
```

It verifies the release bundle and the server image, then writes `.env` (with the verified image digest) and `etebase-server.ini` before it starts anything. A plain clone has neither file, so `docker compose up` in `self-host/` will not start the stack on its own.

Next steps, including the reverse proxy: [Quick Start](https://docs.silentsuite.io/self-hosting/quick-start). Full guide: [Self-host SilentSuite](https://docs.silentsuite.io/self-hosting/)

## Contribute

[Good first issues](https://github.com/silentsuite-io/silentsuite/contribute) · [Contributing guide](./CONTRIBUTING.md) · [Translations](./TRANSLATING.md) · [Roadmap](./ROADMAP.md)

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

Built on [Etebase](https://www.etebase.com/) and the open-source work of [EteSync](https://www.etesync.com/).

## License

SilentSuite is a multi-license repository:

- **Server, web client, self-host, and documentation** ([`server/`](./server/), [`apps/web/`](./apps/web/), [`self-host/`](./self-host/), and the docs tree): [AGPL-3.0-only](./LICENSE).
- **Bridge** ([`bridge/`](./bridge/)): see [`bridge/LICENSE`](./bridge/LICENSE) (GNU AGPL v3 or later).
- **Android sync adapter** ([`android/`](./android/)): [GPL-3.0-only](./android/LICENSE), reflecting its Android/EteSync/DAVx5/bitfire lineage.
- A subtree may include a `LICENSE` statement of its own; see that file for the applicable terms for the subtree.

[Third-party logo notices](./apps/docs/app-logo-notices.md)
