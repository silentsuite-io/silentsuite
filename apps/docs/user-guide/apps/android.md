# SilentSuite for Android

SilentSuite has its own Android app for end-to-end encrypted sync of your calendar, contacts, tasks and notes. It's a maintained fork of the EteSync Android app, pre-configured to work with SilentSuite.

## What You Get

You can read and change everything in the app itself. It can also sync with Android's own calendar, contacts and task apps. Calendar apps that use Android's system calendar, such as Etar, Fossify Calendar, and KashCal, can display and edit your SilentSuite events.

## Android installation {#install}

Since v0.5.16-beta the app requires **Android 10 (API 29) or newer**. Devices
running Android 9 or older can stay on **v0.5.15-beta**, the last release that
supports them, but cannot install later updates. This does not disable an existing
installation, and the older release is not promised further fixes.

Choose the install channel you want to keep using for updates. Google Play is
the simplest option for most people. F-Droid, Obtainium, Zapstore, and direct
APK downloads keep independent distribution paths available.

<div class="android-channel-grid">
  <a class="android-channel-button" href="https://play.google.com/store/apps/details?id=io.silentsuite.android" target="_blank" rel="noopener noreferrer">
    <span class="android-channel-logo"><img src="/channel-icons/google-play.svg" alt="" aria-hidden="true"></span>
    <span class="android-channel-copy"><strong>Google Play</strong><small>Play-managed install and updates</small></span>
  </a>
  <a class="android-channel-button" href="obtainium://add/https://github.com/silentsuite-io/silentsuite">
    <span class="android-channel-logo"><img src="/channel-icons/obtainium.svg" alt="" aria-hidden="true"></span>
    <span class="android-channel-copy"><strong>Add to Obtainium</strong><small>Track signed GitHub releases</small></span>
  </a>
  <a class="android-channel-button" href="https://zapstore.dev/apps/io.silentsuite.android" target="_blank" rel="noopener noreferrer">
    <span class="android-channel-logo"><img src="/channel-icons/zapstore.png" alt="" aria-hidden="true"></span>
    <span class="android-channel-copy"><strong>Zapstore</strong><small>Independent app-store updates</small></span>
  </a>
  <a class="android-channel-button" href="https://f-droid.org/packages/io.silentsuite.android" target="_blank" rel="noopener noreferrer">
    <span class="android-channel-logo"><img src="/channel-icons/fdroid.png" alt="" aria-hidden="true"></span>
    <span class="android-channel-copy"><strong>F-Droid</strong><small>Official F-Droid repository</small></span>
  </a>
  <a class="android-channel-button" href="orionstore://app/silentsuite">
    <span class="android-channel-logo"><img src="/channel-icons/orion.png" alt="" aria-hidden="true"></span>
    <span class="android-channel-copy"><strong>Orion Store</strong><small>Third-party community store</small></span>
  </a>
</div>

<div class="android-channel-secondary">
  <span>Prefer a signed APK?</span>
  <a class="android-channel-secondary-link" href="https://github.com/silentsuite-io/silentsuite/releases/latest" target="_blank" rel="noopener noreferrer">
    <span class="android-channel-logo"><img src="/channel-icons/github.svg" alt="" aria-hidden="true"></span>
    <strong>Direct signed APK</strong>
  </a>
</div>

### Option 1: Google Play

