# Bridge: keychain-held storage key for the account session

- Date: 2026-12-19
- Status: Accepted. On for new desktop installs, off for existing ones, servers and Docker
- Scope: `bridge/` only. The local cache (`bridge_data.db`) already stores Etebase
  ciphertext; this note covers the session that opens it.

## Problem

Bridge keeps each account's Etebase session (main key and auth token) and the refresh grant that
renews it in `credentials.json`. The grant is saved as plain text.
The session is saved with `Account.save(None)`, which encrypts it under the SDK's fixed
all-zero key. File modes (0600 in a 0700 folder) stop other OS users, but a copy of the data
folder (a same-user backup, a synced folder, malware running as the user) opens every
calendar, contact, task and note, and the auth token gives full account access.

## Decision

Seal the stored session and its refresh grant under a random 256-bit key that lives outside the data folder, in the
operating system credential store. Bridge already uses that store for external calendar hosts
(`external_host_store._native_backend`); this reuses the same backend selection.

### Switch

The first sign-in of a new desktop install turns the switch on and saves it in `settings.json`. New
means that there is no `credentials.json` and no saved choice. Desktop means macOS, Windows, or Linux
with a display. The key is saved and read back first; if that fails, the switch stays off and nothing
is written. Existing installs keep what they have, also when it is off without a saved choice, because
an unattended Bridge could otherwise stop at a locked store after an update.

Everyone else opts in:

- `settings.json`: `"sessionKeyProtection": true`, shown as **Sign-in key** in the dashboard's
  Experimental card, or
- `SILENTSUITE_SESSION_KEY_FILE=<path>` for headless installs (see below). Setting the variable
  is an explicit opt-in on its own.

With neither set, Bridge behaves exactly as before and never touches the credential store for
sessions.

A settings file that cannot be read is not the same as off. Bridge then converts nothing at the
start and logs a warning. A sign-in keeps the form of the session it replaces.

### Key creation and format

- Key: 32 bytes from `os.urandom`, stored base64-encoded.
- Key id: the first 32 hex digits of SHA-256 over the absolute `credentials.json` path, a NUL and
  the account username. It is stable, so an interrupted migration finds and reuses the key it
  already wrote, and two Bridge profiles on one machine never share a key.
- Stored value: `ssk1.<key id>.<base64url(nonce || AES-256-GCM ciphertext)>`, with a fresh
  12-byte nonce per write and `SilentSuite.bridge-session.v1\0<kind>\0<key id>` as associated
  data. The kind is `session` or `grant`, so a session copied into the grant field does not open
  there and is never sent to a server.
  The plaintext is the exact string Bridge stored before (the SDK blob or the mTLS session
  wrapper), so every restore path keeps working unchanged after unsealing.
- The `ssk1.` prefix is the marker. A session with the marker always requires its key; a session
  without it is restored as before.

A renewal and a grant take the form of the session they belong to: sealed under the same key, or
unchanged. Only a sign-in or a start changes the form, so a store that locks later never makes a
renewal write a sealed account back in the old format.

Bridge keeps a key in memory after its first use. Another Bridge process can sign the account out
and in again, which replaces the key. A sign-in and a migration therefore always read the store,
and a value that does not open is tried once more with the store's key.

The outer seal is used instead of `Account.save(key)` because one place then covers both the
direct and the mTLS session formats, and the login worker process never needs the key. The
inner all-zero layer adds nothing once the outer key is protected.

### Where the key lives

| Platform | Store | Entry |
|---|---|---|
| Linux desktop | Secret Service default collection (GNOME Keyring, KWallet). A locked collection is not unlocked by Bridge | service `io.silentsuite.bridge.session.v1.<key id>`, user `bridge` |
| macOS | login Keychain | same |
| Windows | Credential Manager, persisted for this machine (not roamed) | same |
| Headless / Docker | the file named by `SILENTSUITE_SESSION_KEY_FILE` | one key for all accounts; the key id still binds each session |

### Headless and Docker fallback

Bridge never falls back to the old format without saying so:

- With the switch on and no usable credential store (no Secret Service on the session bus, a
  locked collection, an unsupported platform), Bridge leaves sessions in the old format, signs
  in new accounts in the old format, and logs at every start: "Session key protection is on,
  but the credential store is unavailable; sessions stay in the older format".
  `session_key.status()` reports `unavailable` and the dashboard shows it under the setting.
