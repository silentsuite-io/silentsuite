# KDE Kontact

KDE's Kontact suite (KOrganizer, KAddressBook, KMail) has native Etebase support built into `kdepim-runtime`, allowing direct sync with `server.silentsuite.io` or your self-hosted server -- no DAV bridge required. On Debian and Ubuntu, use the [bridge](#alternative-via-dav-bridge) instead.

## Install

The EteSync resource is part of `kdepim-runtime` but requires `libetebase`. Install for your distribution:

### Arch Linux

```bash
# Ensure kdepim-runtime >= 20.12 and libetebase are installed
sudo pacman -S kdepim-runtime libetebase
```

### Fedora / CentOS

```bash
sudo dnf copr enable daftaupe/etesync-rs
sudo dnf install kdepim-runtime-etesync
```

### Debian / Ubuntu

Use the [SilentSuite Bridge](#alternative-via-dav-bridge). SilentSuite maintains it, and it also works on newer releases such as Ubuntu 26.04. On the hosted service it needs Premium.

::: warning Outdated packages
A volunteer's OBS repository, `home:fawz:libetebase`, offers `kdepim-runtime-etesync` for Ubuntu 24.04 and earlier. It ships libetebase 0.5.3, which lacks the security fixes in libetebase 0.6.0. SilentSuite does not maintain these packages.
:::

To use the native resource anyway, add that repository and install:

```bash
sudo apt install kdepim-runtime-etesync
```

Check the [EteSync downloads page](https://www.etesync.com/downloads/) for the latest package links.

### Other Distributions

See the [EteSync KDE guide](https://www.etesync.com/guides/kde/) and the [developer blog](https://www.thejollyblog.tech/posts/KDE/etesync-v2-kontact) for build-from-source instructions.

## Set Up

1. Open **Kontact** and go to the **Calendar** view (KOrganizer).
2. Right-click the calendar list > **Add Calendar**.
3. Select **"EteSync Groupware Resource"** from the list.
4. Enter your **username** (email) and **password**.
5. Click **Next**.
6. Enter your **encryption password** (this is the same as your account password).
7. For self-hosted servers: tick **Advanced Settings** and enter your server URL (e.g. `https://sync.your-domain.com`). For the hosted service, enter `https://server.silentsuite.io`.
8. Click **Finish**.

Your calendars, contacts, and task lists will appear in KOrganizer, KAddressBook, and across all KDE PIM apps.

## What Syncs

| KDE App | SilentSuite Data |
|---|---|
| **KOrganizer** | Calendar events |
| **KAddressBook** | Contacts |
| **KOrganizer** (Tasks view) | Tasks |

## Alternative: Via DAV Bridge

On Debian and Ubuntu, or if the native resource is not available, use the [DAV bridge](./dav-bridge.md):

1. Set up the [SilentSuite Bridge](./dav-bridge.md).
2. In KOrganizer, add a **DAV groupware resource** and configure it manually.
3. Add two entries, one **CalDAV** and one **CardDAV**, each with the URL `http://localhost:37358/your@email.com/`. The address without your email finds nothing.
4. Use your SilentSuite email address and Bridge DAV password.

## Troubleshooting

### "EteSync Groupware Resource" not in the list

The `kdepim-runtime-etesync` package (or equivalent) is not installed. On Debian and Ubuntu, use the [bridge](#alternative-via-dav-bridge) instead. On other distributions, install it following the instructions above and restart Kontact.

### Sync errors

Check the Akonadi console for detailed error messages:

```bash
akonadiconsole
```

Look for EteSync-related resources and their sync status.
