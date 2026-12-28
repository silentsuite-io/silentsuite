/** What the checks against a real server share: filling an account and comparing what it holds. */
import { createHash, randomBytes } from 'node:crypto'
import { expect } from 'vitest'
import {
  COLLECTION_TYPE_CALENDAR, COLLECTION_TYPE_CONTACTS, COLLECTION_TYPE_NOTES, COLLECTION_TYPE_PREFERENCES, COLLECTION_TYPE_TASKS,
  createCollection, createItem, listCollections, listItems, setCollectionKeyPinStore, type signUp,
} from '@silentsuite/core'
import { openBackup } from '../core'

export const MIB = 1024 * 1024

export type Account = Awaited<ReturnType<typeof signUp>>
type Collection = Awaited<ReturnType<typeof createCollection>>
export type Item = Awaited<ReturnType<typeof createItem>>
/** What an account holds, by uid, so that a comparison names the collection and item that differ. */
export type State = Record<string, { type: string; meta: unknown; items: Record<string, { meta: unknown; content: string }> }>

export const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex')
/** Long texts are compared by hash, which keeps a failure readable. */
export const brief = (text: string) => (text.length < 2000 ? text : `${text.length} characters, SHA-256 ${sha256(text)}`)

const calendar = (...lines: string[]) => ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Test//EN', ...lines, 'END:VCALENDAR'].join('\r\n')
// With their own times, as the app writes them: the export fills in the current time where one is missing.
const TIMES = ['DTSTAMP:20261201T080000Z', 'CREATED:20261201T080000Z', 'LAST-MODIFIED:20261201T080000Z']
export const event = (uid: string, title: string, ...lines: string[]) => calendar(
  'BEGIN:VEVENT', `UID:${uid}`, ...TIMES, 'DTSTART:20261224T170000Z', 'DTEND:20261224T180000Z', `SUMMARY:${title}`,
  ...lines, 'END:VEVENT')
export const task = (uid: string, title: string) => calendar('BEGIN:VTODO', `UID:${uid}`, ...TIMES, `SUMMARY:${title}`, 'END:VTODO')
export const contact = (uid: string, name: string) => [
  'BEGIN:VCARD', 'VERSION:4.0', `UID:${uid}`, `FN:${name}`, `N:${name};;;;`, 'REV:20261201T080000Z', 'END:VCARD',
].join('\r\n')
/** Text of this many bytes without repeats, so the library splits it into chunks of 16 to 64 KiB. */
export const longText = (bytes: number) => randomBytes((bytes / 4) * 3).toString('base64')

export async function addCollection(account: Account, state: State, type: string, name: string): Promise<Collection> {
  const collection = await createCollection(account, type, { name })
  state[collection.uid] = { type, meta: collection.getMeta(), items: {} }
  return collection
}

export async function addItem(account: Account, state: State, collection: Collection, content: string, meta?: Record<string, unknown>): Promise<Item> {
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
export async function onServer(account: Account): Promise<State> {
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

export async function inBackup(...args: Parameters<typeof openBackup>): Promise<State> {
  const { collections } = await openBackup(...args)
  return stateOf(collections.map(({ type, collection, items }) => ({ type, collection, items: items() })))
}

export function keepKeyPinsInMemory(): void {
  // The app keeps these in the browser; the library refuses to work without a store.
  const pins = new Map<string, Map<string, string>>()
  setCollectionKeyPinStore({
    update: async (account, admit) => {
      const known = pins.get(account) ?? new Map<string, string>()
      pins.set(account, new Map([...known, ...admit(known)]))
    },
  })
}
