# macOS Calendar & Contacts

Use **Manual** setup in Internet Accounts. Paste the full HTTPS address from the [SilentSuite Bridge](./dav-bridge.md) dashboard into **Server Address**. Advanced setup can stall even when your DAV password is correct.

## Set up HTTPS on your Mac

1. [Install the Bridge](./dav-bridge.md#macos) and sign in at `http://localhost:37358/`. Save the Bridge DAV password shown after sign-in.
2. In Terminal, run the setup command.

   ```bash
   silentsuite-bridge --setup-macos-apple-accounts
   ```

3. The command opens the new certificate in **Keychain Access** and prints where it is saved. Add it to your login keychain. Open the certificate and set **Trust > Secure Sockets Layer (SSL)** to **Always Trust**.
4. Restart the running Bridge so it picks up the HTTPS settings. If it starts at login (the installer default), run this in Terminal.

   ```bash
   launchctl kickstart -k gui/$(id -u)/io.silentsuite.bridge
   ```

   If you started Bridge manually, press **Control-C** in its Terminal window and run `silentsuite-bridge` again. Starting a second copy leaves the first one serving HTTP on the same port.
5. Open the dashboard at `https://localhost:37358/` or the HTTPS address printed by the setup command. Confirm it opens without a certificate warning.

::: warning HTTPS affects the whole local bridge
After SSL setup, this bridge profile serves every configured DAV listener (loopback and remote) over HTTPS. Existing clients configured with `http://localhost:37358/` must be updated to the `https://` URL shown in the dashboard and may need to trust the same localhost certificate.
:::

## Add Contacts Account

1. In the dashboard, click **Copy** beside your account's **CalDAV/CardDAV URL**. It should look like `https://localhost:37358/you@example.com/`. Keep the port, account path and final slash.
2. Open **System Settings > Internet Accounts > Add Account**. If prompted for an email address, click **choose from a list**, scroll down and click **Add Other Account**. On older versions, choose **Other**. Select **CardDAV Account**.
3. Choose **Manual** as the account type and fill in these fields.

   | Field | What to enter |
   | --- | --- |
   | Server Address | Paste the full HTTPS DAV URL you copied |
   | User Name | Your SilentSuite account email |
   | Password | Your Bridge DAV password |

4. Click **Sign In** and check that Contacts connects.

## Add Calendar Account

Repeat the steps above to open the list of account types. Choose **CalDAV Account** and select **Manual**. Use the same full HTTPS DAV URL, account email and Bridge DAV password. Click **Sign In**.

Your SilentSuite calendars should appear in Calendar after the Bridge finishes syncing. To sync tasks, open the new CalDAV account in **Internet Accounts** and turn on **Reminders**.

## Running the Bridge at Login

To keep the SilentSuite Bridge running automatically, see the [DAV bridge guide](./dav-bridge.md) for macOS launchd configuration.

## Troubleshooting

### Where to find the Bridge logs

If the Bridge starts at login (installed with `--install-autostart`), launchd writes two log files in `~/Library/Logs/SilentSuiteBridge/`:

- `bridge.log` only has startup output, such as the `Listening:` lines.
- `bridge.error.log` has everything else: each DAV request and its status, local sign-in results, `TLS handshake failed` lines and sync messages. Despite the name, it is the main log. Check it first when Contacts or Calendar shows an error.

To watch it while you reproduce a problem, run:

```bash
tail -f ~/Library/Logs/SilentSuiteBridge/bridge.error.log
```

If you start the Bridge from Terminal instead, both kinds of output appear in that Terminal window.

When Contacts stalls during setup or first sync, look for `DAV request` lines around that time.
`target` identifies the kind of resource, `level` shows how far a request asks to search,
and `report` identifies a sync or contact lookup. Check `status` and `duration` on the
completion line. On a home or root listing, `addressbooks=0` means the returned resource
types showed no address books. If the response contains no resource type values, Bridge omits
the field.

### Connection refused

Make sure the SilentSuite Bridge is running. Open the dashboard URL shown by the bridge:

- Before SSL setup: `http://localhost:37358/`
- After SSL setup: `https://localhost:37358/`

### Certificate warning or account rejected

The certificate is valid for 398 days. After that, Calendar and Contacts stop connecting. Create a new one, trust it as in step 3 of the setup and restart the Bridge:

```bash
silentsuite-bridge --setup-macos-apple-accounts --dns-san localhost --replace-existing
```

If the certificate is newer than that:

1. Reopen **Keychain Access**.
2. Find the generated localhost certificate from `silentsuite-bridge --setup-macos-apple-accounts`.
3. Set **Trust > Secure Sockets Layer (SSL)** to **Always Trust**.
4. Restart the bridge and retry Apple Internet Accounts.

### `SSL: WRONG_VERSION_NUMBER`

A client connected using HTTP while bridge HTTPS is enabled. Enable SSL in the DAV client and use an `https://` URL. TLS fails before the request reaches the Bridge application, so an HTTPS listener cannot redirect that plaintext HTTP request; all configured listeners of one bridge profile use the same scheme.

An initial anonymous `401 Unauthorized` followed by a successful authenticated request is the normal Basic authentication challenge. An explicit `Invalid password for configured user` message is a separate credentials failure.

### Calendar shows but events are missing

macOS may limit sync to recent events. Open **Calendar > Settings > Accounts**, select your DAV account, and check the sync range.

### Sync fails with a certificate verification error on a work network

The Bridge release for macOS checks server certificates against the public roots in `/etc/ssl/cert.pem`. It does not use roots that were only added to Keychain, such as a company root for inspecting HTTPS traffic. Export that root from **Keychain Access** as a PEM file and combine it with the public roots.

```bash
cat /etc/ssl/cert.pem ~/Downloads/company-root.pem > ~/silentsuite-ca.pem
SSL_CERT_FILE=~/silentsuite-ca.pem silentsuite-bridge
```

Auto-start does not pass this variable. If the Bridge starts at login, run `silentsuite-bridge --remove-autostart` first, then start it from Terminal this way.

### A phone number still starts with `tel:`

Bridge serves simple phone numbers without the `tel:` prefix. Contacts keeps a copy it downloaded earlier until that contact changes. Edit the contact in the SilentSuite web app or on another device, and Contacts downloads the corrected number. An edit in Contacts on this Mac saves its cached copy, prefix included.

### Contacts says it cannot verify your account name or password

Try **Manual** with the full HTTPS address first. On macOS 27, **Advanced** can omit the port when it connects, even if you filled in **Port**. If you use Advanced, enter the port in both places. For example, for `https://localhost:37358/you@example.com/`, enter the following.

| Field | Value |
| --- | --- |
| Server Address | `localhost:37358` |
| Server Path | `/you@example.com/` |
| Port | `37358` |
| Use SSL | On |

Use your own account path and the port shown by Bridge. Use the same username and Bridge DAV password as in Manual setup.

### Apple Internet Accounts still fails during principal discovery

If setup stalls, note whether you tried CardDAV or CalDAV and which account type you selected. For that attempt, share only the `method`, `target`, `level` (Depth) and `status` fields from each `DAV request completed` line in order. For example, a redirect and a successful login challenge might look like this.

```text
method=PROPFIND target=well_known level=0 status=301
method=PROPFIND target=root level=0 status=401
method=PROPFIND target=root level=0 status=207
```

If a request has no completion line, mark it as unfinished. If there are no DAV requests, say so and include just the failure category from any `TLS handshake failed` line.

Keep account URLs, email addresses, passwords, authorization headers, tokens, contact and calendar data, and full logs private.
