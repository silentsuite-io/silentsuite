# Automatic backups (Experimental)

The SilentSuite server can save an encrypted copy of your account to Nextcloud, another WebDAV server or Google Drive, even while your devices are off. You open a backup with your SilentSuite password.

Automatic backups are not available yet on the hosted service. When available, they will require Premium. On a self-hosted server, the operator decides whether to offer them. The feature is off by default. It is under **Settings → Experimental → Automatic backups**. If it isn't there, it isn't available for your account on this server.

::: warning Before you turn it on
- The server keeps permission to upload files for you. With a Nextcloud folder link it can reach that one folder. With an app password it can reach all your files there.
- Anyone who gets a backup file can try to guess your password, as often as they like. Two-factor authentication does not protect the file. Use a long password that you use nowhere else.
:::

Use the web app in a browser to set up backups. Updating the server alone doesn't add the setting. The choices under **Cloud** depend on what your server supports.

## Connect Google Drive

1. Open **Settings → Experimental** and turn on **Automatic backups**.
2. Under **Cloud**, choose **Google Drive**. Check the schedule and select **Continue to Google**.
3. Choose the Google account where you want the backups. Grant SilentSuite access to the files it creates. If SilentSuite asks for a two-factor code, enter it and select **Connect**.

Look for the **SilentSuite Backups** folder in Google Drive after the first backup. SilentSuite shows **Google Drive** without your Google email address. If you have several accounts, check which one you picked before you grant access.

The server stores an encrypted Google permission and a hash of the account identifier so it can recognize the same destination. It doesn't store your Google email address.

## Connect Nextcloud with a folder link (recommended)

This needs Nextcloud 29 or newer.

1. In Nextcloud, create an empty folder for your backups.
2. Share the folder with a public link. Allow upload and editing, and set a long password. If you set an expiration date, backups stop on that day.
3. Copy the link. It looks like `https://cloud.example.com/s/AbCd1234`.
4. In SilentSuite, open **Settings → Experimental** and turn on **Automatic backups**. Leave **Cloud** on **Nextcloud**.
5. Paste the link into **Server address or folder link** and enter the link's password. A folder link needs no user name.
6. Choose how often to back up and how many copies to keep, then select **Connect**. If you use two-factor authentication, you also enter a code.

The server first writes a small test file, reads it back and deletes it. Then it makes the first backup.

Don't give the link and its password to anyone else. They can read and delete the backups in the folder.

## Connect Nextcloud with an app password

1. In Nextcloud, open your personal settings and go to **Security**. Create a new app password at the end of the list of devices.
2. Nextcloud shows a user name next to the new password. Keep both open.
3. In SilentSuite, enter the address of your Nextcloud, such as `https://cloud.example.com` or `https://example.com/nextcloud`. Leave out anything that comes after it in your browser.
4. Enter the user name exactly as Nextcloud shows it. Your email address may not work, even if you sign in to Nextcloud with it.
5. Enter the app password, choose the schedule and select **Connect**.

Backups go into a folder called `SilentSuite-Backups`, which the server creates for you. To use another folder, create it first and enter its full WebDAV address, such as `https://cloud.example.com/remote.php/dav/files/anna/Backups/`.

## Connect another WebDAV server

Set **Cloud** to **Other WebDAV server**. Then enter the full address of a folder that already exists, your user name and your password. If your provider has app passwords, use one.

We test with Nextcloud. Another server has to meet these conditions:

- It signs you in with a user name and password.
- Its address starts with `https://` and uses the standard port. The certificate must be valid.
- It can be reached from the internet over IPv4. If you host SilentSuite yourself, your operator can also allow addresses in your own network.
- The address doesn't redirect to another one.

## What gets saved

Each backup file holds your calendars, task lists, address books and notebooks, including those other people share with you. One file is enough to get everything back as it was at that time.

Deleted items and older versions are not in it. Neither are [connected calendars](./connected-calendars.md), which stay with their provider.

The defaults are **Daily** and **7 days**. The server checks daily and keeps up to seven copies. It removes an older version once its replacement is seven days old. The latest complete copy stays, even if nothing changes for weeks. You can also keep 14, 30 or 60 copies, or switch to weekly or monthly backups and keep 7, 14, 30 or 60 copies.

If nothing changed since the last backup, the server doesn't upload a new file. It deletes old copies only after it has uploaded a newer one and read it back. It never deletes files it didn't create.

## Open a backup

Try this once soon after you set up backups, so you know it works.

