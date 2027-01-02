# Windows / Outlook

Sync SilentSuite with Microsoft Outlook through the [SilentSuite Bridge](./dav-bridge.md).

## Prerequisites

1. Classic Outlook for Windows. The new Outlook can't run this plugin.
2. The [SilentSuite Bridge](./dav-bridge.md) running on your PC.
3. From the Bridge dashboard at `http://localhost:37358/`: your DAV address, your account email and the **Bridge DAV password**. The dashboard shows that password once, right after you sign in. It is not your account password.

## Microsoft Outlook (with CalDav Synchronizer)

Outlook does not support CalDAV natively. The free, open-source [CalDav Synchronizer](https://github.com/aluxnimm/outlookcaldavsynchronizer) plugin adds full CalDAV/CardDAV support.

### Install the Plugin

1. Download the latest release from [GitHub](https://github.com/aluxnimm/outlookcaldavsynchronizer/releases).
2. Close Outlook.
3. Unzip the download and run `setup.exe`.
4. Re-open Outlook. You should see a **CalDav Synchronizer** tab in the ribbon.

### Add a Calendar Sync Profile

1. Click the **CalDav Synchronizer** tab in the Outlook ribbon.
2. Click **Synchronization Profiles**.
3. Click the **+** (Add) button and select **Generic CalDAV/CardDAV**.
4. Give the profile a name (e.g. "SilentSuite Calendar").
5. Under **Server Settings**, enter:
   - **DAV URL**: `http://localhost:37358/your@email.com/`
   - **Username**: your account email
   - **Password**: your Bridge DAV password
6. Click **Test or discover settings**. The plugin will find your calendars.
7. Create a new, empty Outlook calendar folder and select it. The plugin syncs both ways by default. If you pick your normal calendar, all its events go to SilentSuite, and the other way round.
8. Click **OK** to save.

### Add a Contacts Sync Profile

1. Open **Synchronization Profiles** again.
2. Click **+** and select **Generic CalDAV/CardDAV**.
3. Name it (e.g. "SilentSuite Contacts").
4. Enter the same server settings as above.
5. Click **Test or discover settings**.
6. Create a new, empty contacts folder and select it, for the same reason.
7. Click **OK**.

### Sync

Click **Synchronize now** in the CalDav Synchronizer ribbon tab, or wait for the automatic sync interval (default: 30 minutes). You can adjust the interval in each profile's settings.

By default the plugin syncs events from 60 days ago to 365 days ahead. To change that, open the profile, select **Show advanced settings** and edit **Use time range filter**.

## Running the Bridge at Startup

Start the Bridge with `--background`, as shown in the [DAV bridge guide](./dav-bridge.md#windows), so it keeps running after you close PowerShell. A bridge started without `--background` (or by double-clicking the `.exe`) stops when you close its window, and Outlook then reports that it cannot connect to the server.

To run the SilentSuite Bridge automatically on Windows startup, see the [DAV bridge guide](./dav-bridge.md#auto-start) for auto-start configuration.

## Troubleshooting

### Outlook CalDav Synchronizer not syncing

1. Open the **CalDav Synchronizer** tab and click **Status**.
2. Check for error messages in the sync log.
3. Make sure the bridge is running: open `http://localhost:37358/` in your browser. If the page can't be reached, start the Bridge with `--background`. If you downloaded the file yourself, run `.\silentsuite-bridge-windows-x86_64.exe --background` in the folder where it is.
4. Verify the DAV URL includes your email: `http://localhost:37358/your@email.com/`.

### Password rejected

Use your **Bridge DAV password**. Older setups still use your SilentSuite account password until you sign in to Bridge again or reset the DAV password. Test the connection in your DAV client.
