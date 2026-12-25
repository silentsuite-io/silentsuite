import { execFileSync } from 'node:child_process'
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { parse } from 'yaml'

// The Umbrel community app store is rendered from self-host/umbrel/silentsuite by
// scripts/umbrel-community-store-render.py. Umbrel requires the app id to start with the store
// id and derives container hostnames from it; everything else must stay identical to the package.

const repoRoot = resolve(__dirname, '../../../../..')
const packageDir = resolve(repoRoot, 'self-host/umbrel/silentsuite')
const out = mkdtempSync(join(tmpdir(), 'umbrel-store-'))
execFileSync('python3', [resolve(repoRoot, 'scripts/umbrel-community-store-render.py'), out])
afterAll(() => rmSync(out, { recursive: true, force: true }))

const store = parse(readFileSync(join(out, 'umbrel-app-store.yml'), 'utf8')) as { id: string; name: string }
const appFolders = readdirSync(out).filter((name) => statSync(join(out, name)).isDirectory())
const appId = appFolders[0]
const appDir = join(out, appId)
const manifest = parse(readFileSync(join(appDir, 'umbrel-app.yml'), 'utf8')) as Record<string, any>
const composeText = readFileSync(join(appDir, 'docker-compose.yml'), 'utf8')
const exportsText = readFileSync(join(appDir, 'exports.sh'), 'utf8')
const varPrefix = `APP_${appId.toUpperCase().replaceAll('-', '_')}_`

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? files(path) : [path]
  })
}

describe('Umbrel community app store', () => {
  it('follows the community store layout', () => {
    expect(store).toEqual({ id: 'silentsuite', name: 'SilentSuite' })
    expect(appFolders).toEqual(['silentsuite-silentsuite'])
    expect(appId.startsWith(`${store.id}-`)).toBe(true)
    expect(manifest.id).toBe(appId)
  })

  it('points the icon at a file in this repository', () => {
    const prefix = 'https://raw.githubusercontent.com/silentsuite-io/silentsuite/main/'
    expect(manifest.icon.startsWith(prefix)).toBe(true)
    expect(existsSync(resolve(repoRoot, manifest.icon.slice(prefix.length)))).toBe(true)
  })

  it('uses the store app id for hostnames and exported variables', () => {
    const compose = parse(composeText) as { services: Record<string, any> }
    expect(compose.services.app_proxy.environment.APP_HOST).toBe(`${appId}_router_1`)
    const exported = [...exportsText.matchAll(/^export (\w+)=/gm)].map((match) => match[1])
    expect(exported.length).toBeGreaterThan(0)
    for (const name of exported) expect(name.startsWith(varPrefix)).toBe(true)
    const used = new Set([...composeText.matchAll(/\$\{(APP_\w+)\}/g)].map((match) => match[1]))
    for (const name of used) {
      if (name !== 'APP_DATA_DIR' && name !== 'APP_PASSWORD') expect(exported).toContain(name)
    }
    for (const path of files(appDir)) {
      expect(readFileSync(path, 'utf8')).not.toMatch(/(?<![\w-])silentsuite_(router|web|server|postgres)_1\b/)
    }
  })

  it('is otherwise identical to the Umbrel package', () => {
    const sourceFiles = files(packageDir).map((path) => relative(packageDir, path)).sort()
    expect(files(appDir).map((path) => relative(appDir, path)).sort()).toEqual(sourceFiles)
    for (const rel of sourceFiles) {
      const undone = readFileSync(join(appDir, rel), 'utf8')
        .replace(/^id: .*\nicon: .*$/m, 'id: silentsuite')
        .replaceAll(`${appId}_`, 'silentsuite_')
        .replaceAll(varPrefix, 'APP_SILENTSUITE_')
        .replaceAll(`app-${appId}-seed-`, 'app-silentsuite-seed-')
        .replace(/^submission: https:.*$/m, 'submission: ""')
      expect(undone, rel).toBe(readFileSync(join(packageDir, rel), 'utf8'))
    }
  })
})

