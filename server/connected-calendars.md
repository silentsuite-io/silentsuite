# Operating connected CalDAV calendars

Connected calendars let the server sync selected provider calendars while the owner is offline. See the [user guide](../apps/docs/user-guide/connected-calendars.md) for consent, setup and recovery. This is separate from the local Bridge and outbound DAV sharing. No existing calendar, credential or Bridge binding moves automatically.

**Off by default.** The initial migration creates a disabled database gate. An operator can open it only for an empty connected-calendar installation. Starting a worker, applying migrations or setting environment flags alone cannot enable sync. Leave the feature disabled without a reviewed deployment procedure, isolated worker and current user disclosures.

## Before offering the feature

The API and worker can decrypt provider credentials, endpoints, selected calendar data and proposed changes. Events can include other people's names, addresses and meeting details. A provider receives the login and requests from the worker. Account encryption keys play no part in this flow.

Explain this access, unattended sync, Android system copies, deletion and actual backup expiry in the service's consent, privacy, security and distribution materials. Distinguish connected calendars from native encrypted collections and any separately approved sharing. A read-only connection still exposes the full selected calendar to the server.

Use the same server revision, migrated PostgreSQL database, deployment identity and keyring across API and worker processes. The worker requires Linux process isolation, trusted DNS and TLS roots. Run it separately as a non-root process without a public listener. The API does not start it. SQLite and deployments with request-dependent read or write permission hooks fail the configuration check. Inactive accounts cannot sync. Self-hosted installations outside `hosted-pass` mode need no access service.

### Hosted access

In `hosted-pass` mode the API and worker send only the authenticated account's numeric principal to `POST /internal/calendar-access` for a yes or no decision. The dedicated secret is available to both processes, including the worker that parses provider data. Give it no other permissions. Restrict service egress to that exact origin and allowlist only API and worker addresses at a dedicated ingress. Disable request logging and caching. Verify the edge and application limits together under load before enabling. Allow for two simultaneous lookups per process across all replicas and worker children. The service limits lookups to four concurrent database requests per process and 3,000 checks per minute per credential. A shared public rate limit can be lower.

Before activation, count entitled accounts with missing principal bindings in aggregate only. Affected owners should sign in again on the web to establish the binding. Never substitute a username. Check recovery and account removal with test accounts.

Access lasts at most 60 seconds from the start of the check. A denial pauses sync and defers the next scheduled attempt for an hour. Temporary failures retry after a minute. Users can still list and disconnect sources. During payment retry the server retains credentials and snapshots until disconnection or account removal, subject to normal expiry. Keep recipient sharing disabled until renewal has passed load and isolation tests.

### Access for calendar shares

With hosted calendar shares enabled, a separate child renews access for owners of active shares independently of provider polls. Provider requests can outlast the 20-second renewal window. The renewal process runs under the same supervisor and never advances the provider poll schedule. Recipients cannot trigger a lookup. If access lapses, a valid login gets HTTP 503 with a 60-second retry interval for the entire share, including calendars that still have current copies. On explicit denial, the service continues checking hourly while the share remains eligible. After renewal it can take up to an hour for availability to return. Owners can still list and revoke shares.

Before activation, test simultaneous expiries with all four provider processes busy for over 20 seconds. Repeat with three-second access responses, then an outage and recovery. Each owner normally needs one check every 40 seconds. At the four-second request limit, even five simultaneous renewals exhaust the 20-second window before database overhead. Across a 40-second period fewer than ten such checks fit. Include ordinary sign-ins, API usage, other workers and edge limits in the test. Record a supported owner count from measured results and stay below it. Monitor the count of overdue renewals and the age of the oldest overdue check without collecting identities. Investigate before that age reaches 20 seconds. A heartbeat alone cannot detect this backlog.

### Configuration checks

| Setting | Meaning |
| --- | --- |
| `ETEBASE_HOSTED_CALDAV_ENABLED` | Master configuration flag. Defaults off. |
| `ETEBASE_HOSTED_CALDAV_ORIGIN` | Public HTTPS API origin, with no path or query. |
| `ETEBASE_HOSTED_CALDAV_WEB_ORIGIN` | Exact HTTPS web origin. Keep the server CORS allowlist consistent. |
| `ETEBASE_HOSTED_CALDAV_DESKTOP` | Optional permission for the `silentsuite-desktop://app` origin. |
| `ETEBASE_HOSTED_CALDAV_SAFE_INGRESS` | Operator confirmation that the API boundary is protected. |
| `ETEBASE_HOSTED_CALDAV_ISOLATED_EGRESS` | Operator confirmation that worker network isolation has been verified. |
| `ETEBASE_HOSTED_CALDAV_DEPLOYMENT` | Stable, nonempty identity used to authenticate encrypted records. Preserve it across restarts and restores. |
| `ETEBASE_HOSTED_CALDAV_KEYRING` | Path to the dedicated private keyring file mounted read-only. |
| `ETEBASE_HOSTED_CALDAV_ACCESS_ORIGIN` | Hosted only. Trusted access service HTTPS origin on port 443. |
| `ETEBASE_HOSTED_CALDAV_ACCESS_TOKEN_FILE` | Hosted only. Absolute path to a separate read-only file owned by the service user, mode 0600, with 64 random lowercase hex characters and an optional final LF. |

