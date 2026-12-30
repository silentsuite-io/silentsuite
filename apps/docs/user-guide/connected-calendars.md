# Connected calendars

You can bring events from a CalDAV provider into [Calendar](./calendar.md) and, if you choose, send edits back. The SilentSuite server checks for changes even when all your devices are offline.

You choose which calendars to connect. Your server operator must enable [connected calendar sync](https://github.com/silentsuite-io/silentsuite/blob/main/server/connected-calendars.md) first. On the hosted service, you also need Premium. If **Connected calendars** is missing on a self-hosted server, check with your operator. If your plan expires, newer servers still show the names of connected calendars. Older servers may show only a generic label. If your account has write access, you can still disconnect a calendar.

::: warning The server can read connected calendars
To find your calendars, you send the provider address, username and app password to your SilentSuite server. The server uses them to sign in to your provider. If you connect a calendar, the server keeps the login and a copy of the selected calendar, including event details, organizer and attendee addresses and any changes you submit. Even **Read only** gives the server access to these details.

The server encrypts this data with keys it holds. Connected calendars have no end-to-end encryption. The server keeps this connection until you disconnect, the provider revokes calendar access or the server operator removes or deactivates your sync account. If **Delete my account** asks you to type DELETE, disconnect first. That action leaves the connection active. If it asks for an email code and your password, erasure disconnects the calendar. Your original calendar stays with its provider. Your existing encrypted SilentSuite calendars and their keys stay separate. Connecting a calendar gives no other SilentSuite user or [external sharing](./external-sharing.md) recipient access to it.
:::

## Before you connect

Get the CalDAV address from your provider and create a separate app password you can revoke. Use the narrowest permissions your provider offers. The password may grant access to more calendars than you choose here.

Use an HTTPS address on port 443 with a public hostname that supports password sign-in. For Nextcloud, use the full CalDAV address with the final slash, such as `https://cloud.example.org/remote.php/dav/`. This also works with older SilentSuite servers.

SilentSuite servers with automatic discovery also accept the Nextcloud address without its final slash. If the server root returns 404 or 405, these versions check `/.well-known/caldav` and can follow one redirect on the same HTTPS host. If discovery fails, enter the full CalDAV address.

A link to a web calendar, an iCalendar feed, a private network address or a sign-in page that redirects to another host won't work.

Already syncing the same calendar through [SilentSuite Bridge](./apps/dav-bridge.md)? There is no automatic transfer. Check that your edits have reached the provider and stop the old sync before connecting the same calendar here. If you're unsure which calendar Bridge uses or whether it still has edits to send, keep using that setup.

## Connect a calendar

Google Calendar requires Google sign-in, which isn’t available here. You can try to find calendars five times per hour. If you reach that limit, the app shows how long to wait when the server provides a retry time.

1. In the web app, open **Settings → Import** or choose **Connect an external calendar** in the calendar list. To give someone access to your calendars instead, use [Settings → Sharing](./external-sharing.md).
2. Under **Connected calendars**, select **Connect CalDAV**. Enter the address, username and app password. Review the consent checkbox and select **Find calendars**.
3. Choose **Read only** or **Allow changes at provider** for each calendar you want. Leave the others on **Don’t connect**. Calendars with the same name are numbered. If you cannot tell them apart, rename them at your provider and start again.
4. Select **Connect selected calendars**. Open Calendar and wait for the first sync. Under **Connected calendars**, **Refresh** checks the status and last sync time.

You can connect up to eight calendars. The list from **Find calendars** expires after five minutes. If it expires, cancel and start again. The server removes unused discovery data during cleanup.

In the Android web home, open **Settings → Import and export** to connect a calendar. To give other calendar apps on your phone a copy, open **Settings → Sync** and turn on **Sync connected calendars to Android**. You also need calendar system sync and calendar permission. Apps with calendar access on that device can read the copy. Turning this setting off removes Android copies and unsent edits. Check your edits at the provider first. The server stays connected.

## If some events are missing

A connected calendar can hold up to 2,000 files. Each file can be up to 1 MiB. If the combined event data exceeds 32 MiB, the update stops. One file can contain a whole repeating series. On servers that support partial sync, you may see a read-only copy of the files that fit when new files exceed the size or count limit. Older servers may stop syncing the whole calendar. If it can’t safely update an existing event, it keeps the last copy instead.

Open **Connected calendars** to check the affected calendar and any file name shown. Check the original calendar at your provider before relying on an empty time slot. Sharing and bookings that depend on this calendar pause until a complete sync succeeds.

Reduce large attachments or split the calendar at your provider, then check again after the next sync.

## Check an edit

**Allow changes at provider** lets SilentSuite change the original calendar within your provider's permissions. Supported edits include the title, notes, location, start and end of ordinary events. Deleting a repeating event can remove the whole series. Manage invitations, replies and unsupported events at the provider.

Open the change under the calendar name to check its status.

- **Saved on this device** means the change may still be local. Keep this device signed in and reconnect it. **Sent to the provider** means confirmation is still pending.
- **Applied** means the server checked the result at the provider.
- If the provider version changed, review it first. Use **Discard my change** when available, then reapply any edits you still want to the current event.
- For **Outcome unknown**, check the provider before trying again. An earlier request may already have succeeded. Repeating a create can make a duplicate.

## Pause, recover or disconnect

Signing out ends the local session. **Server sync continues** until you pause or disconnect. Check pending edits before clearing local data or pausing. Pausing cancels changes that the server hasn’t sent yet. Changes already sent can still take effect.

If hosted access expires or a payment is being retried, sync pauses. The server keeps the login and calendar copies until you disconnect or the server operator removes your sync account. Once access returns, sync normally resumes within an hour. You can still disconnect during the pause.

Under **Connected calendars**, choose the action for the affected calendar.

| What you see or want | What to do |
| --- | --- |
| Stop sync temporarily | Choose **Pause**. The server keeps the login and stored calendar. **Resume** starts a fresh sync. |
| First sync in progress | Choose **Refresh** to check the status. If the server reports progress, you’ll see how many calendar files it has checked. Older servers may show **Starting sync** until the first sync finishes. |
| Out of date or checking calendar | Treat the displayed events as the last known copy. Check the provider and refresh later. Changes are blocked until sync succeeds. |
| Sign in again | Choose **Reauthorize**, enter a valid app password, select the same calendar and choose **Restart sync**. A different account or calendar needs its own connection. |
| Change history is full | The connection becomes read-only at 100,000 recorded change requests. Check for pending or uncertain edits at the provider before disconnecting and connecting again. Reauthorizing alone keeps the history. |
| Server sync is disabled | You can still manage removal if your server provides the management page. If you cannot identify a calendar, ask your server operator before disconnecting it. |

To remove a connection, choose **Disconnect → Confirm disconnect**. Pending changes can be lost. If you see **Disconnecting**, refresh in a minute. Check the provider for any changes already sent.

Disconnecting removes the connection, stored login, events and change history from the active SilentSuite database. It leaves the provider's events in place. Revoke the app password at the provider when nothing else uses it. Backup expiry depends on your server operator. Disconnecting cannot recall copies another app has already saved.