// An update must reach apps installed from the store version published before it. umbrelOS
// copies data/ only at install; an update copies just the files named below (app-script
// "update" in getumbrel/umbrel). The fixture is that published v0.5.26-beta package without
// data/, whose scripts and router configuration are replaced here by recognisable stand-ins.
describe('updating an installation of the published v0.5.26-beta store package', () => {
  const published = resolve(__dirname, 'fixtures/umbrel-store-v0.5.26-beta')
  const installed = mkdtempSync(join(tmpdir(), 'umbrel-installed-'))
  afterAll(() => rmSync(installed, { recursive: true, force: true }))

  const OLD = '# installed with v0.5.26-beta'
  const oldRuntimeFiles = ['data/router/default.conf', 'data/bootstrap/init.sh', 'data/bootstrap/server-start.sh']
  const userData = {
    'data/postgres/pgdata/PG_VERSION': '16\n',
    'data/server/secret.txt': 'installed server key\n',
    'data/server/media/chunk': 'encrypted chunk\n',
    'data/server-config/etebase-server.ini': 'written by init\n',
  }

  cpSync(published, installed, { recursive: true })
  for (const [rel, text] of [...oldRuntimeFiles.map((rel) => [rel, OLD]), ...Object.entries(userData)]) {
    mkdirSync(join(installed, rel, '..'), { recursive: true })
    writeFileSync(join(installed, rel), text)
  }

  const services = () =>
    (parse(readFileSync(join(installed, 'docker-compose.yml'), 'utf8')) as { services: Record<string, any> }).services
  const mounts = (service: Record<string, any>) =>
    ((service.volumes ?? []) as string[]).map((volume) => volume.replace('${APP_DATA_DIR}/', '').split(':'))

  // What a container starts: its command line plus every packaged file mounted into it.
  function startup(name: string): string {
    const service = services()[name]
    const mounted = mounts(service).flatMap(([source]) =>
      oldRuntimeFiles.filter((rel) => rel.startsWith(`${source}/`)).map((rel) => readFileSync(join(installed, rel), 'utf8')))
    return [...(service.entrypoint ?? []), ...mounted].join('\n').replaceAll('$$', '$')
  }

  // Runs exports.sh the way umbrelOS does; each value shows the label it is derived from.
  function secrets(): string {
    return execFileSync('bash', ['-c', `derive_entropy() { printf 'derived:%s' "$1"; }; . "$0"; env | grep ^APP_ | sort`,
      join(installed, 'exports.sh')], { env: { PATH: process.env.PATH }, encoding: 'utf8' })
  }

  const state = () => ({
    secrets: secrets(),
    secretUse: Object.values(services()).map(({ environment }) =>
      Object.entries(environment ?? {}).filter(([, value]) => /^\$\{\w+\}$/.test(String(value)))),
    database: services().postgres.environment,
    data: ['init', 'server', 'postgres'].map((name) =>
      mounts(services()[name]).filter(([source]) => source !== 'data/bootstrap')),
  })

  const before = { startup: ['router', 'init', 'server'].map(startup), ...state() }
  const oldVersion = parse(readFileSync(join(installed, 'umbrel-app.yml'), 'utf8')).version

  for (const name of readdirSync(appDir)) {
    if (['docker-compose.yml', 'exports.sh', 'torrc', 'hooks', 'umbrel-app.yml'].includes(name) || name.endsWith('.template')) {
      cpSync(join(appDir, name), join(installed, name), { recursive: true })
    }
  }

  it('is offered by umbrelOS, which compares the two version strings', () => {
    expect(manifest.version).not.toBe(oldVersion)
  })

  it('starts the new scripts and router configuration instead of the installed ones', () => {
    for (const text of before.startup) expect(text).toContain(OLD)
    for (const name of ['router', 'init', 'server']) expect(startup(name), name).not.toContain(OLD)
    expect(startup('router')).toContain(`proxy_pass http://${appId}_server_1:3735;`)
    expect(startup('router')).toContain(`proxy_pass http://${appId}_web_1:3000;`)
    expect(startup('init')).toContain(`host = ${appId}_postgres_1\n`)
    expect(startup('server')).toContain('exec uvicorn etebase_server.asgi:application')
  })

  it('mounts only folders that the old installation already has', () => {
    for (const service of Object.values(services())) {
      for (const [source] of mounts(service)) expect(existsSync(join(installed, source)), source).toBe(true)
    }
  })

  it('keeps the data folders, their mount points and every derived secret', () => {
    const { startup: _, ...unchanged } = before
    expect(state()).toEqual(unchanged)
    expect(unchanged.secrets).toContain('derived:')
    for (const [rel, text] of Object.entries(userData)) {
      expect(readFileSync(join(installed, rel), 'utf8'), rel).toBe(text)
    }
  })
})
