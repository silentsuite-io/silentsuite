// @vitest-environment node
/**
 * No backup without a tested restore: accounts on a real server are filled through the app's own
 * library, the server writes their backup files, and the restore tool must give back every item.
 *
 * Runs only in .github/workflows/ci-cloud-backup-roundtrip.yml, which starts the server and names it in
 * ROUNDTRIP_SERVER. The files in ROUNDTRIP_OUT then go to chrome.mjs, which opens them in the built page.
 */
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import {
  COLLECTION_TYPE_CALENDAR, COLLECTION_TYPE_CONTACTS, COLLECTION_TYPE_NOTES, COLLECTION_TYPE_PREFERENCES, COLLECTION_TYPE_TASKS,
  acceptInvitation, createCollection, createItem, deleteCollection, deleteItem, fetchUserProfile, inviteToCollection,
  listCollections, listIncomingInvitations, listItems, prepareItem, setCollectionKeyPinStore, signUp, updateItem,
} from '@silentsuite/core'
import { openBackup, restoreFiles } from '../core'

const SERVER = process.env.ROUNDTRIP_SERVER ?? ''
const OUT = process.env.ROUNDTRIP_OUT ?? ''
const HERE = path.dirname(fileURLToPath(import.meta.url))
const MIB = 1024 * 1024

vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 })

type Account = Awaited<ReturnType<typeof signUp>>
type Collection = Awaited<ReturnType<typeof createCollection>>
type Item = Awaited<ReturnType<typeof createItem>>
/** What an account holds, by uid, so that a comparison names the collection and item that differ. */
type State = Record<string, { type: string; meta: unknown; items: Record<string, { meta: unknown; content: string }> }>

const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex')
/** Long texts are compared by hash, which keeps a failure readable. */
const brief = (text: string) => (text.length < 2000 ? text : `${text.length} characters, SHA-256 ${sha256(text)}`)

const calendar = (...lines: string[]) => ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Test//EN', ...lines, 'END:VCALENDAR'].join('\r\n')
// With their own times, as the app writes them: the export fills in the current time where one is missing.
const TIMES = ['DTSTAMP:20261201T080000Z', 'CREATED:20261201T080000Z', 'LAST-MODIFIED:20261201T080000Z']
const event = (uid: string, title: string, ...lines: string[]) => calendar(
  'BEGIN:VEVENT', `UID:${uid}`, ...TIMES, 'DTSTART:20261224T170000Z', 'DTEND:20261224T180000Z', `SUMMARY:${title}`,
  ...lines, 'END:VEVENT')
const task = (uid: string, title: string) => calendar('BEGIN:VTODO', `UID:${uid}`, ...TIMES, `SUMMARY:${title}`, 'END:VTODO')
const contact = (uid: string, name: string) => [
  'BEGIN:VCARD', 'VERSION:4.0', `UID:${uid}`, `FN:${name}`, `N:${name};;;;`, 'REV:20261201T080000Z', 'END:VCARD',
].join('\r\n')
/** Text of this many bytes without repeats, so the library splits it into chunks of 16 to 64 KiB. */
const longText = (bytes: number) => randomBytes((bytes / 4) * 3).toString('base64')

async function addCollection(account: Account, state: State, type: string, name: string): Promise<Collection> {
  const collection = await createCollection(account, type, { name })
  state[collection.uid] = { type, meta: collection.getMeta(), items: {} }
  return collection
}

async function addItem(account: Account, state: State, collection: Collection, content: string, meta?: Record<string, unknown>): Promise<Item> {
  const item = await createItem(account, collection, content, meta)
  state[collection.uid]!.items[item.uid] = { meta: item.getMeta(), content: brief(content) }
  return item
}

type Readable = { uid: string; getMeta: () => unknown; getContent: () => Promise<Uint8Array | string> }

async function stateOf(collections: { type: string; collection: Pick<Readable, 'uid' | 'getMeta'>; items: Iterable<Readable> }[]): Promise<State> {
  const state: State = {}
  for (const { type, collection, items } of collections) {
    const found: State[string] = { type, meta: collection.getMeta(), items: {} }
    for (const item of items) {
      found.items[item.uid] = { meta: item.getMeta(), content: brief(Buffer.from(await item.getContent() as Uint8Array).toString('utf8')) }
    }
    state[collection.uid] = found
  }
  return state
}

