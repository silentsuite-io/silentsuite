# GNOME Evolution

GNOME Evolution has native Etebase support, allowing you to sync your SilentSuite calendar, contacts, and tasks directly -- no DAV bridge required. On Debian and Ubuntu, we recommend the [SilentSuite Bridge](#alternative-via-dav-bridge).

Once configured in Evolution, your calendars and contacts also appear in **GNOME Calendar** and **GNOME Contacts**.

## Install the EteSync Module

The `evolution-etesync` module provides native Etebase support. Install it for your distribution:

### Arch Linux

With an AUR helper such as `yay`:

```bash
yay -S evolution-etesync
```

### Fedora 43 and 44

```bash
sudo dnf copr enable daftaupe/etesync-rs
sudo dnf install evolution-etesync
```

There is no package for newer Fedora releases or CentOS. Use the [SilentSuite Bridge](#alternative-via-dav-bridge) there.

### Debian / Ubuntu

Use the [SilentSuite Bridge](#alternative-via-dav-bridge). The Bridge works with both Free and Premium accounts. It also runs on newer releases such as Ubuntu 26.04.

On **Ubuntu 24.04** only, you can also install the native Evolution module from the [EteSync PPA](https://launchpad.net/~silentetefan/+archive/ubuntu/etesync).

::: warning Third-party packages
An independent user runs this PPA. SilentSuite does not maintain or check these packages.
:::

```bash
sudo add-apt-repository ppa:silentetefan/etesync
sudo apt update
sudo apt install evolution-etesync
```

### Other Distributions

If your distribution has no package, use the [SilentSuite Bridge](#alternative-via-dav-bridge).

## Set Up

1. Open **Evolution**.
2. Click the arrow next to **New** in the toolbar > **Collection Account**.
3. Enter your **username** (email address).
4. Tick **"Look up for an EteSync account"**.
5. Click **Next**.
6. Enter your **SilentSuite account password**.
7. For self-hosted servers: click **Advanced Options** and enter your server URL (e.g. `https://sync.your-domain.com`). For the hosted service, enter `https://server.silentsuite.io`.
8. Click **Next** > **Finish**.

Your calendars, contacts, and task lists will appear in Evolution.

## GNOME Calendar & Contacts

After setting up Evolution, your SilentSuite calendars and contacts automatically appear in:

- **GNOME Calendar** -- all your encrypted calendars show up with events.
- **GNOME Contacts** -- all your encrypted contacts are accessible.

No additional configuration is needed for these apps.

For tasks, use Evolution. The GNOME tasks app Endeavour (formerly GNOME To Do) does not show task lists from an account added in Evolution.

## Alternative: Via DAV Bridge

On Debian and Ubuntu, or if the native module is not available for your distribution, use the [DAV bridge](./dav-bridge.md):

1. Set up the [SilentSuite Bridge](./dav-bridge.md).
2. In Evolution: **New** > **Collection Account**.
3. Enter your username.
4. Click **Advanced Options** > set server to `http://localhost:37358/`.
5. Tick **"Look up for a CalDAV/CardDAV server"**, untick other options.
6. Click **Look Up** and enter your Bridge DAV password.
7. Click **Next**, then **Finish**.

To see new names and colors, refresh the account’s calendar and task lists. Evolution may keep its own color if none was set in SilentSuite when you subscribed, and name or color changes made in Evolution stay local.

## Troubleshooting

### Module not found

If the "EteSync account" option doesn't appear, the `evolution-etesync` package may not be installed correctly. On Debian and Ubuntu, use the [bridge](#alternative-via-dav-bridge) instead. On other distributions, verify:

```bash
# Check for the module
ls /usr/lib*/evolution/modules/ | grep etesync
```

### Authentication fails

Use your SilentSuite account email for either setup. For the native EteSync module, enter your **SilentSuite account password**. For CalDAV or CardDAV through Bridge, enter your **Bridge DAV password**.
