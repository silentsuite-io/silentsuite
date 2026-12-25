// @vitest-environment node
/**
 * Automatic backups as a self-hoster runs them: the Compose stack with its optional worker, and a real
 * Nextcloud in the same private network.
 *
 * Runs only in .github/workflows/ci-cloud-backup-selfhost.yml, which starts both and names the folder of the
 * stack in SELFHOST_DIR. The tests build on each other, in this order.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import {
  COLLECTION_TYPE_CALENDAR, COLLECTION_TYPE_CONTACTS, COLLECTION_TYPE_NOTES, COLLECTION_TYPE_PREFERENCES, COLLECTION_TYPE_TASKS,
  cloudBackupTargetDigest, decodeMfaResponse, deleteItem, encodeLoginEmailChangeRequest, encodeMfaRequest,
  signCloudBackupConnect, signMfaAction, signUp, updateItem, type CloudBackupTarget, type MfaFactor,
} from '@silentsuite/core'
import {
  MIB, addCollection, addItem, contact, event, inBackup, keepKeyPinsInMemory, longText, onServer, task,
  type Account, type Item, type State,
} from './accounts'

const STACK = process.env.SELFHOST_DIR ?? ''
const SERVER = 'http://127.0.0.1:3735'
const NEXTCLOUD = process.env.CLOUD_BACKUP_NEXTCLOUD_URL ?? ''
const SERVER_SOURCE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../server')
const BACKUP = /^silentsuite-backup-\d{8}T\d{6}Z-[0-9a-f]{12}\.ssbackup$/

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 })

/** Runs the server's own Python code on this machine. */
const python = (code: string, ...args: string[]) => execFileSync(
  'python', ['-c', `import django; django.setup()\n${code}`, ...args], { cwd: SERVER_SOURCE, encoding: 'utf8' }).trim()

interface Cloud { user: string; password: string; appPassword: string }

/** A new Nextcloud user with an app password, made by the helper of the Nextcloud interop test. */
const newCloud = (): Cloud => JSON.parse(python(`
import json
from etebase_server.cloud_backup.test_nextcloud_interop import Nextcloud
cloud = Nextcloud()
print(json.dumps({"user": cloud.user[0], "password": cloud.user[1], "appPassword": cloud.app_password()}))
`))

async function inCloud(cloud: Cloud, method: string, route: string, init: { password?: string; headers?: Record<string, string>; body?: string } = {}) {
  const login = Buffer.from(`${cloud.user}:${init.password ?? cloud.password}`).toString('base64')
  const response = await fetch(NEXTCLOUD + route, { method, body: init.body, headers: { Authorization: `Basic ${login}`, 'OCS-APIRequest': 'true', ...init.headers } })
  expect(response.ok, `${method} ${route}: ${response.status}`).toBe(true)
  return Buffer.from(await response.arrayBuffer())
}

const folder = (cloud: Cloud) => `/remote.php/dav/files/${cloud.user}/SilentSuite-Backups/`

async function filesIn(cloud: Cloud): Promise<string[]> {
  const listing = (await inCloud(cloud, 'PROPFIND', folder(cloud), { headers: { Depth: '1' } })).toString('utf8')
  return [...listing.matchAll(/<d:href>([^<]*)<\/d:href>/g)].map(([, href]) => decodeURIComponent(href!.split('/').pop()!)).filter(Boolean).sort()
}

/** The bare address the user types. Only the worker resolves it, inside the private network. */
const target = (cloud: Cloud): CloudBackupTarget =>
  ({ kind: 'webdav', url: 'http://nextcloud', username: cloud.user, password: cloud.appPassword, nextcloud: true })

interface Config { state: string; error: string; damaged: number; fileCount: number; lastSuccessAt: string | null; lastSize: number | null; nextRunAt: string | null }

async function api(account: Account, method: string, route: string, body?: Uint8Array) {
  const response = await fetch(`${SERVER}/api/v1/${route}`, {
    method,
    headers: { Accept: 'application/msgpack', Authorization: `Token ${account.authToken}`, ...(body ? { 'Content-Type': 'application/msgpack' } : {}) },
    body: body as BodyInit | undefined,
  })
  const bytes = new Uint8Array(await response.arrayBuffer())
  return { status: response.status, body: (bytes.length ? decodeMfaResponse(bytes) : null) as any }
}

/** Connects like the app: signs the target with the login key and posts both. Keeps one file. */
async function connect(account: Account, wanted: CloudBackupTarget, mfa?: MfaFactor, posted: object = {}) {
  const proof = await signCloudBackupConnect(account, await cloudBackupTargetDigest(wanted), mfa)
  // The encoder takes any msgpack value; its type lists only the bodies of the 2FA routes.
  const body = encodeMfaRequest({ ...proof, target: wanted, intervalDays: 1, keep: 1, ...posted } as unknown as Record<string, string>)
  return api(account, 'PUT', 'cloud-backup/', body)
}