[Download SilentSuite from Google Play](https://play.google.com/store/apps/details?id=io.silentsuite.android) if you want Play-managed installation and updates. If you installed SilentSuite from Google Play, keep updating it from Google Play.

### Option 2: Obtainium

[Obtainium](https://github.com/ImranR98/Obtainium) is an open-source Android app that installs and auto-updates apps directly from GitHub releases -- no Google Play, no tracking, no account needed.

1. Install Obtainium from [GitHub Releases](https://github.com/ImranR98/Obtainium/releases) or [F-Droid](https://f-droid.org/packages/dev.imranr.obtainium.fdroid/).
2. Tap [Add SilentSuite to Obtainium](obtainium://add/https://github.com/silentsuite-io/silentsuite), or open Obtainium, tap **Add App**, and paste this URL:
   ```
   https://github.com/silentsuite-io/silentsuite
   ```
3. Obtainium will detect the latest SilentSuite release and install the APK. It will notify you whenever a new release is published.

### Option 3: Zapstore

[Download SilentSuite from Zapstore](https://zapstore.dev/apps/io.silentsuite.android) if you prefer an open app store that installs the signed APK and manages updates outside Google Play. Release timing can differ from GitHub Releases, so check the version shown before installing.

### Option 4: Direct APK download

Grab the latest APK directly from GitHub Releases:

- [github.com/silentsuite-io/silentsuite/releases/latest](https://github.com/silentsuite-io/silentsuite/releases/latest)

Look for the asset named `silentsuite-android-vX.Y.Z-beta.apk` and install it. You'll need to allow installation from unknown sources the first time.

### Other community stores

SilentSuite is also indexed by the independent, open-source [Orion Store](https://github.com/RookieEnough/Orion-Store). Orion currently retrieves the developer-signed APK from SilentSuite's GitHub Releases. Install Orion separately, then [open SilentSuite in Orion](orionstore://app/silentsuite).

Orion is a third-party distribution client and is not operated by SilentSuite. Before installing, confirm that Orion shows the expected SilentSuite version and GitHub release source.

### F-Droid

[Download SilentSuite from F-Droid](https://f-droid.org/packages/io.silentsuite.android) if you want the official F-Droid repository. F-Droid builds this package from the public source and signs it with the developer release certificate. Release timing can differ from GitHub Releases, so check the version shown before installing.

### Certificate hashes and channel switching

Android only allows an app update when the installed app and the update APK are signed with the same certificate. Google Play uses Play App Signing, so the APK installed from Play can have a different certificate than the developer-signed package distributed through GitHub Releases, Zapstore, Orion Store, and official F-Droid.

SilentSuite's known Android signing certificate SHA-256 hashes are:

- **Google Play app signing certificate:** `2e10d9ef90276e755bddf086391d7e0c933589c6d36e4e43fae59a7babcb8a49`
- **Developer-signed release certificate for GitHub Releases, Zapstore, Orion Store, and official F-Droid builds:** `8035a4ff1511e2045c579c905d26e93af6009b239e741ef78542ae04e7a7ca79`

If you installed from Google Play, update through Google Play. GitHub Releases, Zapstore, Orion Store, and official F-Droid currently share the developer release certificate, so an update between those channels can install without a certificate mismatch. Stay on the channel you installed from if you want that store to keep managing updates. Switching between Google Play and a developer-signed channel may require uninstalling and reinstalling the app. A certificate mismatch warning in that situation is expected and does not by itself indicate a compromised build.

::: tip
The SilentSuite Android app is a fork of the [EteSync Android app](https://github.com/etesync/android) with SilentSuite branding and `server.silentsuite.io` pre-configured as the default server. If you prefer, the original EteSync app from [Google Play](https://play.google.com/store/apps/details?id=com.etesync.syncadapter) or [F-Droid](https://f-droid.org/packages/com.etesync.syncadapter/) also works -- just enter the server URL manually.
:::

## Set Up

1. Open the **SilentSuite** app.
2. Enter your email and password, or tap **Sign up** to create an account in your browser.

For a self-hosted server, tap **Own server**, enter its URL (e.g. `https://sync.your-domain.com`) and tap **Continue**. Then sign in. The app also works with a server that asks for a client certificate or uses your own certificate authority; Android asks you before it trusts one it does not know.

If you see **Welcome to SilentSuite**, choose where to view and edit your data on this phone.

- **Use the recommended setup** syncs calendars, contacts and tasks with your phone's apps.
  Notes stay in SilentSuite, and so do tasks if this phone has no
  [task app](#choosing-a-task-app); you can switch them later in **Settings → Sync**.
  Then grant the requested permissions. Other apps with permission can also read
  these copies. Tap **How it works** to read more first.
- **Choose yourself** shows contacts, calendar and tasks separately. Pick
  **SilentSuite** for each to keep everything in SilentSuite on this phone.
  You can still sync across devices without granting calendar or contacts access.

For anything you sync with your phone's apps, view, add, change and delete it
there. When you add something, choose a SilentSuite calendar, address book or
task list. SilentSuite does not sync what you save elsewhere. To get another
calendar, address book or task list, open that page in SilentSuite and tap
**Add calendar**, **Add address book** or **Add task list**.

You can change these choices later in **Settings → Sync**.

## In the app

Open the menu at the top left to switch between Calendar, Tasks, Contacts and Notes, or to open **Settings**. This works with a hosted account and with your own server.

After an update from 0.6.1 or earlier you see **SilentSuite has a new home**. Tap **Open** to continue. A hosted account may ask for your password once. Your sync settings and unsynced changes stay.

### Offline copy

The app keeps an encrypted offline copy, so it also opens without a connection. Once the copy is ready, you can create and edit events, tasks and notes offline. Choose an existing task list or notebook you can edit. The app syncs your changes when the connection returns. Changes to contacts need a connection.

To turn the copy off, open **Settings → Sync** and turn off **Keep an offline copy on this device**. It then stays off for this account.

- **What it holds:** the sections you use in the app.
- **Sections you turn off later:** a section you set to **Android only** stays in the copy, not shown, until you remove the copy.
- **Who can read it:** anyone who can open the app on this device.
- **Password changes:** changing your password does not stop that while the device can't reach the server, for example when it stays offline.
- **Time limit:** with a hosted account, the app stops opening it seven days after the last successful account check, measured by the device's clock. Setting the clock back to a time within those seven days before opening the app gets past this; a time before the check does not open the copy. Don't count on it to protect a lost or stolen device. With your own server there is no time limit.
- **Removal:** turning the switch off or signing out removes the copy. See [Sign Out](#sign-out).

### Sync with Android apps

A dot next to each page in the menu shows its sync status: green is synced, pulsing is syncing, amber
needs your attention, and a gray ring is off, paused or not synced yet.

Tap the sync icon at the top right or pull down at the top of a page to
refresh the app and request a sync for all enabled Android integrations.

Choose how each of Calendar, Tasks, and Contacts works in **Settings → Sync**.
**Android only** is the default, also after an update if you never chose something
else. Tasks stay in SilentSuite if the phone has no task app during setup. If you
install one later, choose **Android only** for Tasks here.

- **App + Android** shows your items in SilentSuite and syncs to your Android apps.
  If you don’t see this choice, turn on **Offer “App + Android”**.
- **Android only** shows sync status and collections on the page.
  From there you can add a collection, check permissions or open the
  Android app. The sync interval applies to all synced types. Pending web
  changes wait until you switch back to a mode that includes the web app.
- **App only** stops syncing that type to Android. Existing Android
  copies stay on the device and stop updating. For Calendar, Android stops
  scheduling new reminders and removes that account’s widget data. Reminders
  already scheduled may still appear.

## Choosing a Calendar App

SilentSuite syncs calendars in the background. In an app that uses Android’s system calendar, select a SilentSuite calendar when you create an event. See [app compatibility](./index.md#app-compatibility) for the versions and features tested.

- <img src="/app-logos/etar.png" alt="" width="32" height="32" style="display: inline-block; vertical-align: middle; margin-right: 8px; object-fit: contain;"> **Etar** (open source, F-Droid) -- lightweight, recommended.
- <img src="/app-logos/fossify-calendar.png" alt="" width="32" height="32" style="display: inline-block; vertical-align: middle; margin-right: 8px; object-fit: contain;"> [Fossify Calendar](https://github.com/FossifyOrg/Calendar) (open source, F-Droid) -- minimal and private.
- <img src="/app-logos/kashcal.png" alt="" width="32" height="32" style="display: inline-block; vertical-align: middle; margin-right: 8px; object-fit: contain;"> [KashCal](https://github.com/KashCal/KashCal) (open source) -- uses Android's system calendar, so you don't need to set up a CalDAV account in KashCal.
- **Google Calendar** -- sends event metadata to Google for notifications. Not recommended if privacy is a priority.

### Moving events from another calendar

Only SilentSuite calendars sync. If your events are in a calendar that was already on the phone, such as a local phone calendar or a Google account calendar, the SilentSuite app leaves them where they are. To move them:

1. In the SilentSuite app, open **Settings → Import and export** and tap **Import** beside the calendar you want the events in.
2. Tap **From an account on this phone** to copy the events from the other calendar, or pick an `.ics` file you exported from it. Only accounts that share their data with Android are listed, so some setups, such as some Outlook accounts, may be missing; for those, export an `.ics` file.
3. Let the app sync, then check that the events show up in the web app.
4. Hide the old calendar in your calendar app. Keep the originals until you are sure everything arrived.

After that, every calendar app on the phone shows the same SilentSuite events. When you add an event, check that a SilentSuite calendar is selected, not the old one.

## Choosing a Task App

For tasks, use:

- [Tasks.org](./tasks-org.md) (15.14 or later) can use this SilentSuite app for sync. Install it from F-Droid: the Google Play version needs a paid Tasks.org subscription to sync. Choose **Continue without sync** when you first open Tasks.org, then follow the permission and sync steps in the Tasks.org guide. The guide also covers direct EteSync setup.
- **OpenTasks** -- reads tasks from the Android task provider populated by SilentSuite.

## Notes

Open **Notes** from the menu to read and write your encrypted [notes](../notes.md). It works like Notes in the web app. Opening Notes for the first time creates a notebook if you have none.

The separate Android notes editor of earlier versions is gone. Text from it that never synced is kept under **Settings → Unsynced Notes**.

## Sign Out

Android sign-out stops sync and removes the selected account from this device. It also tries to end the session on the server. If the server does not confirm it, the app usually retries about hourly. It deletes the key once the server confirms. After 7 days it stops retrying and deletes the key at the next app start or retry check.

**Sign out** is in the user menu and under **Settings → Account**. The app asks once and says how many changes have not synced. Signing out without syncing them deletes them from this device.

Android's own account settings cannot remove the account while it has Notes changes that have not synced or cannot be read. If notifications are allowed for the app, it shows an **Account not removed** notification. **Settings**, **Unsynced Notes** lists the account until it can be removed.

## Source Code

The SilentSuite Android app is open source. The source lives in the `android/` directory of the main monorepo:

- [github.com/silentsuite-io/silentsuite/tree/main/android](https://github.com/silentsuite-io/silentsuite/tree/main/android)

## What to include in a beta test report

When you report a beta test result, include:

- **Android version** (for example, Android 15).
- **Device model** (for example, Pixel 8).
- **Install source** -- Google Play, F-Droid, Obtainium, Zapstore, Orion Store, or a signed APK from GitHub Releases.
- **Signup/login result** -- whether account creation and login succeeded.
- **Sync result for contacts, calendars, and tasks** -- what synced, what did not, and any error message shown.
- **Errors or screenshots** -- redact your username, email address, server URL (if self-hosted), and any contact, event, or task content before sharing.

## Troubleshooting

### Data not syncing

Open the SilentSuite app and check the sync status. Pull down to force a sync. Check that your account shows as connected.

### Calendar not showing in my app

Some calendar apps need you to enable the SilentSuite calendar in their settings. Look for a "Calendars" or "Accounts" section and make sure the SilentSuite calendars are ticked.

### Battery optimization

Android may restrict background sync. Go to **Settings > Apps > SilentSuite > Battery** and select **Unrestricted** to ensure reliable sync.