/** The state another device of the account would sync. */
async function onServer(account: Account): Promise<State> {
  const types = [COLLECTION_TYPE_CALENDAR, COLLECTION_TYPE_TASKS, COLLECTION_TYPE_CONTACTS, COLLECTION_TYPE_NOTES, COLLECTION_TYPE_PREFERENCES]
  const found: Parameters<typeof stateOf>[0] = []
  for (const [type, collections] of await listCollections(account, types)) {
    for (const collection of collections.filter(({ isDeleted }) => !isDeleted)) {
      const { items, done } = await listItems(account, collection)
      expect(done).toBe(true)
      found.push({ type, collection, items: items.filter(({ isDeleted }) => !isDeleted) })
    }
  }
  return stateOf(found)
}

async function inBackup(...args: Parameters<typeof openBackup>): Promise<State> {
  const { collections } = await openBackup(...args)
  return stateOf(collections.map(({ type, collection, items }) => ({ type, collection, items: items() })))
}

/** Has the server's own code write the backup file and checks its report against `state`. */
function writeBackup(name: string, username: string, state: State): Buffer {
  const file = path.join(OUT, name)
  const report = JSON.parse(execFileSync('python', [path.join(HERE, 'write_backup.py'), username, file], {
    encoding: 'utf8', env: { ...process.env, PYTHONPATH: path.resolve(HERE, '../../../../server') },
  }))
  const bytes = readFileSync(file)
  expect(report).toEqual({
    size: bytes.length,
    sha256: sha256(bytes),
    collections: Object.keys(state).length,
    items: Object.values(state).reduce((sum, { items }) => sum + Object.keys(items).length, 0),
    damaged: 0,
  })
  return bytes
}

/** The files of the restored archive. */
async function restored(...args: Parameters<typeof openBackup>): Promise<Record<string, Buffer>> {
  const { zip, counts } = await restoreFiles(await openBackup(...args))
  expect(counts.unreadable).toBe(0)
  const files = Object.values(zip.files).filter(({ dir }) => !dir)
  return Object.fromEntries(await Promise.all(files.map(async (file) => [file.name, await file.async('nodebuffer')])))
}

const hashes = (files: Record<string, Buffer>) => Object.fromEntries(Object.entries(files).map(([name, bytes]) => [name, sha256(bytes)]))
const WRONG_PASSWORD = { name: 'BackupError', problem: 'wrong-password' }