const configOf = async (account: Account): Promise<Config | null> => (await api(account, 'GET', 'cloud-backup/')).body.config

/** Waits until the worker has ended a run that this says is the expected one. */
const ended = (account: Account, expected: (config: Config) => boolean) => vi.waitFor(async () => {
  const config = await configOf(account)
  if (!config || !expected(config)) throw new Error(`still ${JSON.stringify(config)}`)
  return config
}, { timeout: 120_000, interval: 1000 })

const rowsStored = () => execFileSync('docker', ['compose', 'exec', '-T', 'postgres', 'psql', '-U', 'silentsuite', '-Atc',
  'select (select count(*) from cloud_backup_backupconfig), (select count(*) from cloud_backup_backupfile)'], { cwd: STACK, encoding: 'utf8' }).trim()

/** Status codes of the worker's requests so far. Only the worker uses this address of the folder. */
function workerRequests(): string[] {
  const { stdout } = spawnSync('docker', ['logs', 'nextcloud'], { encoding: 'utf8', maxBuffer: 64 * MIB })
  return [...stdout.matchAll(/"\w+ \/remote\.php\/webdav\/SilentSuite-Backups\/\S* HTTP\/1\.1" (\d{3})/g)].map(([, status]) => status!)
}

describe.skipIf(!STACK)('automatic backups on a self-hosted server', () => {
  const id = randomUUID().slice(0, 8)
  const password = `alice before ${id}`
  const newPassword = `alice after ${id}`
  const state: State = {}
  let account: Account
  let cloud: Cloud
  let journal: Awaited<ReturnType<typeof addCollection>>
  let draft: Item
  let old: Item
  /** Not ours, although one is named like a backup. */
  const foreign = ['holiday.jpg', 'silentsuite-backup-20200101T000000Z-0123456789ab.ssbackup']

  beforeAll(async () => {
    keepKeyPinsInMemory()
    account = await signUp(SERVER, `alice-${id}@example.com`, password)
    await addItem(account, state, await addCollection(account, state, COLLECTION_TYPE_CALENDAR, 'Home'), event('dinner', 'Dinner with Zoë 🎄', 'RRULE:FREQ=WEEKLY'))
    await addItem(account, state, await addCollection(account, state, COLLECTION_TYPE_TASKS, 'Tasks'), task('bread', 'Buy bread'))
    await addItem(account, state, await addCollection(account, state, COLLECTION_TYPE_CONTACTS, 'People'), contact('zoe', 'Zoë Ångström'))
    await addItem(account, state, await addCollection(account, state, COLLECTION_TYPE_PREFERENCES, 'Settings'), '{"theme":"dark"}')
    journal = await addCollection(account, state, COLLECTION_TYPE_NOTES, 'Journal')
    // Its parts are separate files on the server, which the worker reads from the shared volume.
    await addItem(account, state, journal, longText(MIB), { name: 'Long' })
    draft = await addItem(account, state, journal, 'First draft', { name: 'Draft' })
    old = await addItem(account, state, journal, 'Old', { name: 'Old' })
    expect(await onServer(account)).toEqual(state)
    cloud = newCloud()
  })

  /** The one backup in the folder, checked against what the account holds. */
  async function onlyBackup(opensWith: string): Promise<string> {
    const [name, ...more] = (await filesIn(cloud)).filter((file) => !foreign.includes(file))
    expect(name).toMatch(BACKUP)
    expect(more).toEqual([])
    const file = await inCloud(cloud, 'GET', folder(cloud) + name)
    expect((await configOf(account))!.lastSize).toBe(file.length)
    expect(await inBackup(file, opensWith)).toEqual(state)
    return name!
  }

  /** Waits for a complete backup newer than the last one. */
  async function nextBackup(start: () => Promise<{ status: number }>): Promise<Config> {
    const before = (await configOf(account))?.lastSuccessAt ?? null
    expect((await start()).status).toBe(204)
    return ended(account, ({ lastSuccessAt }) => lastSuccessAt !== before)
  }

  it('refuses a proof for another folder and a wrong signature', async () => {
    const other = await connect(account, target(cloud), undefined, { target: { ...target(cloud), url: 'http://elsewhere' } })
    expect(other).toMatchObject({ status: 400, body: { code: 'wrong_target' } })
    const forged = await connect(account, target(cloud), undefined, { signature: new Uint8Array(64) })
    expect(forged.status).toBe(401)
    expect(rowsStored()).toBe('0|0')
  })

  it('uploads a file that gives back every item', async () => {
    const config = await nextBackup(() => connect(account, target(cloud)))
    expect(config).toMatchObject({ state: 'active', error: '', damaged: 0, fileCount: 1 })
    await onlyBackup(password)
  })

  it('replaces its own file after a change and leaves other files alone', async () => {
    const previous = await onlyBackup(password)
    for (const name of foreign) await inCloud(cloud, 'PUT', folder(cloud) + name, { body: `not ours: ${name}` })
    await updateItem(account, journal, draft, 'Second draft')
    state[journal.uid]!.items[draft.uid]!.content = 'Second draft'
    await deleteItem(account, journal, old)
    delete state[journal.uid]!.items[old.uid]
    await addItem(account, state, journal, 'Later', { name: 'Later' })

    const config = await nextBackup(() => api(account, 'POST', 'cloud-backup/run/'))
    expect(config).toMatchObject({ state: 'active', fileCount: 1 })
    expect(await onlyBackup(password)).not.toBe(previous)
    for (const name of foreign) expect((await inCloud(cloud, 'GET', folder(cloud) + name)).toString()).toBe(`not ours: ${name}`)
  })

  it('stops at the first refused login', async () => {
    const files = await filesIn(cloud)
    await inCloud(cloud, 'DELETE', '/ocs/v2.php/core/apppassword', { password: cloud.appPassword })
    const requests = workerRequests()
    expect(requests).not.toEqual([])
    // A password change asks for a new backup at once.
    await account.changePassword(newPassword)
    const config = await ended(account, ({ state }) => state === 'error')
    expect(config).toMatchObject({ error: 'unauthorized', nextRunAt: null })
    expect(config.lastSuccessAt).not.toBeNull()
    // The worker looks for work every 2 seconds.
    await new Promise((resolve) => { setTimeout(resolve, 10_000) })
    expect(workerRequests().slice(requests.length)).toEqual(['401'])
    expect(await filesIn(cloud)).toEqual(files)
  })

  it('goes on after connecting again, with the new password', async () => {
    const answer = await inCloud(cloud, 'GET', '/ocs/v2.php/core/getapppassword', { headers: { Accept: 'application/json' } })
    cloud.appPassword = JSON.parse(answer.toString()).ocs.data.apppassword
    const config = await nextBackup(() => connect(account, target(cloud)))
    expect(config).toMatchObject({ state: 'active', error: '', fileCount: 1 })
    await onlyBackup(newPassword)
  })

  it('forgets the login when disconnected and leaves the files', async () => {
    const files = await filesIn(cloud)
    expect(rowsStored()).toBe('1|1')
    expect((await api(account, 'DELETE', 'cloud-backup/')).status).toBe(204)
    expect(rowsStored()).toBe('0|0')
    expect(await configOf(account)).toBeNull()
    expect(await filesIn(cloud)).toEqual(files)
  })

  it('needs the code of an account with two-factor sign-in', async () => {
    const bobPassword = `bob ${id}`
    const bob = await signUp(SERVER, `bob-${id}@example.com`, bobPassword)
    const bobState: State = {}
    await addItem(bob, bobState, await addCollection(bob, bobState, COLLECTION_TYPE_NOTES, 'Notes'), 'Hello', { name: 'Hello' })
    const enrollment = await api(bob, 'POST', 'authentication/mfa/enroll/', encodeLoginEmailChangeRequest(await signMfaAction(bob, 'mfaEnroll')))
    const { secret, enrollmentToken } = enrollment.body as { secret: string; enrollmentToken: string }
    const code = (step: number) => python(`
import base64, sys
from etebase_server.mfa import current_totp_step, totp_at
print(totp_at(base64.b32decode(sys.argv[1]), current_totp_step() + int(sys.argv[2])))
`, secret, String(step))
    const confirmed = await api(bob, 'POST', 'authentication/mfa/confirm/', encodeMfaRequest({ enrollmentToken, code: code(0) }))
    expect(confirmed.status).toBe(200)

    const bobCloud = newCloud()
    expect(await connect(bob, target(bobCloud))).toMatchObject({ status: 401, body: { code: 'mfa_required' } })
    expect(await connect(bob, target(bobCloud), { method: 'totp', code: '000000' })).toMatchObject({ status: 401, body: { code: 'mfa_invalid_code' } })
    expect(rowsStored()).toBe('0|0')
    // Each code works once, so this is the one after the code that confirmed the enrollment.
    expect((await connect(bob, target(bobCloud), { method: 'totp', code: code(1) })).status).toBe(204)
    await ended(bob, ({ lastSuccessAt }) => lastSuccessAt !== null)
    const [name, ...more] = await filesIn(bobCloud)
    expect(more).toEqual([])
    expect(await inBackup(await inCloud(bobCloud, 'GET', folder(bobCloud) + name), bobPassword)).toEqual(bobState)
  })
})
