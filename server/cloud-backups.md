# Operating automatic backups

Automatic backups let the server write an encrypted copy of an account to the owner's Nextcloud, another WebDAV server or Google Drive. The [user guide](../apps/docs/user-guide/automatic-backups.md) covers setup, restoring and what a backup reveals. This page is for whoever runs the server. These backups are for single accounts and don't replace a [backup of your server](../apps/docs/self-hosting/backup-and-restore.md).

The feature is experimental and off by default. Users see it only when the API has it enabled and has a valid public key. The API then stores connections, but only a separate worker checks them and makes backups. If no worker runs, a new connection shows "Checking the connection…", and after 10 minutes "This is taking longer than it should. We'll keep trying."

## Google Drive support

Leave the Google settings empty until the web app includes the Google Drive connection flow and its callback. The supplied Compose profile supports WebDAV only.

For a separate deployment, use a dedicated Google web client with only the `drive.file` permission. Set `ETEBASE_CLOUD_BACKUP_GOOGLE_CLIENT_ID` and `ETEBASE_CLOUD_BACKUP_GOOGLE_REDIRECT_URI` on both the API and the worker. Register the exact web app origin followed by `/google-drive-callback`. Only the worker gets `ETEBASE_CLOUD_BACKUP_GOOGLE_CLIENT_SECRET_FILE`, the path to a private file containing the client secret.

The worker stores the Google permission encrypted and uses an account identifier hash to recognize the same destination. It does not store a Google email address. When a connection ends, the worker tries to revoke permissions that are no longer in use. It retries failures for up to 24 hours. Stopping backups does not remove existing files from Google Drive.

A `cloud_backup=cannot_revoke` warning means the worker could not confirm that Google access ended. Check that the worker can read the original keyring and reach Google. If access remains after the retry window, ask the user to remove it in their Google account. This may also disconnect other backups using the same Google account and project.

Before using `--purge`, ask users to remove access in their Google account. Purging stored credentials does not revoke them at Google.

## What the server stores

A backup copies rows and files the server already holds: ciphertext, and the account key wrapped with the user's password. Making one needs no password and decrypts nothing.

For each connection the database holds the cloud's host name, the encrypted login (address, user name and password), the schedule, the last result and a list of uploaded files. It also stores a hash of the folder address and user name to recognize the same destination. Someone with the database could check guesses for that pair.

The API has only a public key, so it can lock a login but not open one. The worker has the private key in a keyring file.

- A copy of the database alone does not reveal the logins. It does show which cloud host each account uses.
- Someone with the database and the keyring can use every stored login. For a Nextcloud folder link that means one folder. For an app password it means all the user's files. Operators are in the same position, so tell your users.

## Set up with Docker Compose

The supplied Compose file has a `cloud-backup` service for the worker. It doesn't start unless you ask for it. If your `docker-compose.yml` has no such service, upgrade first. Run everything from the installation directory.

1. Create the key and print its public half:

   ```bash
   docker compose run --rm cloud-backup sh -c 'python manage.py hosted_caldav_keygen /backup-key/keyring.json && python manage.py cloud_backup_worker --public-key'
   ```

