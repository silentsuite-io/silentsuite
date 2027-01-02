# Architecture Overview

How SilentSuite is structured and how the pieces fit together.

## High-Level Architecture

SilentSuite is a privacy-focused productivity suite built on the [Etebase protocol](https://www.etebase.com/) for end-to-end encrypted synchronization.

```
Client Devices                    Server
+------------------+         +------------------+
|  Web / Mobile    |         | Reverse Proxy    |
|                  |         |     (HTTPS)      |
|  Encrypt locally |         +--------+---------+
|  using Etebase   |                  |
|  protocol        |         +--------+---------+
|                  | ------> |  Etebase Server  |
|  Decrypt locally |         |  (encrypted sync)|
|                  |         +--------+---------+
+------------------+                  |
                             +--------+---------+
                             |  PostgreSQL      |
                             |  (stores blobs)  |
                             +------------------+
```

Etebase clients encrypt and decrypt content locally. [External sharing](../user-guide/external-sharing.md) is optional. The server keeps a readable copy of each collection you share with an outside app. For scheduling, it keeps combined busy times and bookings instead.

## Monorepo Structure

The repository is a pnpm monorepo managed by Turborepo:

| Directory | Purpose |
|---|---|
| `apps/web/` | Main web application (Next.js) |
| `packages/` | Shared packages used across apps |
| `server/` | Etebase sync server |
| `self-host/` | Docker Compose configuration for self-hosting |
| `apps/docs/` | Documentation |
| `android/` | Android sync adapter (Kotlin) |
| `bridge/` | CalDAV/CardDAV bridge daemon (Python) |
| `desktop/`, `native/`, `ios/` | Desktop and iOS code |
| `contracts/` | Shared API contracts |

## Tech Stack

| Component | Technology |
|---|---|
| **Frontend** | Next.js 15, React, Tailwind CSS |
| **Server** | Etebase protocol (Django 5.2), Docker |
| **Billing API** | Fastify, Stripe |
| **Bridge** | Python (CalDAV/CardDAV to Etebase translation) |
| **Database** | PostgreSQL 16 |
| **Reverse Proxy** | nginx, Caddy, Traefik, or similar (TLS termination) |
| **Encryption** | XChaCha20-Poly1305, Argon2 (via Etebase) |
| **Monorepo** | pnpm workspaces, Turborepo |
| **Hosting** | Cloud infrastructure, Cloudflare Workers |

## Key Design Principles

1. **Encryption is the architecture, not a feature.** There is no unencrypted sync mode. Everything is E2EE by default. External sharing adds a separate readable copy of what you choose to share.
2. **Open source by default.** All client and sync server code is open. The encryption can be audited.
3. **No lock-in.** Standard Etebase protocol, not proprietary formats. Export anytime, self-host if you want.
4. **Hosted or self-hosted.** Use the hosted service, or self-host to control the infrastructure that stores your encrypted data.
