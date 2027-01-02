# Apps & Integrations

SilentSuite is built on the [Etebase protocol](https://www.etebase.com/). Today you can sync calendars, contacts, and tasks through the web app, the native Android app, and supported desktop clients. Markdown notes are available in the web app and the Android app.

<AppLogoStrip compact />

<p class="app-logo-note">
  Logos link to each app's official site. App names and logos identify their respective products and do not imply endorsement or partnership.
  <a href="/app-logo-notices">Sources, licenses, and trademark notices</a>.
</p>

## How It Works

The hosted server at `server.silentsuite.io` (or your self-hosted URL) speaks the Etebase protocol. Apps connect to it directly or through a local bridge, and all encryption/decryption happens on your device.

## SilentSuite Apps

| App | Official site | Platform | Syncs |
|---|---|---|---|
| <img class="app-table-logo" src="/logo.svg" alt="" width="28" height="28"> [SilentSuite Web](./web.md) | [app.silentsuite.io](https://app.silentsuite.io) | Browser | Contacts, Calendars, Tasks, Notes |
| <img class="app-table-logo" src="/logo.svg" alt="" width="28" height="28"> [SilentSuite for Android](./android.md) | [silentsuite.io](https://silentsuite.io/) | Android | Contacts, Calendars, Tasks, Notes |

## On the Roadmap

- A [native iOS app](./ios.md) is planned. You can [install the web app on iPhone or iPad](./web.md#install-on-iphone-or-ipad) today.

<span id="compatible-third-party-apps"></span>
<span id="via-the-dav-bridge"></span>

## App compatibility

Jump to [Calendar](#calendar), [Contacts](#contacts) or [Tasks](#tasks).

**Works** means the listed checks passed. **Partly** means sync worked with a limitation. **Not tested** means there’s no app-level result for that setup with a released version. Where only one action was tested, the table names it.

- On [Android](./android.md), select your SilentSuite calendar, address book or task list when saving an item. Local items stay on the device.
- On desktop, the [Bridge](./dav-bridge.md) runs on your computer. See the [Linux setup guide](./linux-bridge.md) for installation and startup.
- [External sharing](../external-sharing.md) gives another app its own login. Hosted accounts need Premium to share with apps. The server keeps a readable copy of the collections you share.

### Calendar

| App and version | Platform | Result and connection |
|---|---|---|
| [Etar](./android.md) 13 (LineageOS) | Android | **Works** via the system calendar. An all-day event and a change to one date in a series synced. |
| Fossify Calendar | Android | Not tested · System calendar |
| KashCal | Android | Not tested · System calendar |
| Google Calendar | Android | Not tested · System calendar |
| Samsung Calendar | Android | Not tested · System calendar |
| AOSP Calendar | Android | Not tested · System calendar |
| Simple Calendar | Android | Not tested · System calendar |
| Business Calendar | Android | Not tested · System calendar |
| DAVx⁵ 4.5.24-ose | Android | **Edit verified** via external sharing. An event title change reached the server. |
| [Thunderbird](./thunderbird.md) 162 | Linux | **Works** via Bridge 0.6.1-beta for events and a changed occurrence. See the earlier import issue below. |
| [Evolution](./evolution.md) | Linux | **Works** both ways via Bridge. |
| [GNOME Calendar](./gnome.md) | Linux | **Works** both ways via GNOME Online Accounts and Bridge. |
| [KDE Kontact](./kde.md) (KOrganizer) | Linux | **Event sync verified** via Bridge. Repeating and all-day events were outside the test. |
| Merkuro | Linux | Not tested · Connection unverified |
| [Apple Calendar](./macos.md) | macOS | Not tested · Bridge |
| [Thunderbird](./thunderbird.md) | macOS | Not tested · Bridge |
| [Thunderbird](./thunderbird.md) 162 | Windows | **Works** via Bridge 0.6.1-beta. An all-day event and a change to one date in a series synced. |
| [Outlook (classic)](./windows.md) | Windows | Not tested · Bridge and CalDav Synchronizer |
| Outlook (new) | Windows | Not tested · Connection unverified |

### Contacts

| App and version | Platform | Result and connection |
|---|---|---|
| Android Contacts (AOSP) 1.7.34 | Android | **Works** via system contacts. Created, edited and deleted a contact. |
| Fossify Contacts | Android | Not tested · System contacts |
| Google Contacts | Android | Not tested · System contacts |
| DAVx⁵ 4.5.24-ose | Android | **Read verified** via external sharing. Both contacts downloaded. |
| [Thunderbird](./thunderbird.md) 162 | Linux | **Works** via Bridge 0.6.1-beta for vCard 4.0. See the earlier vCard 3.0 issue below. |
| [Evolution](./evolution.md) | Linux | **Create and delete verified** via Bridge. Editing was outside the test. |
| [GNOME Contacts](./gnome.md) | Linux | **Works** both ways via GNOME Online Accounts and Bridge. |
| [KDE Kontact](./kde.md) (KAddress<wbr>Book) | Linux | **Contact sync verified** via Bridge. Editing was outside the test. |
| Merkuro | Linux | Not tested · Connection unverified |
| [Apple Contacts](./macos.md) | macOS | Not tested · Bridge |
| [Thunderbird](./thunderbird.md) | macOS | Not tested · Bridge |
| [Thunderbird](./thunderbird.md) 162 | Windows | **Works** via Bridge 0.6.1-beta. Created, edited and deleted a vCard 4.0 contact. |
| [Outlook (classic)](./windows.md) | Windows | Not tested · Bridge and CalDav Synchronizer |
| Outlook (new) | Windows | Not tested · Connection unverified |

### Tasks

| App and version | Platform | Result and connection |
|---|---|---|
| [Tasks.org](./tasks-org.md) 15.14.2 | Android | **Works** with the Android app. Created, edited and deleted a task. The Google Play version needs a paid Tasks.org subscription to sync. |
| [Tasks.org](./tasks-org.md) 15.14.2 | Android | **Create verified** with direct EteSync. Editing and deleting were outside the test. |
| OpenTasks | Android | Not tested · Android app |
| jtx Board | Android | Not tested · Connection unverified |
| DAVx⁵ 4.5.24-ose | Android | Not tested · External sharing |
| [Thunderbird](./thunderbird.md) 162 | Linux | **Works** via Bridge 0.6.1-beta. Repeated sync kept one copy. |
| [Evolution](./evolution.md) | Linux | **Works** both ways via Bridge. |
| [Endeavour](./gnome.md) 43 (GNOME To Do) | Linux | **Inconclusive.** No lists appeared, even local ones. |
| [KDE Kontact](./kde.md) (KOrganizer) | Linux | **Works** both ways via Bridge. One change took about four minutes to appear. |
| Merkuro | Linux | Not tested · Connection unverified |
| [Apple Reminders](./macos.md) | macOS | Not tested · Bridge |
| [Thunderbird](./thunderbird.md) | macOS | Not tested · Bridge |
| [Thunderbird](./thunderbird.md) 162 | Windows | **Works** via Bridge 0.6.1-beta. Repeated sync kept one copy. |
| [Outlook (classic)](./windows.md) | Windows | Not tested · Bridge and CalDav Synchronizer |
| Outlook (new) | Windows | Not tested · Connection unverified |

### What the tests covered

**Android 13** (Waydroid), SilentSuite 0.6.1-beta, 27 Dec 2026. We used the recommended setup and selected the SilentSuite calendar in Etar, the SilentSuite address book in Android Contacts and Personal Tasks in Tasks.org. After we tapped **Sync now**, the web app showed each new item once. Edits and deletions synced too. A second sync produced no duplicates and no deleted items returned.

In Etar, we also changed the title of one event in a weekly series set to Japan Standard Time. The web app showed the new title on that date and the original title on the surrounding dates. We checked the all-day event’s saved reminder in Etar but didn’t test notification delivery.

**Thunderbird 162** on Ubuntu 26.04.1 and Windows 11 (build 26300), Bridge 0.6.1-beta, 27 Dec 2026. On both systems, we used a hosted Free account and Thunderbird’s built-in sync functions. We didn’t test the editor windows. An all-day event with a reminder, a vCard 4.0 contact and a task appeared in the web app. Edits and deletions reached the web app too. Syncing again produced no duplicates and no deleted items returned. The test also changed one occurrence of a weekly event in another time zone.

**Earlier Thunderbird 162 results** on Ubuntu 26.04, Bridge 0.6.0-beta, 25 Dec 2026. The 27 Dec tests didn’t repeat the import or vCard 3.0 checks below. Thunderbird synced events, contacts and tasks in both directions through its built-in sync functions. The test covered creating, reading, editing and deleting items, then syncing again without duplicates.

- **Calendar** checks included an all-day event, a change to one date in a repeating series, a different time zone, a saved reminder, accents and emoji. Notification delivery was outside the test. Bridge 0.6.0-beta cut some imported fields at the first comma, including the coordinates in Apple calendar locations.
- **Contacts** checks included a vCard 3.0 contact. Editing it added an extra backslash before a semicolon in the notes.

**DAVx⁵ 4.5.24-ose** on a Pixel 8, 26 Dec 2026. With a full-access share, both contacts downloaded and an event title change made through Android’s calendar provider reached the server. The Android version wasn’t recorded. This connection uses the hosted sharing service directly.

**GNOME, Evolution and KDE** on Ubuntu 26.04, Bridge 0.5.27-beta, 23 Dec 2026. The test used the apps’ own windows. Only Endeavour’s version was recorded for this group. Evolution used a collection account. In KDE, discovery worked with the full account URL from the Bridge dashboard. The test didn’t cover direct EteSync connections.

**Linux services** on Ubuntu 26.04 with Bridge 0.6.0-beta. On 25 Dec 2026, Evolution Data Server connected through GNOME Online Accounts and exchanged items with Thunderbird. On 26 Dec, KDE libraries 6.24.0 synced an event and a contact. KContacts displayed an extra backslash before a semicolon in a vCard 3.0 note. These checks didn’t exercise the individual desktop apps’ editing windows.

<span id="how-to-report-bridge-compatibility"></span>

### Share your results

Include the app and operating system versions, the SilentSuite app or Bridge version, the connection method and the test date. Say which items you could read, create, edit and delete, and whether a second sync produced duplicates. For calendar tests, check a repeating event with one date changed, an all-day event, a reminder and a different time zone. Try names with accents and emoji.

Remove usernames, email addresses, server URLs and personal content from screenshots and logs before sharing them.
