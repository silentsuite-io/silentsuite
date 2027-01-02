# KDE Kontact

KDE's Kontact suite (KOrganizer, KAddressBook, KMail) has native Etebase support built into `kdepim-runtime`, allowing direct sync with `server.silentsuite.io` or your self-hosted server -- no DAV bridge required. On Debian, Ubuntu, Fedora and CentOS, use the [bridge](#alternative-via-dav-bridge) instead.

## Install

The EteSync resource is part of `kdepim-runtime` but requires `libetebase`. Install for your distribution:

### Arch Linux

```bash
# Ensure kdepim-runtime >= 20.12 and libetebase are installed
sudo pacman -S kdepim-runtime libetebase
```

### Debian, Ubuntu, Fedora and CentOS

Use the [SilentSuite Bridge](#alternative-via-dav-bridge). The Bridge works with both Free and Premium accounts. It also runs on newer releases such as Ubuntu 26.04.

### Other Distributions

If your distribution has no EteSync resource, use the Bridge.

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

On Debian, Ubuntu, Fedora and CentOS, or if the native resource is not available, use the [DAV bridge](./dav-bridge.md):

1. Set up the [SilentSuite Bridge](./dav-bridge.md).
2. In KOrganizer, add a **DAV groupware resource** and configure it manually.
3. Add two entries, one **CalDAV** and one **CardDAV**, each with the URL `http://localhost:37358/your@email.com/`. The address without your email finds nothing.
4. Use your SilentSuite email address and Bridge DAV password.

## Troubleshooting

### "EteSync Groupware Resource" not in the list

Your `kdepim-runtime` was built without EteSync. On Debian, Ubuntu, Fedora and CentOS, use the [bridge](#alternative-via-dav-bridge) instead. On Arch Linux, install the packages above and restart Kontact.

### Sync errors

Check the Akonadi console for detailed error messages:

```bash
akonadiconsole
```

Look for EteSync-related resources and their sync status.
