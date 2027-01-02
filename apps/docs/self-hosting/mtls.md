# Mutual TLS

Use mutual TLS (mTLS) to require an enrolled device to present a client certificate before it can reach your self-hosted SilentSuite server. Set this up on the TLS reverse proxy. Each device still signs in with its SilentSuite account.

## Device certificates

Keep the client CA private key offline, for example on an encrypted removable drive. Issue a separate key and certificate for each device, with the `clientAuth` extended key usage. Never copy one device key to another device.

Create the client CA once:

```sh
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes \
    -keyout client-ca-key.pem -out client-ca.pem -days 3650 \
    -subj "/CN=SilentSuite device CA" \
    -addext "basicConstraints=critical,CA:TRUE" \
    -addext "keyUsage=critical,keyCertSign,cRLSign"
```

Issue one device certificate:

```sh
printf 'basicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=clientAuth\n' > device.ext
openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes \
    -keyout device-key.pem -out device.csr -subj "/CN=laptop"
openssl x509 -req -in device.csr -CA client-ca.pem -CAkey client-ca-key.pem \
    -days 365 -out device-cert.pem -extfile device.ext
chmod 600 device-key.pem
cat device-cert.pem client-ca.pem > device-chain.pem
openssl pkcs12 -export -inkey device-key.pem -in device-cert.pem \
    -certfile client-ca.pem -out device.p12
```

`device-chain.pem` and `device-key.pem` are the PEM pair. `device.p12` holds the same identity as one password-protected PKCS#12 file for Android, browsers and the Bridge. If an older Android version refuses the file, export it again with `-legacy`. If you issue device certificates from an intermediate CA, put the intermediate certificate in the chain and the PKCS#12 file instead of `client-ca.pem`.

## Reverse proxy

Give the reverse proxy the client CA certificate and a list of the device certificates you allow. Keep using a server certificate that clients trust for your hostname.