2. Add these lines to `.env`, with the whole value that was printed, starting with `1:`:

   ```
   ETEBASE_CLOUD_BACKUP_ENABLED=true
   ETEBASE_CLOUD_BACKUP_PUBLIC_KEY=1:...
   ```

   For clouds in your own network, also set `ETEBASE_CLOUD_BACKUP_ALLOW_PRIVATE=true`. Read [A cloud in your own network](#a-cloud-in-your-own-network) first.

3. Start the worker. This also restarts the server with the new settings:

   ```bash
   docker compose --profile cloud-backup up -d
   ```

4. Connect a test account, wait for the first backup and open it with the restore tool.

The first command works only once, because it never replaces an existing key. To print the public key again, run:

```bash
docker compose run --rm cloud-backup python manage.py cloud_backup_worker --public-key
```

The Compose file passes on `ETEBASE_CLOUD_BACKUP_ENABLED`, `ETEBASE_CLOUD_BACKUP_PUBLIC_KEY` and `ETEBASE_CLOUD_BACKUP_ALLOW_PRIVATE` only. The other settings below have no effect if you put them in `.env`.

### Keep a copy of the key

`backup.sh` does not save the key. It is in its own Docker volume, `cloud_backup_key`. If you lose it, the stored logins can't be opened and every user has to connect again. Save a copy once, and keep it apart from your server backups, because the two together open every stored login:

```bash
(umask 077 && docker compose run --rm -T cloud-backup cat /backup-key/keyring.json > /path/to/safe/place/keyring.json)
```

To restore a saved keyring or install a new one, stop the worker first. Keep a separate copy of the current file. Run this from the Compose directory with the path to the replacement file. The container writes a private file and checks that it can read the key before replacing the old file.

```bash
docker compose stop cloud-backup
docker compose run --rm -T cloud-backup sh -ec '
  umask 077
  file=$(mktemp /backup-key/keyring.XXXXXX)
  trap "rm -f -- $file" EXIT
  cat > "$file"
  ETEBASE_CLOUD_BACKUP_KEYRING="$file" python manage.py cloud_backup_worker --public-key
  mv "$file" /backup-key/keyring.json
' < /path/to/safe/place/keyring.json
```

Check that the printed public key matches the one you intend to use before restarting the worker.

### Before an upgrade

The updater refuses to run while the worker is running. Stop the worker first:

```bash
docker compose stop cloud-backup
```

After the upgrade, start it again with `docker compose --profile cloud-backup up -d`. That also moves it to the new version.

### Turn it off with Docker Compose

Stop the worker before you change the setting. A plain `docker compose up -d` leaves a running worker alone, so it would go on uploading.

1. Run `docker compose stop cloud-backup`.
2. Set `ETEBASE_CLOUD_BACKUP_ENABLED=false` in `.env`.
3. Run `docker compose up -d` and wait for the server to be healthy.
4. If you don't plan to turn the feature on again, delete the stored logins:

   ```bash
   docker compose run --rm cloud-backup python manage.py cloud_backup_worker --purge
   ```

[Turn it off](#turn-it-off) says what stays behind.

## Set up without the Compose file

Run the commands from the server directory, or in a container of the server image, with the server's normal configuration. Use the same server version for the API and the worker. Use PostgreSQL.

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

## What the worker needs

- The database.
- The API's media directory. Reading is enough. If the directory is missing or wrong, every backup is reported as incomplete.
- DNS and outgoing connections to the users' clouds. It opens no port.
- Free disk space for two backups at the maximum size, 512 MiB by default.
- A few times as much memory as the largest stored item.

The feature is unavailable when `ETEBASE_API_PERMISSIONS_READ` or `ETEBASE_API_PERMISSIONS_WRITE` is set in the Django settings, which includes LDAP. The worker can't apply checks that depend on a request.

Users can connect a cloud only if they open the web app over HTTPS (or on `localhost`). Browsers don't offer the signing functions on other pages.

On a server with hosted plans, give the worker the same plan settings as the API.

## Settings

| Setting | Used by | Meaning |
| --- | --- | --- |
| `ETEBASE_CLOUD_BACKUP_ENABLED` | API, worker | Turns the feature on. Off by default. |
| `ETEBASE_CLOUD_BACKUP_PUBLIC_KEY` | API | The value printed by `--public-key`, in the form `version:base64`. |
| `ETEBASE_CLOUD_BACKUP_KEYRING` | Worker | Path to the keyring file. The API must not be able to read it. |
| `ETEBASE_CLOUD_BACKUP_ALLOW_PRIVATE` | API, worker | Also accept private addresses, IP addresses, other ports and `http://`. Off by default. See below. |
| `ETEBASE_CLOUD_BACKUP_MAX_BYTES` | Worker | Largest backup in bytes, from 1048576 (1 MiB) to 424673280 (405 MiB). The default is 268435456 (256 MiB). A value outside this range stops startup. |
| `ETEBASE_CLOUD_BACKUP_SPOOL_DIR` | Worker | Where a backup is built before its upload. The default is the system's temporary directory. |
| `ETEBASE_CLOUD_BACKUP_GOOGLE_CLIENT_ID` | API, worker | Web client for Google Drive. Leave empty to hide this option. |
| `ETEBASE_CLOUD_BACKUP_GOOGLE_REDIRECT_URI` | API, worker | Exact web app origin followed by `/google-drive-callback`. |
| `ETEBASE_CLOUD_BACKUP_GOOGLE_CLIENT_SECRET_FILE` | Worker | Private file holding the Google client secret. Keep it out of the API container. |
| `ETEBASE_CLOUD_BACKUP_ONLY` | API, worker | Comma-separated login names. If set, only these accounts have the feature. Use the same list on both services. An empty value allows all eligible accounts. This list does not restrict cleanup or pending Google revocations. |

The restore tool is tested up to the default size. If you raise the limit, test that you can open a file that large. The maximum is what a slow cloud can still take and give back within the hour a backup may last.

## A cloud in your own network

Normally the worker connects only to public host names, over HTTPS on port 443 and IPv4. It checks the certificate, refuses a host if any of its addresses is private, and doesn't follow redirects.

To back up to a Nextcloud in your network, set `ETEBASE_CLOUD_BACKUP_ALLOW_PRIVATE=true` for the API and the worker. Every user can then make the worker send requests to machines in your network. Turn it on only if you trust everyone who has an account. Over `http://` the login and the backup travel without transport encryption.

Certificates are still checked for `https://`. For a private certificate authority, point `SSL_CERT_FILE` for the worker to a file with its certificate.

On a server in hosted mode, this setting makes the whole feature unavailable.

## How the worker behaves

- It runs three processes. One only checks new connections, so a slow cloud can't block them. The other two also make backups. `--children N` changes the number, with a minimum of 2. Each extra process needs disk space for one more backup.
- The check of a new connection is stopped after 120 seconds, a backup after an hour. Each upload or download gets 30 seconds plus the time it takes at 256 KiB per second. A slower one is cut off.
- Each upload is downloaded again and compared before older copies are deleted. Only files the worker created are deleted. If old copies can't be deleted for the moment, the backup still counts and the next run tries again.
- Temporary problems are tried again after 15 minutes, 1 hour, 4 hours and then every 24 hours. After a refused login, a missing folder, a full cloud and similar errors, the worker waits until the user acts.
- An account can connect 10 times in 24 hours and ask for a backup once every 10 minutes.
- Failures are logged as a fixed code, such as `cloud_backup=unauthorized`, without the account, address or path. `cloud_backup=cannot_claim` usually means that the worker can't use the database.

`--once` does the work that is due and then stops. You can use it for a test.

A backup with missing stored files is reported as "Parts of some items could not be backed up". Complete copies are then kept. If several accounts show this message, check the worker's media directory first.

### Failure emails on the hosted service

This hook is off by default. To enable it, set `BACKUP_FAILURE_EMAIL_ENABLED=true` and give the worker and the receiving service the same `BACKUP_FAILURE_TOKEN` (64 lowercase hexadecimal characters). Use a separate token from the plan and calendar access tokens. The worker uses the host, port and scheme from `ETEBASE_HOSTED_PLAN_URL`, with a five-second socket timeout and no proxies or redirects.

After the third consecutive backup failure commits, the worker sends a POST to `/internal/backup-failure` with bearer authentication. The body contains only the account ID, for example `{"principal":"123"}`. Connection checks and plan checks don't trigger email. Each later failed backup repeats the same 64-character hexadecimal `X-Backup-Incident` so the receiver can suppress duplicates. A complete backup or a new connection starts a fresh incident.

The receiver returns 204 for accepted, duplicate or ineligible requests, 400 for malformed requests, 429 for rate limits and 503 when disabled, unauthorized or temporarily unavailable. The worker logs `cloud_backup=notification_failed` on delivery errors and never retries independently of a backup.

## Change the key

1. Run `python manage.py hosted_caldav_keygen READERS_FILE --extend CURRENT_FILE`. This adds a new key version, which is not in use yet.
2. Run `python manage.py hosted_caldav_keygen NEW_FILE --extend READERS_FILE --activate VERSION`, with the number of the new version.
3. Give the worker `NEW_FILE` and restart it. Then print the public key again, set it for the API and restart the API.

With Docker Compose, the worker reads the keyring from `/backup-key/keyring.json` in the `cloud_backup_key` volume, so use the [replacement steps](#keep-a-copy-of-the-key) above.

Existing logins stay locked with the old key until the user connects again. No command re-encrypts them, so keep the old version in the keyring. If the old key may have leaked, remove all connections as described below and ask users to replace their folder links and app passwords.

If the keyring is lost, the stored logins can't be opened and every user has to connect again. The backups in their clouds are not affected.

## Turn it off

Stop the worker, then set `ETEBASE_CLOUD_BACKUP_ENABLED=false` for the API and restart it. The worker reads the setting only when it starts. With Docker Compose, follow [these steps](#turn-it-off-with-docker-compose). The settings card disappears and nothing more is uploaded, but the stored logins stay. To delete them and the lists of uploaded files, run:

```bash
python manage.py cloud_backup_worker --purge
```

This also works while the feature is off. Files in the users' clouds stay there. Tell users to delete the folder link or app password in their cloud, because the server can't do that. Your database backups still contain the encrypted logins until those backups expire.

Deleting a user from the server also deletes the connection.

## After a database restore

An older database can contain connections that users have removed since then, and the worker would use them again. Keep the worker stopped, run `--purge`, and ask users to connect again. They will have to delete older files in their cloud themselves, because the server no longer has the list.
