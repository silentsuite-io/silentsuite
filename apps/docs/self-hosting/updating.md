# Updating

Restart your current self-hosted release or move a standard Compose installation to a newer verified release.

## How Versions Are Pinned

The installer sets `SILENTSUITE_SERVER_IMAGE` in `.env` using both fields from the verified `server-image.json`. The repository can change between releases. The complete reference includes `@sha256:` followed by the immutable OCI index digest.

```
SILENTSUITE_SERVER_IMAGE=<imageRepository>@<indexDigest>
```

There is deliberately no default, so Compose refuses to start rather than run an unverified image. A mutable `:version` tag is only ever used to *find* a release; `latest` is never the authority for what runs, and moving a tag cannot change your running server.

## Restarting the Version You Have

```bash
./update.sh
```

This re-pulls the image already pinned in `.env`, recreates the containers, and waits for health checks to pass. It does **not** change SilentSuite versions — the digest in `.env` is immutable by design, so `docker compose pull` is a no-op across versions.

## Upgrading to a New Version

If you manually enabled external calendar sharing on `v0.5.24-beta`, update the server first, then the app. The older server rejects the longer availability window the newer app sends. Until the app publishes again, people booking time with you may see every slot as busy.

If you use the optional backup worker, stop it before upgrading with `docker compose stop cloud-backup`. After a successful upgrade, restart it with `docker compose --profile cloud-backup up -d`.

The updater supports standard Compose installations from `v0.5.21-beta.2`,
`v0.5.22-beta`, `v0.5.23-beta`, and later compatible releases. It requires
Docker Compose v2, `jq`, and `flock`. The two named volumes and the installer’s
generated override (proxy network, web app) are supported. A custom Compose file, a changed
PostgreSQL image, and a server key stored outside `/data` are refused before
sync is interrupted. [Prepare local Compose changes and proxy connections](https://github.com/silentsuite-io/silentsuite/blob/main/self-host/SELF-HOSTING.md#upgrading-to-a-new-version) before upgrading.

If your installed updater already supports `upgrade`, choose a newer published
[release](https://github.com/silentsuite-io/silentsuite/releases) and run this from
your installation directory. Replace `vX.Y.Z` with that release’s tag, including an
ending such as `-beta`.

```bash
./update.sh upgrade --version vX.Y.Z
```

An installed updater only accepts the server settings it knows. It refuses a
release that adds others, with “The target changes the installed Compose
services or resource bindings.” It stops before taking sync offline. Use the
staged steps below for that upgrade. They are needed when you move from
`v0.6.0-beta` or earlier to a later release. Also use them when you move from
`v0.6.1-beta` to `v0.6.2-beta` or later.

Stage the published target with your installed installer, then run the updater
from the staged release. The sibling directory must be new.

```bash
bash ./install.sh --version vX.Y.Z --stage-only ../silentsuite-vX.Y.Z
bash ../silentsuite-vX.Y.Z/update.sh upgrade --install-dir "$PWD"
```

Installers up to `v0.5.24-beta` refuse releases after `v0.5.24-beta`, with “is
not a valid SilentSuite release manifest (image repository).” From those versions,
stage with the installer of the release you are moving to instead. Download it from
`https://raw.githubusercontent.com/silentsuite-io/silentsuite/vX.Y.Z/self-host/install.sh`
and save it as `../install-vX.Y.Z.sh`. Stage with it, then run the same `update.sh`
command as above.

```bash
bash ../install-vX.Y.Z.sh --version vX.Y.Z --stage-only ../silentsuite-vX.Y.Z
```

If staging stops with a message that the release is a draft or is missing files,
run the same command again. Older installers sometimes misread the release
details, and nothing is changed until every check passes.

The installer and the updater ask GitHub about the release. GitHub allows 60 such
requests per hour from one address. If they say that they could not look up the
release, or that the release publisher could not be verified, although the tag and
your connection are right, wait an hour and run the same command again. If it
still fails, don't upgrade, and open an issue.

Stage-only checks the tag, manifest, checksum and archive. The upgrade verifies
the published releases and registry images again before stopping the server.
Re-running `install.sh` in install mode is not the upgrade path. If your
installer says the bundle “does not pin PostgreSQL to the expected immutable
digest,” the shipped installer uses an older PostgreSQL pin and this procedure
cannot upgrade that installation.

The updater prints the source and target versions, Compose project and private
backup path before it takes sync offline. It preserves your PostgreSQL and server
data volumes, server key, credentials and proxy settings. Allow time for the
backup, migrations and health checks. Keep other maintenance commands, direct
Docker operations and configuration edits paused until the upgrade finishes.
Do not edit the digest in `.env` by hand.

If interrupted, repeat the same upgrade command. It resumes the original server
if the target had not started. If the target may have run a migration, the
updater instead points you to the private backup and recovery instructions.

See [Backup and Restore](./backup-and-restore.md) for recovery.

## Adding the Web App

You can add the [web app](./quick-start.md#host-the-web-app-too) to a server you already run. Upgrade to a release that includes it, then run this in the installation directory:

```bash
./update.sh enable-web-app
```

This restarts the server and database containers and keeps your data. It then prints two things:

- the routes to add to your reverse proxy
- the installation password that new accounts need

Existing accounts and app.silentsuite.io sign-in keep working. New accounts are then created in your own web app.

## Verify

```bash
docker compose ps
./verify.sh
```

All services should report `healthy`.

## Data Safety

Restarting with `./update.sh` preserves both volumes. [Back up](./backup-and-restore.md) both before maintenance. `pgdata` holds the database. `server_data` holds encrypted item files in `/data/media` and the server secret used for sign-in.