For Caddy, you need version 2.10.1 or later. Check with `caddy version`. Debian and Ubuntu often ship an older one; then use [Caddy's own packages](https://caddyserver.com/docs/install).

Add `tls` to your existing site block. Put each permitted `device-cert.pem` into `allowed-devices.pem`, one after another. Mount both files where Caddy can read them. Keep the sync server reachable only through the proxy.

```text
sync.example.com {
    tls {
        client_auth {
            mode require_and_verify
            trust_pool file /etc/caddy/client-ca.pem
            verifier leaf {
                file /etc/caddy/allowed-devices.pem
            }
        }
    }
    reverse_proxy 127.0.0.1:3735
}
```

Caddy first checks that the certificate comes from the client CA, then that it is in the allowed list. Check the configuration, then reload it. Caddy reads the PEM files only when it loads the configuration, so use `--force` when only a PEM file changed:

```sh
caddy validate --config /etc/caddy/Caddyfile
caddy reload --config /etc/caddy/Caddyfile --force
```

Verify that the endpoint rejects a connection without a client certificate and responds with a valid one.

```sh
curl https://sync.example.com/api/v1/authentication/is_etebase/
curl --cert device-chain.pem --key device-key.pem \
    https://sync.example.com/api/v1/authentication/is_etebase/
```

The first command must end with an error such as `certificate required`. The second must answer without one.

Caddy still gets and renews the server certificate automatically. Client authentication only applies to TLS connections to your site, so keep the ACME challenge reachable: port 80 for the HTTP challenge, or a DNS challenge with your DNS provider.

Android connects over HTTP/1.1 when it uses a client certificate, because HTTP/2 does not allow the proxy to ask for a certificate after the request path is known. Caddy keeps HTTP/1.1 enabled by default. If you set the `protocols` option, keep `h1` in it.

### Remove a lost device

1. Delete the device's certificate from `allowed-devices.pem`. Keep the `verifier` block. To block every device, deny access in Caddy until devices are enrolled again; an empty list is not a valid way to do that.
2. Run `caddy validate` and `caddy reload --force` as above.
3. For an urgent cutoff, restart Caddy so that connections that are already open, and TLS sessions that could be resumed, end as well.
4. Check with `curl` that the removed certificate fails on a new connection and that a remaining device still works.

Without the allowed list, any certificate from the client CA is accepted, including a lost one. Caddy's file trust pool does not read revocation lists. In that case create a new client CA, issue new certificates for the remaining devices and replace the old CA in Caddy.

Forgetting a certificate selection in SilentSuite or the Bridge does not revoke it. Remove it on the proxy.

## Client certificates on Android {#android}

1. Import the device identity, including its private key, as a PKCS#12 client certificate in Android's credential settings.
2. In SilentSuite, tap **Own server**, enter the HTTPS server URL and tap **Continue**.
3. Tap **Choose client certificate** and select the identity in Android's certificate picker. Then sign in normally.

SilentSuite remembers the selected KeyChain identity for that HTTPS hostname and port and uses it for background sync. Every account on that hostname and port shares it. When the server uses a private CA, make sure SilentSuite trusts the server certificate.

To replace or remove the selection later, open **Settings › Advanced › Client certificate**. Removing the selection keeps the identity in Android's credential storage and keeps your account signed in. The next sync uses the new choice.

If background sync fails because the server needs a certificate or rejected the selected one, SilentSuite shows a notification. Tap it to open **Client certificate** and choose a valid identity. Unsynced changes stay on the device and sync after that.

## Client certificates for the desktop Bridge {#desktop-bridge}

The Bridge uses one client identity for one server URL. Add it to `settings.json` in the Bridge data directory. That is `~/.local/share/silentsuite-bridge` on Linux, `~/Library/Application Support/silentsuite-bridge` on macOS and `%LOCALAPPDATA%\silentsuite\silentsuite-bridge` on Windows. Use either a PKCS#12 file:

```json
{
  "clientCertServerUrl": "https://sync.example.com",
  "clientPkcs12File": "/home/me/certificates/device.p12"
}
```

or as a PEM certificate chain and an unencrypted PEM private key:

```json
{
  "clientCertServerUrl": "https://sync.example.com",
  "clientCertFile": "/home/me/certificates/device-chain.pem",
  "clientKeyFile": "/home/me/certificates/device-key.pem"
}
```

Keep the other entries in `settings.json`. Save the PKCS#12 password in the operating system credential store, then restart the Bridge:

```sh
silentsuite-bridge --save-client-certificate-password
```

The command asks for the password, checks that it opens the configured file, and saves it for this server and this file only. Auto-start then works without a password in the environment. After you replace the file, run the command again. To remove the saved password, run `silentsuite-bridge --forget-client-certificate-password`. If the credential store is locked, the Bridge says that removal is pending and tries again at the next start.

Use the same server URL when adding or signing in to the account. Accounts that signed in before the certificate was configured must sign in again. The Bridge keeps each session tied to the server it authenticated to; changing the server URL does not move a session. The **Advanced** section of the dashboard sign-in form says whether a client certificate is configured for the server URL you entered. Configure the certificate in `settings.json`, not in the dashboard.

The Bridge reads these settings when it starts. Restart it after you add, change or remove them.

### File permissions

On Linux and macOS the private key or PKCS#12 file must belong to the user that runs the Bridge and have mode `0400` or `0600`. The certificate chain may be readable by others. The Bridge refuses other keys with a message that names the file.

::: warning Upgrading
On POSIX systems, Bridge now rejects existing and new client keys and PKCS#12 files unless the user running Bridge owns them and their mode is 0400 or 0600. Check ownership and run `chmod 600 /path/to/device-key.pem` before upgrading. For a PKCS#12 file, run `chmod 600 /path/to/device.p12`. Then restart the Bridge.
:::

On Windows the Bridge does not check file permissions. Keep the files in your own user profile folder.

### Environment variables

Environment variables replace all client certificate settings from `settings.json` for one run. This is useful for testing or for a service manager:

```sh
export SILENTSUITE_BRIDGE_MTLS_SERVER_URL=https://sync.example.com
export SILENTSUITE_BRIDGE_MTLS_CERT=/path/to/device-chain.pem
export SILENTSUITE_BRIDGE_MTLS_KEY=/path/to/device-key.pem
export NO_PROXY="${NO_PROXY:+$NO_PROXY,}127.0.0.1"
silentsuite-bridge
```

Use `SILENTSUITE_BRIDGE_MTLS_PKCS12` instead of the certificate and key for a PKCS#12 file. `SILENTSUITE_BRIDGE_MTLS_PKCS12_PASSWORD` supplies its password for this run only. On its own it unlocks the PKCS#12 file from `settings.json`. A wrong password fails; the Bridge never falls back to the saved one. The Bridge removes the variable from its environment at startup, so its helper processes never see it. Set `SSL_CERT_FILE` to a PEM CA bundle if needed to verify the upstream server certificate.

The Bridge's Etebase SDK connects through a private listener on loopback, and the Bridge presents the client identity on its upstream HTTPS connection. Keep `127.0.0.1` in `NO_PROXY`. If your environment also sets lowercase `no_proxy`, add it there too. Your local CalDAV/CardDAV client continues to use its Bridge credentials.

## Web app

Serve the web app and the sync API on the **same HTTPS origin**. The browser uses its installed client identity for both page loads and sync requests. The hosted app at `app.silentsuite.io` accesses self-hosted servers cross-origin, where browser rules for client certificates on preflight requests vary.

Let the installer run the web app on your server, or [add it later](./updating.md#adding-the-web-app). Then replace the single `reverse_proxy` line in the Caddy site above with the two `handle` blocks from [Host the web app too](./quick-start.md#host-the-web-app-too). Keep the same TLS client authentication settings.

Install the client identity in the browser or operating system certificate store, then open `https://sync.example.com` and select that identity if prompted.

### iPhone and iPad

Install the device's PKCS#12 client identity (`.p12` or `.pfx`) through a configuration profile or device management. Open your self-hosted URL in Safari and select the identity if prompted. Safari can access identities installed this way. [Apple's certificate deployment guide](https://support.apple.com/guide/deployment/distribute-certificates-depcdc9a6a3f/web) · [Apple's Safari client identity guidance](https://developer.apple.com/forums/thread/757401)

This gives you browser access to SilentSuite. Native iOS Calendar, Contacts, and Reminders sync is [outside the current iOS support](../user-guide/apps/ios.md). Client certificate selection in the Home Screen web app has not been verified.
