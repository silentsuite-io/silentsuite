# Connected calendars on a manually composed stack

**Disabled source example for review only.** This file is outside the managed self-host bundle. The installer, updater and app-store packages do not support it. Distribution requires signed-image upgrade, backup and recovery tests. Leave it disabled until the deployment, user disclosures and network controls have been reviewed. The API and worker can read provider credentials and selected calendar data, including after logout.

[Operator guide](../../server/connected-calendars.md) · [Compose example](compose.yaml)

## What the example changes

Use `self-host/docker-compose.yml` as the first Compose file and this example as the last. Relative INI paths resolve against the first file. Selecting the example changes the API environment and mounts, even without the worker profile. Compose also requires the example's variables before profile selection. The `connected-calendars` profile adds the worker. Explicitly targeting the worker can activate its profile. Neither the profile nor normal startup opens the database gate.

- Pin `SILENTSUITE_SERVER_IMAGE` to the same verified release digest for both processes. PostgreSQL must be healthy and the API must finish migrations before the worker starts. The worker runs four provider processes with no published ports or automatic restart. This example excludes hosted-pass credentials and the hosted access renewal process.
- Both containers read the same private `etebase-server.ini` with PostgreSQL configuration and `secret_file = /data/secret.txt`. Keep admin, bootstrap and MFA secrets out of the INI. The worker has no API data volume. Set `CALENDAR_WORKER_SECRET_FILE` to the absolute path of a separate random Django secret used only by the worker. Never use the API secret. The worker sees its own file at the INI path.
- Set `CALENDAR_KEYRING_FILE` to the absolute path of the dedicated connected-calendar keyring shared with the API. Keep both files outside the repository, database, API data volume and ordinary backups. Use private regular files readable by UID 101, mode 0600. Both mount read-only. Back up the keyring separately with all required versions. Preserve the stable `ETEBASE_HOSTED_CALDAV_DEPLOYMENT` identity across restores.
- Set the exact HTTPS API and web origins. Keep `ETEBASE_HOSTED_CALDAV_ENABLED`, `ETEBASE_HOSTED_CALDAV_SAFE_INGRESS` and `ETEBASE_HOSTED_CALDAV_ISOLATED_EGRESS` explicitly false during review. A flag records an operator decision. Compose alone cannot enforce the network policy.

## Before commissioning

Require trusted HTTPS ingress, request limits, log redaction and no caching. Block provider egress from the API. Use firewall rules outside the worker to permit only the designated PostgreSQL and DNS endpoints and public IPv4 TCP port 443. Block all other traffic, including private and reserved destinations, metadata services, local and operator-owned addresses, and IPv6. Verify allowed and denied paths independently for both containers before attesting to isolation.

The gate opens only for an empty connected-calendar installation with valid configuration, no pending migrations, a closed gate at the expected generation and a null heartbeat. Any source, discovery, resource, operation or job blocks commissioning. An enabled gate still requires a fresh worker heartbeat for admission.

## Maintenance and recovery

1. Managed upgrades are unsupported while the gate is enabled. The updater does not manage this worker. Do not rely on a Compose command that omits the profile to stop workers.
2. For an update or backup on the **same database**, follow the [operator guide](../../server/connected-calendars.md#updates-and-backups-on-the-same-database) without a rollback: record the generation, stop and remove every worker container and confirm with `docker ps -a` that none remains. Then take the dump, or deploy the API and run migrations. When the status shows the same generation without a fresh heartbeat, start the worker with `--profile connected-calendars up -d --no-deps calendar-worker`, with `SILENTSUITE_SERVER_IMAGE` set to the API's digest. Require a fresh heartbeat within 90 seconds. Run one maintenance job at a time.
3. Before a **restore or move**, and after an incident, run `python manage.py hosted_caldav_worker --rollback` against the current database, then stop and remove every worker container. Verify that no old worker can reconnect.
4. Keep a restored database isolated. Permanently fence former workers by revoking their network access and credentials. A restored generation can match an old worker's generation. Run the same rollback command against the isolated restore **before reconnecting any service**, even if the backup was expected to be disabled.
5. Rollback can leave sources, queued work and uncertain remote outcomes. Reopening a nonempty installation is unsupported pending reviewed recovery. Do not delete records, replay writes or edit the gate to bypass this restriction.