- The operator opts in to file storage by setting `SILENTSUITE_SESSION_KEY_FILE` to a file that
  holds a base64-encoded 32-byte key, for example a Docker secret under `/run/secrets/`. The
  file must be outside the data folder; Bridge refuses a key file inside it, because a copy of
  the folder would then include the key. When the variable is set, Bridge leaves the credential
  store alone. Signing out leaves both the shared file and any earlier key in the credential
  store in place.
- An unreadable, malformed or moved key file is treated like a locked credential store (below).

### Migration of an existing `credentials.json`

At startup, before sync threads start, each account whose session lacks the marker is migrated.
Bridge holds the session renewal lock and the credentials lock and reads the file again first: a
renewal in another process would otherwise find a changed session and discard its result after the
server had already replaced the old one. The account's session binding is saved in the same write,
so connected calendars stay connected.


1. Read the key for the account's key id. If none exists, create one, write it and read it back;
   a mismatch stops the migration.
2. Seal the session and unseal it in memory to confirm the round trip.
3. Save `credentials.json` through the existing atomic writer: temporary file in the same
   folder, `fsync`, `os.replace`, folder `fsync`. Other accounts and fields are unchanged.

If interrupted:

- During or after step 1: the file still holds the old session and opens as before. The next
  start finds the key under the same id and reuses it.
- During step 2: nothing was written; same as above.
- During step 3 before `os.replace`: the old file is intact. The temporary file is removed by
  the error path; a hard kill can leave a `*.tmp` file, which holds the sealed session only.
- After `os.replace` but before the folder `fsync`: after a power loss either the old or the new
  file is visible. Both open, because the key was saved first.
- Another process changed the same account: the save is refused (`CredentialsConflictError`),
  nothing is written, and the next start retries.

The invariant is: no `credentials.json` entry carries the marker unless its key was saved and
read back first.

Turning the switch off reverses this at the next start: unseal, save the old format, then delete
the key. With `SILENTSUITE_SESSION_KEY_FILE` there is no such step: after setting it while
the credential store holds the key, or removing it, sign in again.

If the folder `fsync` fails, Bridge keeps the key and logs a warning, because a power loss could
bring back the sealed file. The next start then opens that file and converts it again.

A failed folder `fsync` or an interruption after the save therefore leaves a key. Once the old
format is safely on disk that key protects nothing. The next sealed write for the same account and
profile reuses it if Bridge still uses the same credential store. With that store available,
signing out with protection on removes the key. Switching protection on and off again with
a start after each change also removes it.

### Credential store unavailable or locked when reading

- Locked or unreachable store: restoring that account fails with "Unlock the operating system
  credential store". Nothing is rewritten or deleted. Sync for the account resumes after unlock
  and the next sync attempt.
- Key missing (credential store reset, data folder copied to another user or machine): restoring
  fails with "Sign in again". The entry is not deleted automatically, since a missing collection
  can be temporary. Signing in again writes a new session; the cache rows stay usable because
  collection keys come back from the server under the same account.

### Sign-out and remove account

`logout_account` (and `remove_account`, which calls it) saves `credentials.json` without the
entry first and deletes the key second, both under the renewal lock, so a sign-in in another
process never picks up a key that is about to go. If the store is locked, Bridge cannot read the
session, so it signs out on this computer only. A key whose entry is gone is harmless. If deleting the
key fails, sign-out still succeeds and Bridge logs a warning. Bridge tries again when you next
sign out of that account in the same profile with protection on and the same credential store
available. Signing in again reuses the key id.

### Backward compatibility

- Upgrading with the switch off changes nothing.
- An older Bridge cannot read a sealed session: the SDK rejects the blob and the account asks for
  a new sign-in, which writes the old format. To downgrade without signing in again, turn the
  switch off, start Bridge once (the sessions are rewritten in the old format), then install the
  older version.
- Other `credentials.json` fields (server URL, DAV password verifier, report generation, pending
  cache cleanups) keep their format, so an older Bridge still reads them.

## Not covered

- A server sign-out the server has not confirmed yet. Its token or grant stays readable in
  `credentials.json` until the server answers, for at most 7 days. It cannot decrypt anything.
- Plaintext cache metadata in `bridge_data.db` (account email, hrefs, etags, sync tokens).
- Residue of earlier `credentials.json` versions in freed disk blocks or snapshots.
- Plaintext iCal and vCard caches kept by the DAV clients Bridge serves.
- `--install-autostart` does not capture `SILENTSUITE_SESSION_KEY_FILE`; the key file is meant for
  headless services that set their own environment.