The ingress and egress flags record operator checks. They do not configure a proxy or firewall.

- For `/api/v1/hosted-caldav`, preserve HTTPS and the exact API Host. Allow authenticated POST and CORS preflight. The boundary rejects cookies, queries, trailing slashes and unexpected origins. Native access without an Origin requires the native header and is limited to listing, changes, operations and operation status. Keep authentication mandatory.
- Disable caching, request and response capture, exception locals, SQL parameter logging and tracing of sensitive values. Keep tokens, provider hosts, bodies, identifiers and request paths out of logs. Limit ingress by IP and bound request sizes.
- Restrict worker traffic to required infrastructure and approved public HTTPS destinations. Block private, local, special-use and metadata destinations independently of application checks. Verify allowed and denied routes with synthetic endpoints before commissioning.
- Provider requests require a public DNS name with a usable IPv4 answer, valid TLS on port 443 and Basic authentication with an app password. The worker rejects unsafe mixed DNS answers, pins the chosen address and checks the original hostname. Discovery alone accepts one same-origin HTTPS redirect from `/.well-known/caldav` (301, 302, 307 or 308). This resolves the standard service address without forwarding credentials to a different host. The next request repeats the DNS and TLS checks. All other redirects and cross-origin DAV links are rejected. Discovery requires a readable event calendar and an identifiable principal.

## Key custody and rotation

Run management commands from the server directory in the configured server environment. File names below stand for private operator paths. Key generation creates a new file with mode `0600` and refuses to overwrite an existing one. Keep key material out of images, source control, logs and database backups. Back it up separately and test recovery in isolation.

For a new deployment only, `python manage.py hosted_caldav_keygen NEW_FILE` generates version 1. Never replace a missing production keyring with a fresh one. Restore the matching key versions and deployment identity.

For rotation, use a different destination each time.

1. Run `python manage.py hosted_caldav_keygen READERS_FILE --extend CURRENT_FILE`. Distribute the extended ring to all readers and writers. It still writes with the old version.
2. After every process can read the new version, run `python manage.py hosted_caldav_keygen WRITERS_FILE --extend READERS_FILE --activate VERSION`, substituting the new numeric key version. Switch every replica to this ring and drain older writers.
3. Run `python manage.py hosted_caldav_rotate --batch-size 16`. It re-encrypts sources, discoveries, resources, operations and the encrypted sharing records (bindings, mappings, receipts and pending changes) in committed batches and checks for remaining old versions. The allowed batch size is 1–100.
4. On interruption or failed verification, keep all readers, correct the key or writer mismatch and rerun. Keep every key needed by retained backups. Rotation does not open the deployment gate.

## Initial commissioning

The [source example](../examples/connected-calendars/README.md) is for a manually orchestrated stack. Managed installers, updates and appliance packages do not support it. Use a separate worker-only Django secret. Never mount the API's Django secret or its data volume into the worker. Before commissioning, verify the same immutable server image on both processes, run migrations, test key recovery, and prove that the network, access, capacity and disclosure requirements above are satisfied. If any check is missing, leave the gate closed.

1. Keep all workers stopped. Run `python manage.py hosted_caldav_worker --status`. Check the gate state, heartbeat freshness and generation against the intended database.
2. Only on the authorized deployment, use `python manage.py hosted_caldav_worker --enable-generation N` with the exact disabled generation you checked. This requires a cleared heartbeat and no connected sources, discoveries, events, jobs or operations. Existing native calendars can remain. A mismatch stops the command. Investigate it before doing anything else.
3. Enabling advances the generation. The API cannot admit sync until a separately started worker checks in. Verify the fresh heartbeat, then sync an isolated test calendar before offering the feature.

Each worker starts with a fixed generation. A rollback invalidates that generation. An access lookup already in progress may finish, but its result cannot renew access for a different generation.

## Worker and capacity

