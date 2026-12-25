# Operating automatic backups

Automatic backups let the server write an encrypted copy of an account to the owner's Nextcloud or another WebDAV server. The [user guide](../apps/docs/user-guide/automatic-backups.md) covers setup, restoring and what a backup reveals. This page is for whoever runs the server. These backups are for single accounts and don't replace a [backup of your server](../apps/docs/self-hosting/backup-and-restore.md).

The feature is experimental and off by default. Users see it only when the API has it enabled and has a valid public key. The API then stores connections, but only a separate worker checks them and makes backups. If no worker runs, new connections stay at "Checking the connection…".

## What the server stores

A backup copies rows and files the server already holds: ciphertext, and the account key wrapped with the user's password. Making one needs no password and decrypts nothing.

For each connection the database holds the cloud's host name, the encrypted login (address, user name and password), the schedule, the last result and a list of uploaded files.

The API has only a public key, so it can lock a login but not open one. The worker has the private key in a keyring file.

- A copy of the database alone does not reveal the logins. It does show which cloud host each account uses.
- Someone with the database and the keyring can use every stored login. For a Nextcloud folder link that means one folder. For an app password it means all the user's files. Operators are in the same position, so tell your users.

## Set up

Run the commands from the server directory, or in a container of the server image, with the server's normal configuration. Use the same server version for the API and the worker. Use PostgreSQL, as the supplied Docker setup does.

1. Apply the database migrations with `python manage.py migrate`. The container image does this when the API starts.
2. Create a keyring: `python manage.py hosted_caldav_keygen NEW_FILE`. The command is shared with connected calendars, but use a separate file. It is created with mode `0600`, and the worker refuses a file that other users can access. Give it to the worker only and keep a copy apart from your database backups.
3. Print the public key by running this with `ETEBASE_CLOUD_BACKUP_KEYRING` set to that file:

   ```bash
   python manage.py cloud_backup_worker --public-key
   ```

4. Set `ETEBASE_CLOUD_BACKUP_ENABLED=true` for the API and the worker, and `ETEBASE_CLOUD_BACKUP_PUBLIC_KEY` for the API. Restart the API.
5. Start the worker as its own long-running process, as the user that owns the keyring:

   ```bash
   python manage.py cloud_backup_worker
   ```

6. Connect a test account, wait for the first backup and open it with the restore tool.

The worker needs:

- the database.
- the API's media directory. Reading is enough. If the directory is missing or wrong, every backup is reported as incomplete.
- DNS and outgoing connections to the users' clouds. It opens no port.
- free disk space for two backups at the maximum size, 512 MiB by default.
- a few times as much memory as the largest stored item.

The feature is unavailable when `ETEBASE_API_PERMISSIONS_READ` or `ETEBASE_API_PERMISSIONS_WRITE` is set in the Django settings, which includes LDAP. The worker can't apply checks that depend on a request.

On a server with hosted plans, give the worker the same plan settings as the API.

## Settings

| Setting | Used by | Meaning |
| --- | --- | --- |
| `ETEBASE_CLOUD_BACKUP_ENABLED` | API, worker | Turns the feature on. Off by default. |
| `ETEBASE_CLOUD_BACKUP_PUBLIC_KEY` | API | The value printed by `--public-key`, in the form `version:base64`. |
| `ETEBASE_CLOUD_BACKUP_KEYRING` | Worker | Path to the keyring file. The API must not be able to read it. |
| `ETEBASE_CLOUD_BACKUP_ALLOW_PRIVATE` | API, worker | Also accept private addresses, IP addresses, other ports and `http://`. Off by default. See below. |
| `ETEBASE_CLOUD_BACKUP_MAX_BYTES` | Worker | Largest backup in bytes, from 1 MiB to 1 GiB. The default is 268435456 (256 MiB). |
| `ETEBASE_CLOUD_BACKUP_SPOOL_DIR` | Worker | Where a backup is built before its upload. The default is the system's temporary directory. |
| `ETEBASE_CLOUD_BACKUP_ONLY` | API, worker | Comma-separated login names. If set, only these accounts have the feature. Useful for a trial. |

The restore tool is tested up to the default size. If you raise the limit, test that you can open a file that large. Backups over about 405 MiB always fail as too large, whatever the setting, because they might not finish within the hour a run may take.

## A cloud in your own network

Normally the worker connects only to public host names, over HTTPS on port 443 and IPv4. It checks the certificate, refuses a host if any of its addresses is private, and doesn't follow redirects.

To back up to a Nextcloud in your network, set `ETEBASE_CLOUD_BACKUP_ALLOW_PRIVATE=true` for the API and the worker. Every user can then make the worker send requests to machines in your network. Turn it on only if you trust everyone who has an account. Over `http://` the login and the backup travel without transport encryption.

Certificates are still checked for `https://`. For a private certificate authority, point `SSL_CERT_FILE` for the worker to a file with its certificate.

On a server in hosted mode, this setting makes the whole feature unavailable.

## How the worker behaves

- It runs three processes. One only checks new connections, so a slow cloud can't block them. The other two also make backups. `--children N` changes the number, with a minimum of 2. Each extra process needs disk space for one more backup.
- The check of a new connection is stopped after 120 seconds, a backup after an hour. Each upload or download gets 30 seconds plus the time it takes at 256 KiB per second. A slower one is cut off.
- Each upload is downloaded again and compared before older copies are deleted. Only files the worker created are deleted.
- Temporary problems are tried again after 15 minutes, 1 hour, 4 hours and then every 24 hours. After a refused login, a missing folder, a full cloud and similar errors, the worker waits until the user acts.
- An account can connect 10 times in 24 hours and ask for a backup once every 10 minutes.
- Failures are logged as a fixed code, such as `cloud_backup=unauthorized`, without the account, address or path.

`--once` does the work that is due and then stops. You can use it for a test.

A backup with missing stored files is reported as "Parts of some items could not be backed up". Complete copies are then kept. If several accounts show this message, check the worker's media directory first.

## Change the key

1. Run `python manage.py hosted_caldav_keygen READERS_FILE --extend CURRENT_FILE`. This adds a new key version, which is not in use yet.
2. Run `python manage.py hosted_caldav_keygen NEW_FILE --extend READERS_FILE --activate VERSION`, with the number of the new version.
3. Give the worker `NEW_FILE` and restart it. Then print the public key again, set it for the API and restart the API.

Existing logins stay locked with the old key until the user connects again. No command re-encrypts them, so keep the old version in the keyring. If the old key may have leaked, remove all connections as described below and ask users to replace their folder links and app passwords.

If the keyring is lost, the stored logins can't be opened and every user has to connect again. The backups in their clouds are not affected.

## Turn it off

Set `ETEBASE_CLOUD_BACKUP_ENABLED=false` and stop the worker. The settings card disappears and nothing more is uploaded, but the stored logins stay. To delete them and the lists of uploaded files, run:

```bash
python manage.py cloud_backup_worker --purge
```

This also works while the feature is off. Files in the users' clouds stay there. Tell users to delete the folder link or app password in their cloud, because the server can't do that. Your database backups still contain the encrypted logins until those backups expire.

Deleting a user from the server also deletes the connection.

## After a database restore

An older database can contain connections that users have removed since then, and the worker would use them again. Keep the worker stopped, run `--purge`, and ask users to connect again. They will have to delete older files in their cloud themselves, because the server no longer has the list.
