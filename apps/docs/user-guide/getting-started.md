---
description: Set up SilentSuite and start syncing your calendar, contacts, tasks, and notes with end-to-end encryption.
---

# Getting Started

**What do you want to use it on?**

Use the same account on every device. Use the browser or Android app directly. For Thunderbird or Apple Calendar, install SilentSuite Bridge on your computer.

::: details Need an account?
1. [Sign up](https://app.silentsuite.io/signup) with your email address.
2. Open the verification link within 15 minutes. This unlocks the plan step. On another device or browser, enter your email address again if asked.
3. Choose a strong password and save it in a password manager. If you forget it, SilentSuite can't recover your data.
4. Choose a plan. **Continue for free** needs no card and has no time limit. **Get Premium now** costs €36 a year. Card payments renew each year until you cancel. New accounts can request a full refund within 14 days of their first payment. [Compare plans](./faq.md#is-silentsuite-free).

[Self-hosting](/self-hosting/) is free with every feature unlocked. Enter your server URL under **Advanced Settings** at signup to skip email verification and plan selection.
:::

::: details Android
1. Install SilentSuite from [Google Play](https://play.google.com/store/apps/details?id=io.silentsuite.android) or [F-Droid](https://f-droid.org/packages/io.silentsuite.android). [Other installation options](https://docs.silentsuite.io/user-guide/apps/android).
2. Open SilentSuite and tap **Sign in**.
3. To use your phone's calendar app, select **Use the recommended setup** and follow the permission prompts. This also syncs contacts and tasks with available apps. Apps with permission can read these copies. To pick what to sync, tap [Choose yourself](./apps/android.md#set-up).
4. Open a calendar app such as Etar and select your SilentSuite calendar. Choose that calendar when saving new events, too.

<img src="/screenshots/android-setup.png" alt="SilentSuite welcome screen with Use the recommended setup selected and Continue at the bottom" width="230">
:::

::: details Windows and Linux · Thunderbird
1. Install SilentSuite Bridge for [Windows](./apps/dav-bridge.md#windows) or [Linux](./apps/linux-bridge.md#install).
2. Sign in to the Bridge with your SilentSuite account. Save the **DAV password** it shows you and copy the **CalDAV/CardDAV URL** from the dashboard.
3. In [Thunderbird](./apps/thunderbird.md#add-calendars), choose **Calendar → Add Calendar → On the Network**.
4. Enter your email, paste the URL into **Location** and click **Find Calendars**. Enter the DAV password when prompted.
5. Select your calendars and click **Subscribe**. Keep the Bridge running.
:::

::: details Mac · Apple Calendar
1. [Install the Bridge](./apps/dav-bridge.md#macos), sign in and save the **DAV password**.
2. [Set up HTTPS](./apps/macos.md#set-up-https-on-your-mac) and copy the full HTTPS **CalDAV/CardDAV URL** from the Bridge dashboard.
3. In **System Settings → Internet Accounts**, [add a CalDAV account](./apps/macos.md#add-calendar-account) and choose **Manual**.
4. Paste the URL into **Server Address**, enter your email and DAV password, then click **Sign In**.
5. Keep the Bridge running and open Apple Calendar to see your events.
:::

::: details Browser · Import or create events
1. Open [SilentSuite Calendar](https://app.silentsuite.io/calendar) and sign in.
2. New, empty accounts start with a guide. To open it at any time, go to [Settings → Import](https://app.silentsuite.io/settings/import) and choose **Guide me through importing my data**.
3. For a file, choose the [`.ics` export](./calendar.md#import) from your calendar app. Check the dates, confirm the import and choose **Open calendar** to see your events on those dates.
4. You can also import contacts from a `.vcf` file and [tasks](./tasks.md#import) from an `.ics` file or Todoist CSV.
5. Starting fresh? Click a date and time, give your event a title and save it.
:::

::: details Importing more than one calendar on Free?
In the guide, choose **All into one calendar** to copy events from the selected calendars into your one SilentSuite calendar. To copy just one, choose **Only one** and pick the calendar. Your originals stay where they are. Import is a one-time copy.
:::

## Check that your calendar syncs

Save an event in your SilentSuite calendar on your phone or computer. After sync, look for it on the same date in the [web calendar](https://app.silentsuite.io/calendar). If events appear twice on your phone, check the copies on another device before hiding the old calendar. If the event is missing, check that you used the same account and saved the event in a SilentSuite calendar.

[More apps and setup guides](./apps/index.md) · [FAQ](./faq.md)
