# Development Setup

Get a local SilentSuite development environment running.

## Prerequisites

| Tool | Version | Install |
|---|---|---|
| **Node.js** | 22.13+ or 24+ (not 23) | [nodejs.org](https://nodejs.org/) |
| **pnpm** | 10.34.9 | `npm install -g pnpm@10.34.9` |

## 1. Clone the Repository

```bash
git clone https://github.com/silentsuite-io/silentsuite.git
cd silentsuite
```

## 2. Install Dependencies

```bash
pnpm install
```

This installs dependencies for all packages in the monorepo.

## 3. Run the Dev Server

```bash
pnpm dev
```

This starts the web app and the documentation in development mode using [Turborepo](https://turbo.build/).

## 4. Connect a Sync Server

To sign in, the web app needs a sync server. By default it looks for one at `http://localhost:3735`. It also expects the billing service of the hosted version, which is not part of this repository.

1. Follow [Quick Start (from source)](https://github.com/silentsuite-io/silentsuite/blob/main/server/README.md#quick-start-from-source) in the server README, and use port `3735` instead of `8000`.
2. Copy `apps/web/.env.example` to `apps/web/.env.local` and set `NEXT_PUBLIC_SELF_HOSTED=true`. This turns off billing.
3. Start `pnpm dev` again.

## Monorepo Structure

SilentSuite is a pnpm monorepo managed by Turborepo:

```
silentsuite/
  apps/
    web/             # Main web application (Next.js)
    docs/            # Documentation (you are here)
  android/           # Kotlin Android sync adapter
  bridge/            # CalDAV/CardDAV bridge daemon
  packages/          # Shared packages
  server/            # Etebase sync server
  self-host/         # Self-hosting configuration (Docker Compose)
  desktop/           # Desktop app
  ios/               # iOS project
  native/            # Native code for Linux, macOS and Windows
  contracts/         # Shared API contracts
```

## Available Commands

| Command | Description |
|---|---|
| `pnpm dev` | Start all apps in development mode |
| `pnpm build` | Build all apps |
| `pnpm lint` | Lint all packages |
| `pnpm test` | Run all tests |
| `pnpm type-check` | Run TypeScript type checking |

## Troubleshooting

### `pnpm install` fails

Use the pnpm version declared in the root `package.json` `packageManager` field (currently `pnpm@10.34.9`). Install it with `npm install -g pnpm@10.34.9`.

### Port conflicts

The dev server uses port 3000 by default. If that's in use, check which app is occupying it or configure a different port.