1. Open SilentSuite in a browser on a computer. The Android and desktop apps don't have the restore tool. Under **Settings → Experimental → Automatic backups**, select **Download restore tool**.
2. Keep the downloaded `silentsuite-restore.html` on your computer or a drive you control. It works offline, without a SilentSuite account or server. Don't put it in the cloud folder. Someone who can change files there could replace it with a page that steals your password.
3. Download a backup from your cloud. The name starts with `silentsuite-backup-`, followed by the date and time in UTC.
4. Open `silentsuite-restore.html` in your browser. Choose the backup file, enter your SilentSuite password and select **Open**.
5. Check the number of events, tasks, contacts and notes, then select **Save .zip**.

The ZIP contains one `.ics` file with all events, one with all tasks, a `.vcf` file with all contacts, and your notes as Markdown files in a folder per notebook. **These files are not encrypted**, so delete them when you no longer need them. App settings, and links between contacts and other items, are left out.

The tool changes nothing in your account. To put events, tasks and contacts back, import the files under **Settings → Import**. They come back without their division into calendars, task lists and address books.

To restore notes, unzip the archive first. In the web app, turn on **Settings → Experimental → Import Markdown notes**. Open **Settings → Import → Notes**, choose a destination notebook and [import one notebook folder at a time](./import-notes.md). Select **Restore SilentSuite export headers** to recover the original titles and modification dates.

Use a computer for this, not a phone. A file close to 256 MiB can need more than 3 GB of free memory.

## After you change your password

The server makes a new backup right away, unless backups have stopped because of a problem. The new file opens with your new password. Older files still open with the password you had when they were made.

If you only know your new password, you can still open an older file. After the restore tool says the password is wrong, it shows **Add a newer backup**. Choose a backup made after the change and enter your current password.

If you changed your password because someone else knew it, also delete the older backups in your cloud. A new password doesn't change your account's encryption key. Someone who has already opened an old backup could also read newer ones if they get hold of the files.

If you forget your password, a backup can't help you. Nobody can open it without the password.

## If a backup fails

The card shows the reason and when the last complete backup was made. In the browser where you set up backups, SilentSuite also shows a notice when you open it. Check the card even if you haven't received an email. Some errors stop backups after one attempt. On the hosted service, if email alerts are enabled, SilentSuite can email your verified address after three failed backup attempts. A successful backup resets the count.

If the message ends with "We'll keep trying", the server tries again by itself. After most other problems it stops until you choose **Reconnect** or **Back up now**.

| Message | What to do |
| --- | --- |
| Your cloud refused the login. | For Google Drive, choose **Reconnect** in your browser and grant access again. For WebDAV, create a new link or app password and choose **Reconnect**. |
| Your cloud doesn't allow saving there. | Allow upload and editing for the folder link. |
| Check the address.<br>Check the address and user name. | Use one of the address forms above, not the address of a page inside Nextcloud. |
| Old copies can't be deleted in this folder. | Allow deleting for the link, then choose **Back up now**. |
| Your data is too large for automatic backups. | The limit is 256 MiB unless your server's operator changed it. Your cloud may also have its own limit for one file. Use **Settings → Export** instead. |
| Parts of some items could not be backed up. | The file holds everything else, and your complete backups are kept. Backups continue on schedule. If the message stays, tell your server's operator. |

## Stop backups and remove access

1. Turn off **Automatic backups** and confirm with **Switch off**. This stops uploads.
2. For Google Drive, the server asks Google to revoke unused access and retries for up to 24 hours. Check the connections in your Google account and remove **SilentSuite Backups** if it still has access. This can affect other backups connected to the same Google account.
3. For Nextcloud or WebDAV, delete the folder link or the app password. If you used your normal password for a WebDAV server, change it there. The server can't do this for you. Until you do it, the login still works for anyone who has it.

Backups already in your cloud stay there. SilentSuite no longer deletes old ones, so remove them yourself when you don't need them. The same applies to the old folder if you connect a different one.

### Before you delete your SilentSuite account

Turn backups off first, then remove access in your cloud as described above. This stops further uploads even if your sync session has ended. Deleting your SilentSuite account leaves the files in your cloud.

If account deletion fails, check **Settings → Experimental → Automatic backups** before you retry. Backups may already be off even though your account is still active.

If you already deleted your account, remove access in your cloud. For help removing a stored login, contact your server operator. For the hosted service, email info@silentsuite.io.

## Who can see what

**Your cloud provider** sees that the files are SilentSuite backups, their size and when they arrive. The file also shows how many collections and items you have and how large each one is, more or less. It doesn't show names, titles, dates or your email address. The provider can also try to guess your password, like anyone else who has the file.

**The SilentSuite server** makes the backup from data that is already encrypted. It never gets your password and can't read the content. It does know the address of your cloud, and it stores the login encrypted. Only the part of the server that makes backups has the key. Someone who took over that part, or the operator, could use the login.

To run this on your own server, see [Operating automatic backups](https://github.com/silentsuite-io/silentsuite/blob/main/server/cloud-backups.md).
