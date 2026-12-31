# Architecture

SilentSuite self-hosting runs two containers on a single Docker network, plus an optional third for the web app. You provide your own reverse proxy for HTTPS.

## Overview

```
    Your Server                         SilentSuite Apps
  ┌─────────────────┐
  │  Your Reverse   │◄──────────── app.silentsuite.io
  │  Proxy (HTTPS)  │              (or mobile apps)
  └────────┬────────┘              enter your server URL
           │                       in Advanced Settings
  ┌────────┴────────┐
  │   SilentSuite   │
  │     Server      │
  │      :3735      │
  └────────┬────────┘
           │
  ┌────────┴────────┐
  │  PostgreSQL 16  │
  │    (internal)   │
  └─────────────────┘
```

## Service Roles

| Service | Image | Role |
|---|---|---|
| **SilentSuite Server** | The `imageRepository` in `server-image.json` (pinned per release by digest) | Sync server built on the Etebase protocol. Handles encrypted data sync, user authentication, and the admin panel. |
| **Web app** (optional) | `silentsuite-web-selfhost`, pinned per release by digest | Serves the web app at your own domain. It stores no data and cannot reach the database. |
| **PostgreSQL** | `postgres`, pinned to the immutable OCI index digest in the installed release bundle | Stores user accounts, encrypted keys, item metadata and revision history. Existing installations keep their installed digest. Only accessible within the Docker network. |

The Compose file references no mutable image tag. The repository Compose file pins PostgreSQL 16.16-alpine to
`postgres@sha256:81e77a4833487b8132fe4b00bedd39dc3f74b8641e387f19312a48f7de218c2e`, and the server image comes from `SILENTSUITE_SERVER_IMAGE`, which the
installer writes as the release's immutable index digest. New installs use 16.16 only
once a published release bundle includes that Compose file; earlier bundles keep
the reviewed 16.9-alpine digest. Moving a tag upstream
cannot change what your instance runs.

## Network and Security

- The server and PostgreSQL run on an internal Docker bridge network (`silentsuite`).
- PostgreSQL is not exposed to the host -- only the server container can reach it.
- The SilentSuite server binds to `127.0.0.1:3735` -- not directly accessible from the network.
- You bring your own reverse proxy (Caddy, nginx, Traefik, Cloudflare Tunnel) for TLS termination, security headers and certificates. Examples for each proxy, with the recommended security headers, are in [SELF-HOSTING.md](https://github.com/silentsuite-io/silentsuite/blob/main/self-host/SELF-HOSTING.md#reverse-proxy-examples).
- Your devices encrypt sync data before upload. [External sharing](../user-guide/external-sharing.md) is optional. The server keeps a readable copy of each collection you share with an outside app. For scheduling, it keeps combined busy times and bookings instead.

## Do You Need the Web App Container?

No. The sync server is enough. Users can access SilentSuite through:

- **[app.silentsuite.io](https://app.silentsuite.io)** -- the hosted web app (works with any SilentSuite server)
- **SilentSuite mobile apps** -- available for Android. iOS is not supported yet; a native app is planned.

Both support entering a custom server URL in Advanced Settings during signup or login. This keeps your server small (2 containers).

If you would rather not depend on app.silentsuite.io, answer yes when the installer asks about the web app. It then runs on your server at your own domain. See [Host the web app too](./quick-start.md#host-the-web-app-too).

## Data Volumes

| Volume | Purpose |
|---|---|
| `pgdata` | PostgreSQL data directory |
| `server_data` | Encrypted item contents in `/data/media` and the server secret in `/data/secret.txt` by default |

Back up and restore these two named volumes together. They persist across container restarts and updates.
