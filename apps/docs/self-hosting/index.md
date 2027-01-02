# Self-Hosting SilentSuite

Run the SilentSuite sync server on your own infrastructure. Your data stays on your hardware, fully end-to-end encrypted. No subscriptions, no third-party dependencies.

---

| Guide | Description |
|---|---|
| Home server apps (install these instead of the Quick Start) | [Umbrel](./umbrel.md), [CasaOS and ZimaOS](./casaos.md), [Dokploy](./dokploy.md), [YunoHost](./yunohost.md), [Synology, QNAP, OpenMediaVault and Portainer](./nas.md) |
| [Requirements](./requirements.md) | System requirements and prerequisites |
| [Quick Start](./quick-start.md) | Fastest path from zero to running |
| [Manual Setup](./manual-setup.md) | Why setup goes through the installer, and how to audit a release first |
| [Mutual TLS](./mtls.md) | Require client certificates for Android, the Bridge, and the self-hosted web app |
| [Configuration](./configuration.md) | Environment variables and configuration reference |
| [Updating](./updating.md) | Restart your pinned release or upgrade a standard Compose installation |
| [Backup & Restore](./backup-and-restore.md) | Protect your data with backups |
| [Admin Dashboard](./admin-dashboard.md) | Manage your instance from the browser |
| [Architecture](./architecture.md) | How the services fit together |
| [Troubleshooting](./troubleshooting.md) | Common issues and how to fix them |
| [Uninstalling](./uninstalling.md) | How to remove SilentSuite |

---

## How It Works

You run the SilentSuite sync server and a PostgreSQL database. That's it -- two containers. The installer can add the web app as a third if you want it on [your own domain](./quick-start.md#host-the-web-app-too).

With the standard installer, people sign up at [app.silentsuite.io](https://app.silentsuite.io) and enter your server URL in **Advanced Settings**. In the Android app they tap **Own server** and sign in. The home server apps in the table come with their own web app: open your own address there, app.silentsuite.io can't connect to them. All data syncs to your server, encrypted end-to-end.

You provide your own reverse proxy (Caddy, nginx, Traefik, Cloudflare Tunnel) to handle HTTPS.

## Why Self-Host?

- **Full data sovereignty** -- your data stays on your infrastructure, under your control.
- **No third-party dependencies** -- nothing phones home.
- **All features unlocked** -- every feature, no subscription required.
- **Minimal footprint** -- just 2 containers, ~200 MB RAM. The optional web app needs more.

## Support the Project

Self-hosting is free, with every feature. If you'd like to help fund development, you can subscribe to yearly Premium and keep using your own server, or make a one-time donation in Bitcoin, Lightning or Monero. See [Support the project](https://silentsuite.io/support).
