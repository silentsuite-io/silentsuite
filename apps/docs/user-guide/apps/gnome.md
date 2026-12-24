# GNOME Calendar & Contacts

GNOME Calendar and GNOME Contacts support CalDAV and CardDAV through GNOME Online Accounts. Connect them to SilentSuite through the [SilentSuite Bridge](./dav-bridge.md).

## Prerequisites

1. GNOME Desktop (any recent version).
2. [SilentSuite Bridge](./dav-bridge.md) installed and running on your machine.
3. Your account email and Bridge DAV password.

## Add CalDAV/CardDAV Account

GNOME uses a centralized account system. Adding one account enables both calendars and contacts.

1. Open **Settings** > **Online Accounts**.
2. Click **Calendar, Contacts and Files (WebDAV)**. Older GNOME versions call this **Other** or **CalDAV / CardDAV**.
3. Enter:
   - **Server Address**: `http://localhost:37358/your@email.com/`
   - **Username**: your account email
   - **Password**: your Bridge DAV password
4. Click **Sign In** (or **Connect**).

Your calendars and contacts will now appear in:
- **GNOME Calendar** for events
- **GNOME Contacts** for address books

For tasks, use [Evolution](./evolution.md#alternative-via-dav-bridge) or [Thunderbird](./thunderbird.md). The GNOME tasks app (Endeavour) showed no task lists on Ubuntu 26.04.

## Troubleshooting

### No calendars appear

1. Ensure the bridge is running: `http://localhost:37358/`
2. GNOME may take a moment to discover collections. Wait 30 seconds and refresh.
3. Try restarting `gnome-calendar`.

### No tray icon

The bridge downloads have no tray icon. Open `http://localhost:37358/` to check the status. If you run the bridge from source with the tray installed, install the [AppIndicator extension](https://extensions.gnome.org/extension/615/appindicator-support/) to see the icon on GNOME.
