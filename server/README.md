# SilentSuite Server

End-to-end encrypted sync server for calendar, contacts, and tasks. Built on the [Etebase](https://www.etebase.com) protocol.

**Private Sync, By Design.**

## What is this?

SilentSuite Server is the backend component of [SilentSuite](https://silentsuite.io), a privacy-focused sync service. It stores your calendar events, contacts, and tasks as encrypted blobs. Encryption keys stay on your devices. [External sharing](https://docs.silentsuite.io/user-guide/external-sharing) is optional. The server keeps a readable copy of each collection you share with an outside app. For scheduling, it keeps combined busy times and bookings instead.

This project is based on the [Etebase server](https://github.com/etesync/server) by the EteSync contributors, modified and maintained by the SilentSuite team. See [NOTICE](./NOTICE) for attribution details.

## Architecture

```
┌─────────────┐         ┌──────────────────┐
│  Client App  │  E2EE   │ SilentSuite      │
│  (calendar,  │ ──────> │ Server           │
│   contacts,  │         │                  │
│   tasks)     │ <────── │ Stores encrypted │
└─────────────┘  sync    │ blobs only       │
                         └──────────────────┘
                                │
                         ┌──────┴──────┐
                         │  Database   │
                         │  (SQLite /  │
                         │  PostgreSQL)│
                         └─────────────┘
```

The server implements the Etebase protocol. Data synced through Etebase is encrypted client-side before transmission. The server stores and syncs encrypted data without the ability to decrypt it.

## Session renewal

Apply the server migrations and update all server workers before clients begin
requesting renewable sessions.

Clients can opt in by adding `?refreshable=true` to the existing signed
MessagePack `POST /api/v1/authentication/login/` request. The response adds
`refreshToken` alongside the existing `token` and `user` fields. A missing
`refreshToken` means the client should use standard Etebase sign-in on expiry.

To replace an access token, send a bodyless
`POST /api/v1/authentication/refresh_session/` with
`Authorization: Refresh <refreshToken>`. The MessagePack response returns
`token` and `refreshToken`. Each successful renewal replaces both credentials
and invalidates WebSocket tickets issued under the previous access token.
Clients should serialize renewal for each session and save both replacement
credentials together. An invalid or already-used refresh credential returns
HTTP 401.

The refresh credential can be used while the access token is valid and for up
to 30 days after its current expiry. Normal authenticated requests continue to
extend the access token's idle expiry. Clients can use either credential with
`POST /api/v1/authentication/logout/` while that credential is valid. Deleting
the server session revokes both credentials, and inactive accounts cannot renew.
A password change also revokes refresh credentials, including the one held by
the caller if its access token is retained.

## Purging deleted items

The server stores when it received each deletion. `POST /api/v1/collection/<uid>/item/purge/` lets
the owner of a collection remove older versions only when the deletion is more than 30 days old and
the deletion itself holds no content. Set `ETEBASE_ITEM_PURGE_ENABLED=false` to refuse these requests (404).
In hosted plan mode the route also requires the hosted web origin, the current client marker (`web-v1`)
and an explicit `ETEBASE_HOSTED_ITEM_PURGE_SCOPE` (one sync user ID or `all`). An unset scope disables it.
These rollout checks supplement authentication and ownership checks. Only the client can identify address books.

## Requirements

- Python 3.10+
- pip

## Quick Start (Docker)

For the Docker Compose setup, follow the [self-hosting guide](../self-host/SELF-HOSTING.md).

## Quick Start (from source)

```bash
git clone https://github.com/silentsuite-io/silentsuite.git
cd silentsuite/server

# Set up Python environment
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt

# Copy and edit the config
cp etebase-server.ini.example etebase-server.ini
# Edit etebase-server.ini: set ALLOWED_HOSTS, MEDIA_ROOT, DEBUG=false

# Initialize the database
python manage.py migrate
python manage.py collectstatic

# Run the server
uvicorn etebase_server.asgi:application --host 0.0.0.0 --port 8000
```

For production, use a reverse proxy (nginx) with TLS in front of uvicorn.

### Billing link-proof cleanup

Billing link proofs are usable for 120 seconds. Each account is limited to one
Billing proof row and at most one issuance per second; after that interval a new
proof replaces the prior row whether it was consumed or still outstanding. The
web retries issuance once after a lost response or rate-limit response. Consumed
or expired metadata has a five-minute retention threshold.
Production operators must run the explicit cleanup command at least every five
minutes; with that schedule, terminal proof metadata is retained for less than
ten minutes:

```bash
*/5 * * * * cd /path/to/silentsuite/server && .venv/bin/python manage.py cleanup_billing_link_proofs
```

Container deployments can invoke the same management command through their
server container. The command is idempotent and reports the number of rows it
deleted.

### Releasing a held login name

When an account changes its login email, the server keeps the old address
reserved. Nobody else can sign up with it or rename to it, and it can't be used
to sign in. The reservation stays when the account is later deleted.

Release a held name only when the owner has approved that specific case, and
only after written confirmation from the account holder (or from whoever
controlled a deleted account) that no phone or desktop Bridge is still signed in
under the old address and that no Bridge still keeps its cache. Without that
confirmation, leave the hold in place.

```bash
cd /path/to/silentsuite/server && .venv/bin/python manage.py release_held_username old@example.com --confirm-old-devices-retired
```

The command prints one line saying whether it released a hold. It refuses
without `--confirm-old-devices-retired`, and it refuses a name that is some
account's current username.

Some risk remains after a release. If a phone, desktop Bridge or Bridge cache
that still uses the old name was missed, it now points at whoever holds the name
next. A successful sign-in on it with the new holder's password, or reopening
that Bridge cache, can then reach the new holder's account.

## Configuration

Copy `etebase-server.ini.example` to `etebase-server.ini` and configure:

| Setting | Description |
|---------|-------------|
| `ALLOWED_HOSTS` | Domain(s) the server responds to (e.g., `server.silentsuite.io`) |
| `DEBUG` | Set to `false` in production |
| `MEDIA_ROOT` | Path to store user data |
| `SECRET_KEY` | Auto-generated in `secret.txt` on first run |

The config file can be placed at the repo root or at `/etc/etebase-server/etebase-server.ini`.

For advanced configuration, edit `etebase_server/settings.py` directly. See the [Django deployment checklist](https://docs.djangoproject.com/en/dev/howto/deployment/checklist/).

To disable self-registration, uncomment the following line in `etebase_server/settings.py`:

```python
ETEBASE_CREATE_USER_FUNC = "etebase_server.django.utils.create_user_blocked"
```

## Data and Backups

The server stores data in two locations:

1. **Database** (SQLite by default at `data/db.sqlite3`)
2. **Media directory** (user encrypted data at the `MEDIA_ROOT` path)

Both must be backed up regularly. For SQLite, use `sqlite3 db.sqlite3 ".backup backup.db"` for safe online backups.

## Tech Stack

| Component | Technology |
|-----------|-----------|
| Framework | Django 4.2 + Django REST Framework |
| ASGI | uvicorn |
| Protocol | Etebase (E2EE sync) |
| Database | SQLite (default), PostgreSQL (supported) |
| Language | Python 3.10+ |

## User Registration

> **Note:** Self-registration is enabled by default. This differs from the upstream Etebase server, which blocks registration by default. If you are self-hosting and want to restrict signups, see the section below.

## Roadmap

- [ ] CalDAV/CardDAV bridge (use SilentSuite with existing calendar apps)
- [ ] Web client application
- [ ] Django 5.2 LTS upgrade (4.2 EOL: April 2026)
- [ ] Production Docker Compose setup
- [ ] Test suite
- [ ] PostgreSQL as default database
- [ ] Health check endpoint
- [ ] Admin dashboard for self-hosters

## License

This project is licensed under the [GNU Affero General Public License v3.0](./LICENSE) (AGPL-3.0).

Based on [Etebase Server](https://github.com/etesync/server) by the EteSync contributors. See [NOTICE](./NOTICE) for full attribution.

In simple terms: you can use, modify, and self-host this server freely. If you modify the server code and offer it as a network service, you must make your modified source code available to users of that service.

## Links

- **Website:** [silentsuite.io](https://silentsuite.io)
- **Etebase protocol:** [etebase.com](https://www.etebase.com)
- **Original project:** [github.com/etesync/server](https://github.com/etesync/server)

### Optional external DAV sharing

External sharing is off by default. An account can share collections it owns or
administers. Losing admin access ends its shares of that collection.
One full-detail login can cover up to eight explicitly selected collections. The server stores readable copies of
shared events and tasks (CalDAV), contacts (CardDAV), and Markdown notes (WebDAV).
Collections outside the share stay end-to-end encrypted. A read-only share can
list and download items. For a read/write share, the owner app or Bridge turns
recipient changes into encrypted revisions.

Use the share URL for CalDAV and CardDAV discovery. Contact shares preserve
the original vCard 3.0 or 4.0 bytes. For notes, use the direct
collection URL shown for that notebook. Each note is a Markdown file with its
available title and modification date in YAML frontmatter, followed by the
stored body. Notes support WebDAV class 1. The item limits are 128 KiB for
events and tasks, 256 KiB for contacts, and 512 KiB for notes. A full-detail
publication is capped at 2 MiB and 2,000 items. It expires after 90 seconds or
when a selected collection changes, and becomes available again when a
publisher sends a current snapshot.

A scheduling share covers up to eight of those calendars and puts bookings
in one of them. It stores occupied time ranges and the bookings that recipients
submit. Its published busy time stays valid until one of those calendars
changes, so it keeps working with no owner app online. The server accepts or
refuses each booking itself, counts it as busy at once in every scheduling share
covering that calendar, and keeps a readable copy until an owner app has added
it to the encrypted calendar and the booking has ended. Readable copies not yet
added are capped at 64 per share. A change to a covered calendar by an app that
does not republish makes the share show every slot as busy until one does.
An owner app that cannot republish reports the events it just wrote instead
(busy-add). Busy-add only ever adds busy time, clips each interval to the
share's coverage window, and trusts the owner's own app for the intervals of
the items it claims.
Rolling back migration `0002` requires all bookings to be copied into their
encrypted calendars. Migration `0003` requires revoking any read-only,
multi-collection full-detail, or non-event shares before rollback. Roll forward
to retain those shares. Run server code that matches the migrated schema.

Before enabling it, apply the server migrations and configure a single HTTPS
origin for the native API and external DAV routes. Install the locked server requirements so
the runtime has IANA timezone data for the owner's selected timezone. Use a
fixed worker count. Each worker can hold eight DAV writes open, and the
database admits up to 32 live full-detail intents across all workers. The DAV
rate limit is 10 requests per second per login with a burst of 100. A configured
Redis instance shares the bucket across workers. Without Redis each worker
keeps its own bucket. If a configured Redis fails or takes longer than 0.35
seconds, authenticated DAV requests get `503` with `Retry-After`; workers don't fall
back to their own buckets. Set proxy timeouts to allow the ten-second write deadline
and its response. Limit request body and header sizes at ingress.

Disable access logging for these routes at every proxy. The bundled server image
starts uvicorn with `--no-access-log` by default.
If you start uvicorn yourself, pass `--no-access-log`. Disable request, body,
header and SQL tracing that could record private material. Bypass caching for
`/outbound-caldav/`, `/.well-known/caldav`, `/.well-known/carddav` and
`/api/v1/outbound-caldav/`.
Forward the established HTTPS scheme only from the trusted TLS proxy. Then set:

```sh
ETEBASE_OUTBOUND_CALDAV_ENABLED=1
ETEBASE_OUTBOUND_CALDAV_SAFE_INGRESS=1
ETEBASE_OUTBOUND_CALDAV_ORIGIN=https://calendar.example.com
```

The safe-ingress flag records the operator's assertion about that configuration.
The application cannot inspect proxy logging or caching. Keep the existing
allowed-host configuration aligned with the HTTPS origin.

To disable sharing, remove the enablement flag and restart all server workers.
Any admitted intents expire within ten seconds. Owner revocation removes the
hosted copy, credentials and receipts for that grant. Unexpired receipts keep
opaque replay information for up to 48 hours after a successful write. Owner
polling and new admissions remove expired rows as the grant is used. Already
committed items remain in their native collections.

### Optional agent pairing

Pairing has a separate switch, off by default. It lets an agent request a DAV
login that the owner approves in the web app. Ordinary shares work with pairing
off. Pairing requires the sharing and safe-ingress settings above.

Apply the database migrations and update **all** workers with pairing off
first. Older workers don't recognise shares waiting for pickup. Route
`/api/v1/outbound-caldav/pairings` and its subpaths to the same application
with the same logging and cache exclusions. Check that the application sees
the real client address through trusted proxies only. The start and poll
endpoints accept anonymous requests and use that address for rate limits.

**Set `ETEBASE_OUTBOUND_CALDAV_WEB_ORIGIN` whenever the web app is on a
different host or port from the DAV origin.** Use the web app's HTTPS origin
without a path, query or fragment. Leave the variable unset to use
`ETEBASE_OUTBOUND_CALDAV_ORIGIN`. An empty or invalid value disables pairing.
Setting a web origin alone leaves pairing off.

For example, with DAV on `calendar.example.com` and approval on
`app.example.com`, enable pairing with these additional settings and restart
all workers.

```sh
ETEBASE_OUTBOUND_CALDAV_WEB_ORIGIN=https://app.example.com
ETEBASE_OUTBOUND_CALDAV_PAIRING_ENABLED=1
```

Check that the authenticated `GET /api/v1/outbound-caldav/capability?kinds=1`
response includes `"agentPairing": true`. The verification address should be
`https://app.example.com/settings/external-sharing`, with no code in the URL.
The owner approves each request in the web app under **Settings → Sharing → AI agents**.

To stop pairing, set `ETEBASE_OUTBOUND_CALDAV_PAIRING_ENABLED=0`, restart
all workers and drain in-flight requests. Pairing routes should return 404
and the capability should omit `agentPairing`. Existing DAV logins continue
to work until revoked. Cancel waiting shares or let their ten-minute deadline
pass and verify cleanup before re-enabling pairing or downgrading. Expiry
blocks pickup immediately, but database cleanup runs on subsequent requests.
Never run older workers or reverse the migration while staged shares remain.

### Optional hosted limits

Self-hosted servers leave both settings unset. To prepare a hosted rollout, run
the Django migrations, roll out all sync writers with enforcement disabled, then
run `python manage.py backfill_chunk_sizes`. This retryable job reads file lengths
in batches of 500. Resolve any missing files and verify a clean rerun before
enabling the checks.

Pause registration and drain in-flight signups. Run
`python manage.py snapshot_hosted_legacy` to count pre-existing sync accounts.
Reconcile the approved inventory, then run the same command with
`--apply-count N` using the confirmed total. It refuses to overwrite an existing
snapshot. With both services on one PostgreSQL database, the provisioning role
needs SELECT, INSERT and UPDATE on `public.django_etebase_hostedaccount`.
Provision each verified principal and its legacy decision in the same Billing
transaction. Once both plan settings are set, sync signup writes a
legacy marker in the new account's own transaction, so an account whose signup
never reaches Billing still has one; provisioning keeps an existing marker and
refuses a different policy. To enroll an existing account, lock its row, require legacy=true,
and clear legacy and increment revision in that transaction. Never infer legacy
from missing linkage or an unreachable service. Verify the restricted role and
both enrollment paths before resuming registration.

Set both `ETEBASE_HOSTED_PLAN_URL` (the private Billing
endpoint ending in `/internal/hosted-access`) and `ETEBASE_HOSTED_PLAN_TOKEN`
(the dedicated 64-character lowercase hex bearer credential). Use HTTPS or an
isolated local network. Missing or invalid responses block protected operations.
A 503 whose body is exactly `{"allowed":false,"undecided":true}` means the service
works but has no decision for this account. Shares from that account then count
as paused for the people who receive them, as with a Free owner. Every other
failure still blocks the request.

Free storage counts current encrypted metadata and distinct linked chunks of live
owned collections. Historical revisions stay available. Unlinked uploads have
a separate 50 MiB allowance and expire after 24 hours, reclaimed on the next
upload or by `python manage.py cleanup_hosted_uploads` in bounded batches.
Reservations expire after ten minutes. Staging allows up to 1024 files per
owner and 128 MiB for Premium and legacy accounts. The shared pool allows
4096 files and 1 GiB. Free uploads must leave at least a quarter of both
capacities available for Premium and legacy uploads. Verify throughput and
disk capacity before use.
Actual disk use includes history and staging. Check disk headroom before
enrollment. Paused shares and read-only collections keep their data and membership.
To stop admissions, pause registration and keep both settings for enrolled
users. Roll back only to a compatible service pair that honors existing grants.
Leave the additive schema and account markers in place.