describe.skipIf(!SERVER)('a backup the server wrote', () => {
  const id = randomUUID().slice(0, 8)
  const alicePassword = `alice before ${id}`
  const newPassword = `alice after ${id}`
  const alice = `alice-${id}@example.com`
  const longNote = longText(MIB)
  /** Alice's data when the first and the second backup were made. */
  let before: State
  let after: State
  let beforeFile: Buffer
  let afterFile: Buffer
  let owner: Account
  let bob: Account
  let deletedBefore: string[]
  let sharedUids: string[]
  let homeUid: string
  // Collections can have content of their own; the app marks its Birthdays calendar there.
  const homeContent = 'Content of the calendar itself'
  const bobPrivate: State = {}

  beforeAll(async () => {
    // The app keeps these in the browser; the library refuses to work without a store.
    const pins = new Map<string, Map<string, string>>()
    setCollectionKeyPinStore({
      update: async (account, admit) => {
        const known = pins.get(account) ?? new Map<string, string>()
        pins.set(account, new Map([...known, ...admit(known)]))
      },
    })
    mkdirSync(path.join(OUT, 'large'), { recursive: true })
    const state: State = {}
    owner = await signUp(SERVER, alice, alicePassword)
    const home = await addCollection(owner, state, COLLECTION_TYPE_CALENDAR, 'Home')
    homeUid = home.uid
    await home.setContent(homeContent)
    await owner.getCollectionManager().upload(home)
    const dinner = await addItem(owner, state, home, event('dinner', 'Dinner with Zoë 🎄', 'X-KEEP-ME:yes'))
    await addItem(owner, state, home, event('standup', 'Stand-up', 'RRULE:FREQ=WEEKLY;BYDAY=MO,TH', 'EXDATE:20261231T170000Z'))
    const tasks = await addCollection(owner, state, COLLECTION_TYPE_TASKS, 'Tasks')
    const bread = await addItem(owner, state, tasks, task('bread', 'Buy bread'))
    const people = await addCollection(owner, state, COLLECTION_TYPE_CONTACTS, 'People')
    await addItem(owner, state, people, contact('zoe', 'Zoë Ångström'))
    const journal = await addCollection(owner, state, COLLECTION_TYPE_NOTES, 'Journal')
    const long = await addItem(owner, state, journal, longNote, { name: 'Long', mtime: 1_766_000_000_000 })
    expect((long as unknown as { encryptedItem: { content: { chunks: unknown[] } } }).encryptedItem.content.chunks.length).toBeGreaterThan(10)
    await addItem(owner, state, journal, 'Grüße', { name: 'Short' })
    await addItem(owner, state, journal, '', { name: 'Empty' })
    await addCollection(owner, state, COLLECTION_TYPE_NOTES, 'No notes yet')
    const settings = await addCollection(owner, state, COLLECTION_TYPE_PREFERENCES, 'Settings')
    await addItem(owner, state, settings, '{"theme":"dark"}')

    // An older revision, a deleted item and a deleted calendar: none of them belongs in the backup.
    const draft = await addItem(owner, state, journal, 'First draft', { name: 'Draft' })
    await updateItem(owner, journal, draft, 'Second draft')
    state[journal.uid]!.items[draft.uid]!.content = 'Second draft'
    const cancelled = await addItem(owner, state, home, event('cancelled', 'Cancelled'))
    await deleteItem(owner, home, cancelled)
    delete state[home.uid]!.items[cancelled.uid]
    const old = await addCollection(owner, state, COLLECTION_TYPE_CALENDAR, 'Old')
    await addItem(owner, state, old, event('ancient', 'Ancient'))
    await deleteCollection(owner, old)
    delete state[old.uid]
    deletedBefore = [cancelled.uid, old.uid]

    // Bob shares one notebook with Alice, who writes in it too, and keeps the rest to himself.
    bob = await signUp(SERVER, `bob-${id}@example.com`, `bob ${id}`)
    const shared = await addCollection(bob, state, COLLECTION_TYPE_NOTES, 'Shared by Bob')
    const recipe = await addItem(bob, state, shared, 'Two eggs', { name: 'Recipe' })
    const diary = await addCollection(bob, bobPrivate, COLLECTION_TYPE_NOTES, 'Private')
    await addItem(bob, bobPrivate, diary, longText(MIB / 8), { name: 'Diary' })
    await inviteToCollection(bob, shared, alice, (await fetchUserProfile(bob, alice)).pubkey, 'readWrite')
    const [invitation] = await listIncomingInvitations(owner)
    await acceptInvitation(owner, invitation!, (await fetchUserProfile(owner, bob.user.username)).pubkey)
    const asMember = (await listCollections(owner, COLLECTION_TYPE_NOTES)).find(({ uid }) => uid === shared.uid)!
    const answer = await addItem(owner, state, asMember, 'And butter', { name: 'Answer' })
    sharedUids = [shared.uid, recipe.uid, answer.uid]

    before = structuredClone(state)
    expect(await onServer(owner)).toEqual(before)
    beforeFile = writeBackup('before.ssbackup', alice, before)

    // Then she changes an event, deletes a task and her contacts, adds a note and gets a new password.
    await updateItem(owner, home, dinner, event('dinner', 'Dinner moved'))
    state[home.uid]!.items[dinner.uid]!.content = event('dinner', 'Dinner moved')
    await deleteItem(owner, tasks, bread)
    delete state[tasks.uid]!.items[bread.uid]
    await deleteCollection(owner, people)
    delete state[people.uid]
    await addItem(owner, state, journal, 'Later', { name: 'Later' })
    await owner.changePassword(newPassword)

    after = state
    expect(await onServer(owner)).toEqual(after)
    afterFile = writeBackup('after.ssbackup', alice, after)
  })

  it('gives back every item as it was, also those changed or deleted since', async () => {
    expect(await inBackup(beforeFile, alicePassword)).toEqual(before)
    expect(after).not.toEqual(before)
    const { collections } = await openBackup(beforeFile, alicePassword)
    const home = collections.find(({ collection }) => collection.uid === homeUid)!.collection
    expect(Buffer.from(await home.getContent()).toString('utf8')).toBe(homeContent)
  })

  it('has the collection another account shared, and nothing else of that account', () => {
    for (const uid of sharedUids) expect(beforeFile.includes(uid)).toBe(true)
    for (const [uid, { items }] of Object.entries(bobPrivate)) {
      for (const each of [uid, ...Object.keys(items)]) expect(beforeFile.includes(each)).toBe(false)
    }
    expect(beforeFile.includes(owner.user.pubkey)).toBe(false)
    expect(beforeFile.includes(bob.user.encryptedContent)).toBe(false)
  })

  it('has no trace of deleted items', () => {
    for (const uid of deletedBefore) expect(beforeFile.includes(uid)).toBe(false)
  })

  it('opens with the password of its time, or with the current one and a newer file', async () => {
    expect(await inBackup(afterFile, newPassword)).toEqual(after)
    expect(await inBackup(beforeFile, newPassword, afterFile)).toEqual(before)
    await expect(openBackup(beforeFile, newPassword)).rejects.toMatchObject(WRONG_PASSWORD)
    await expect(openBackup(afterFile, alicePassword)).rejects.toMatchObject(WRONG_PASSWORD)
    await expect(openBackup(beforeFile, alicePassword, afterFile)).rejects.toMatchObject(WRONG_PASSWORD)
    await expect(openBackup(beforeFile, 'another password')).rejects.toMatchObject(WRONG_PASSWORD)
  })

  it('becomes files with the original text', async () => {
    const files = await restored(beforeFile, alicePassword)
    const text = (name: string) => files[name]!.toString('utf8')
    expect(Object.keys(files).sort()).toEqual([
      'silentsuite-calendar.ics',
      'silentsuite-contacts.vcf',
      'silentsuite-notes/Journal/Draft.md',
      'silentsuite-notes/Journal/Empty.md',
      'silentsuite-notes/Journal/Long.md',
      'silentsuite-notes/Journal/Short.md',
      'silentsuite-notes/Shared by Bob/Answer.md',
      'silentsuite-notes/Shared by Bob/Recipe.md',
      'silentsuite-tasks.ics',
    ])
    for (const line of ['SUMMARY:Dinner with Zoë 🎄', 'X-KEEP-ME:yes', 'SUMMARY:Stand-up', 'RRULE:FREQ=WEEKLY;BYDAY=MO,TH']) {
      expect(text('silentsuite-calendar.ics')).toContain(line)
    }
    expect(text('silentsuite-tasks.ics')).toContain('SUMMARY:Buy bread')
    expect(text('silentsuite-contacts.vcf')).toContain('FN:Zoë Ångström')
    expect(text('silentsuite-notes/Journal/Long.md').endsWith(longNote)).toBe(true)
    expect(text('silentsuite-notes/Journal/Draft.md').endsWith('Second draft')).toBe(true)
    expect(text('silentsuite-notes/Shared by Bob/Recipe.md').endsWith('Two eggs')).toBe(true)

    const counts = ['2 events', '1 task', '1 contact', '6 notes']
    const leftOut = '1 app data item not included.'
    writeFileSync(path.join(OUT, 'cases.json'), JSON.stringify([
      { file: 'before.ssbackup', attempts: [{ password: alicePassword }], counts, leftOut, files: hashes(files) },
      {
        file: 'before.ssbackup',
        attempts: [
          { password: newPassword, problem: 'Wrong password. A backup opens with the password you had when it was made.' },
          { password: newPassword, newer: 'after.ssbackup' },
        ],
        counts, leftOut, files: hashes(files),
      },
      {
        file: 'after.ssbackup', attempts: [{ password: newPassword }],
        counts: ['2 events', '0 tasks', '0 contacts', '7 notes'], leftOut, files: hashes(await restored(afterFile, newPassword)),
      },
    ]))
  })

  it('may be close to the size limit', async () => {
    const password = `carol ${id}`
    const username = `carol-${id}@example.com`
    const state: State = {}
    const account = await signUp(SERVER, username, password)
    const notebook = await addCollection(account, state, COLLECTION_TYPE_NOTES, 'Large')
    const itemManager = account.getCollectionManager().getItemManager(notebook)
    // One very large item and many of 1 MiB, uploaded a few at a time. Encrypted, 245 MiB of text take about 253 MiB.
    const sizes = [100, ...Array<number>(145).fill(1)]
    for (let first = 0; first < sizes.length; first += 20) {
      const items: Item[] = []
      for (const [index, size] of sizes.slice(first, first + 20).entries()) {
        const content = longText(size * MIB)
        const item = await prepareItem(itemManager, content, { name: `Note ${first + index}` })
        state[notebook.uid]!.items[item.uid] = { meta: item.getMeta(), content: brief(content) }
        items.push(item)
      }
      await itemManager.batch(items)
    }

    const file = writeBackup('large/large.ssbackup', username, state)
    expect(file.length).toBeGreaterThan(250 * MIB)
    expect(await inBackup(file, password)).toEqual(state)
    writeFileSync(path.join(OUT, 'large/cases.json'), JSON.stringify([{
      file: 'large.ssbackup', attempts: [{ password }],
      counts: ['0 events', '0 tasks', '0 contacts', `${sizes.length} notes`], leftOut: '', files: hashes(await restored(file, password)),
    }]))
  })
})