On a commissioned deployment, the supervisor command is `python manage.py hosted_caldav_worker`. It requires valid configuration and an already enabled database gate. It supervises four provider processes and a separate renewal process when hosted sharing is configured. Admission also requires a worker heartbeat within the last two minutes. A heartbeat alone does not establish that provider sync works.

A successful poll normally schedules the next one in 270–330 seconds. Transient errors back off from 30 seconds to an hour, honoring longer provider retry delays. After ten minutes without a successful sync, or when membership is uncertain, the last available snapshot is read-only. Check aggregate heartbeat age, poll age, pending counts, conflicts and unknown outcomes.

| Limit | Scope |
| --- | --- |
| 120 requests per minute and 5 discovery attempts per hour | Per owner |
| 64 discovery results, 5-minute selection window | Per discovery |
| 8 connected calendars | Per owner |
| 2,000 resources and 32 MiB of calendar data | Per calendar |
| 1 MiB event resource and 4 MiB XML response | Per provider response of that type |
| 16 KiB control body or 128 KiB change submission | Per API request |
| 32 queued or dispatched operations | Per calendar |
| 100,000 operation receipts | Over the lifetime of one connection |

The worker checks current access and requires strong version checks for replacements and deletions. Scheduling objects and unsupported provider extensions stay view-only. A dispatched write with an uncertain result needs read-back. Never resend it to clear a queue.

## Retention and recovery

- Discovery is tied to the initiating session. Successful connection consumes it. Expired discoveries become unusable after five minutes and cleanup removes them. Signing out does not revoke a connected calendar.
- Pause retains the source and login. Resume requires a new complete sync. A provider authentication failure stops sync and drops the stored login from the source profile. Reauthorize against the same principal and calendar. Confirmed loss of read access removes the source. Account deletion or deactivation removes dependent data.
- After 48 hours, cleanup can prune removal records that unresolved writes do not need and compact settled operations to replay digests and results. Compact receipts still count toward the cap. Unresolved operations retain more data for reconciliation. At capacity, reads continue but edits stop. Have the owner verify pending changes at the provider before disconnecting and reconnecting. Never reset the count by deleting receipts.
- Disconnect cancels queued changes. When an exchange may already have happened, the worker can check the result for up to 60 seconds. Cleanup or a later status check removes overdue disconnects. Without worker availability or keys, removal can finish with the outcome unknown. Disconnect deletes the server's connection data and leaves remote events intact. Backup copies follow the deployment's separate retention policy.
- If a keyring is unavailable, check file permissions, the deployment identity and required versions. Keep safe ingress and both origins configured so authenticated owners can still list opaque connections and disconnect them. After a restore, keep the worker isolated while checking for restored credentials, revoked access, deleted connections and previously dispatched changes. A database restore cannot rewind provider state.

## Updates and backups on the same database

A server update or backup that keeps the same database needs no rollback. Removing the worker works like a worker crash: the next worker reads back a dispatched write and never resends it. Admission closes two minutes after the last heartbeat. Queued edits wait for the next worker. Run one maintenance job at a time.

1. Run `python manage.py hosted_caldav_worker --status` and record the generation.
2. Stop and remove every worker container. Confirm that none exists, including stopped ones.
3. Take the dump, or deploy the API and apply migrations.
4. Wait until `--status` reports the gate enabled at the recorded generation without a fresh heartbeat. A removed worker's last heartbeat stays fresh for up to two minutes. Then start one worker on the API's image digest.
5. Within 90 seconds, `--status` must report a fresh heartbeat. Otherwise stop and remove the worker and investigate.

## Stop admission and roll back

Run `python manage.py hosted_caldav_worker --rollback` against the deployment database before stopping the worker. This closes the database gate, clears its heartbeat, changes the generation and invalidates earlier work. It removes discoveries and disconnecting sources, denies queued writes and marks dispatched writes unknown. Other connections and their encrypted data remain. The command sends no provider requests and cannot recall an in-flight write.

Roll back before a restore, a move to another database and after an incident. Verify the gate is closed. Stop and remove every worker. Never run a managed upgrade with the worker or feature enabled. Keep the schema, deployment identity, keyring and protected management routes. Changing one replica's settings or waiting for the heartbeat to expire leaves other workers running.

Keep a restored database isolated. Permanently block former workers at the network and credential boundaries because a restore can reuse a generation. Run the rollback command against the isolated restore before reconnecting any service. A nonempty installation cannot be reopened with the initial commissioning command. It needs a separately reviewed recovery procedure that reconciles outstanding operations with the provider. Do not delete records to pass the empty-installation check.
