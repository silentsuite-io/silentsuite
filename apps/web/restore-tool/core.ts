/**
 * Opens an automatic backup (`.ssbackup`) without a server and turns it into the same files as
 * "Export All Data". No DOM and no network, so tests and scripts can run it too.
 *
 * All decryption is the Etebase library's: this file only turns the backup's records into the
 * library's own cache format. It must be the patched copy the web app itself loads, and only
 * packages/core depends on that, hence the direct paths.
 */
import * as Etebase from '../../../packages/core/node_modules/etebase/dist/lib-cjs/Etebase.js'
import { decode, encode } from '../../../packages/core/node_modules/@msgpack/msgpack'
import JSZip from 'jszip'
import { isVCardBoundary } from '@silentsuite/core/utils/vcard-parser'
import {
  COLLECTION_TYPE_CALENDAR,
  COLLECTION_TYPE_CONTACTS,
  COLLECTION_TYPE_NOTES,
  COLLECTION_TYPE_TASKS,
  deserializeCalendarEvent,
  deserializeContact,
  deserializeTask,
  isGeneratedBirthdayUid,
  parseBirthdayMarker,
  type CalendarEvent,
  type Contact,
  type Task,
} from '@silentsuite/core'
import {
  NOTES_ZIP_FOLDER,
  buildCalendarIcs,
  buildContactsVcf,
  collectionName,
  serializeContacts,
  serializeEvents,
  serializeTasks,
} from '@/app/lib/export-files'
import { buildNotesArchive, readNotesForExport } from '@/app/lib/notes-export'

const MAGIC = 'SSBACKUP1\n'
// The writer keeps every record below this. A longer one is not decoded, only skipped and counted.
const MAX_RECORD_BYTES = 512 * 1024 * 1024

export type BackupProblem = 'not-a-backup' | 'newer-format' | 'damaged' | 'wrong-password' | 'newer-backup-unusable'

export class BackupError extends Error {
  constructor(readonly problem: BackupProblem) {
    super(problem)
    this.name = 'BackupError'
  }
}

interface AccountRecord {
  version: number
  salt: Uint8Array
  encryptedContent: Uint8Array
}

interface ItemRecord {
  uid: string
  version: number
  encryptionKey: Uint8Array | null
  content: { uid: string; meta: Uint8Array; deleted: boolean; chunks: [string, Uint8Array | null][] }
}

interface CollectionRecord {
  collectionKey: Uint8Array
  collectionType: Uint8Array | null
  accessLevel: number
  item: ItemRecord
}

interface ParsedBackup {
  account: AccountRecord
  collections: { record: CollectionRecord; items: ItemRecord[] }[]
  itemCount: number
  unreadableRecords: number
  damaged: number
}

type BackupRecord = { t?: unknown } & Record<string, unknown>

/** The records of the file with the offset each starts at; `record` is null for one that is too long to read. */
function* readRecords(bytes: Uint8Array): Generator<{ start: number; record: BackupRecord | null }> {
  const magic = new TextDecoder().decode(bytes.subarray(0, MAGIC.length))
  if (magic !== MAGIC) {
    if (magic.startsWith('SSBACKUP')) throw new BackupError(bytes.length < MAGIC.length ? 'damaged' : 'newer-format')
    throw new BackupError('not-a-backup')
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let start = MAGIC.length
  while (start < bytes.length) {
    if (start + 4 > bytes.length) throw new BackupError('damaged')
    const length = view.getUint32(start)
    const end = start + 4 + length
    if (end > bytes.length) throw new BackupError('damaged')
    if (length > MAX_RECORD_BYTES) {
      yield { start, record: null }
      start = end
      continue
    }
    let record: unknown
    try {
      record = decode(bytes.subarray(start + 4, end))
    } catch {
      throw new BackupError('damaged')
    }
    if (!record || typeof record !== 'object') throw new BackupError('damaged')
    yield { start, record: record as BackupRecord }
    start = end
  }
}

function readAccount(record: BackupRecord | null | undefined): AccountRecord {
  if (record?.t !== 'header') throw new BackupError('damaged')
  if (record.format !== 1) throw new BackupError('newer-format')
  const account = record.account as Partial<AccountRecord> | undefined
  if (typeof account?.version !== 'number' || !(account.salt instanceof Uint8Array) || !(account.encryptedContent instanceof Uint8Array)) {
    throw new BackupError('damaged')
  }
  return account as AccountRecord
}

function firstRecord(bytes: Uint8Array): BackupRecord | null | undefined {
  for (const { record } of readRecords(bytes)) return record
}

/** Reads the whole file and checks its end record, checksum and counts. */
async function parseBackup(bytes: Uint8Array): Promise<ParsedBackup> {
  // Before anything else in the file is judged: a newer format may differ after the header.
  const account = readAccount(firstRecord(bytes))
  const collections = new Map<string, ParsedBackup['collections'][number]>()
  let itemCount = 0
  let unreadableRecords = 0
  let last: { start: number; record: BackupRecord | null } | undefined
  for (const { start, record } of readRecords(bytes)) {
    if (last?.record?.t === 'end') throw new BackupError('damaged')
    last = { start, record }
    // Record types this version does not know are skipped: additions keep the format number.
    if (!record) {
      unreadableRecords += 1
    } else if (record.t === 'col') {
      const collection = record as unknown as CollectionRecord
      if (typeof collection.item?.uid !== 'string') throw new BackupError('damaged')
      collections.set(collection.item.uid, { record: collection, items: [] })
    } else if (record.t === 'item') {
      itemCount += 1
      collections.get(record.col as string)?.items.push(record as unknown as ItemRecord)
    }
  }
  const end = last?.record
  if (!last || end?.t !== 'end' || !(end.sha256 instanceof Uint8Array)) throw new BackupError('damaged')
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes.subarray(0, last.start) as BufferSource))
  const expected = end.sha256
  if (expected.length !== digest.length || digest.some((byte, index) => byte !== expected[index])) throw new BackupError('damaged')
  // The counts must match, except that a record too long to read may be any missing collection or item.
  const missingCollections = Number(end.collections) - collections.size
  const missingItems = Number(end.items) - itemCount
  if (!(missingCollections >= 0 && missingItems >= 0 && missingCollections + missingItems <= unreadableRecords)) {
    throw new BackupError('damaged')
  }
  const damaged = typeof end.damaged === 'number' ? end.damaged : 0
  return { account, collections: [...collections.values()], itemCount, unreadableRecords, damaged }
}

/** The library's Account for a password, as after a login but without one. */
async function unlock(record: AccountRecord, password: string): Promise<Etebase.Account> {
  await Etebase.ready
  const mainKey = await Etebase.deriveKey(record.salt, password)
  // The constructor is private in the type only; the public ways in all need a server or a saved session.
  const OfflineAccount = Etebase.Account as unknown as new (mainKey: Uint8Array, version: number) => Etebase.Account
  const account = new OfflineAccount(mainKey, record.version)
  account.user = { username: '', email: '', pubkey: new Uint8Array(), encryptedContent: record.encryptedContent } as typeof account.user
  account.serverUrl = 'https://offline.invalid'
  try {
    // Reading the public key decrypts the account content, which only the right password does.
    void account.getInvitationManager().pubkey
  } catch {
    throw new BackupError('wrong-password')
  }
  return account
}

/** The library's cache format for one item (`EncryptedCollectionItem.cacheSave`). */
function itemCache({ uid, version, encryptionKey, content }: ItemRecord): Uint8Array {
  const revision = encode([
    Etebase.fromBase64(content.uid),
    content.meta,
    content.deleted,
    content.chunks.map(([chunkUid, chunk]) => [Etebase.fromBase64(chunkUid), chunk ?? null]),
  ])
  return encode([1, Etebase.fromBase64(uid), version, encryptionKey ?? null, Etebase.fromBase64(content.uid), revision])
}

export interface OpenedCollection {
  type: string
  collection: Etebase.Collection
  /** Every item the library accepts, not yet decrypted: `getMeta` and `getContent` throw for a damaged one. */
  items: () => Generator<Etebase.Item>
}

export interface OpenedBackup {
  collections: OpenedCollection[]
  /** Items in the file, readable or not, without `unreadableRecords`. */
  itemCount: number
  /** Records too long to read. */
  unreadableRecords: number
  /** What the server could not include when it made the file, as its end record says. */
  damaged: number
}

/**
 * Opens a backup with the password of the time it was made. A password change re-wraps the same
 * account key under the same salt, so with `newer`, any backup made after the change, the
 * password of that later time opens the older file too.
 */
export async function openBackup(bytes: Uint8Array, password: string, newer?: Uint8Array): Promise<OpenedBackup> {
  const parsed = await parseBackup(bytes)
  let accountRecord = parsed.account
  if (newer) {
    try {
      accountRecord = readAccount(firstRecord(newer))
    } catch {
      throw new BackupError('newer-backup-unusable')
    }
    const { salt } = parsed.account
    if (salt.length !== accountRecord.salt.length || salt.some((byte, index) => byte !== accountRecord.salt[index])) {
      throw new BackupError('newer-backup-unusable')
    }
  }
  const manager = (await unlock(accountRecord, password)).getCollectionManager()

  const collections: OpenedCollection[] = []
  for (const { record, items } of parsed.collections) {
    try {
      const collection = manager.cacheLoad(encode([
        1, record.collectionKey, record.accessLevel, null, itemCache(record.item), record.collectionType ?? null,
      ]))
      const itemManager = manager.getItemManager(collection)
      collections.push({
        type: collection.getCollectionType(),
        collection,
        *items() {
          for (const item of items) {
            try {
              yield itemManager.cacheLoad(itemCache(item))
            } catch {
              // Missing from the result, so restoreFiles counts it as unreadable.
            }
          }
        },
      })
    } catch {
      // As above: its items are counted as unreadable.
    }
  }
  return { collections, itemCount: parsed.itemCount, unreadableRecords: parsed.unreadableRecords, damaged: parsed.damaged }
}

export interface RestoreCounts {
  events: number
  tasks: number
  contacts: number
  notes: number
  /** Readable or not, items that are not part of an export: app settings, link and label data, hidden Birthdays entries. */
  other: number
  unreadable: number
}

/** The "Export All Data" archive of an opened backup. */
export async function restoreFiles(backup: OpenedBackup): Promise<{ zip: JSZip; counts: RestoreCounts }> {
  const events: CalendarEvent[] = []
  const tasks: Task[] = []
  const contacts: Contact[] = []
  const notebooks: { id: string; name: string; items: Etebase.Item[] }[] = []
  let other = 0

  for (const { type, collection, items } of backup.collections) {
    const id = collection.uid
    if (type === COLLECTION_TYPE_NOTES) {
      notebooks.push({ id, name: collectionName(collection), items: [...items()] })
      continue
    }
    if (type !== COLLECTION_TYPE_CALENDAR && type !== COLLECTION_TYPE_TASKS && type !== COLLECTION_TYPE_CONTACTS) {
      for (const _ of items()) other += 1
      continue
    }
    // The app hides a turned-off Birthdays calendar, and in an active one everything but the generated
    // birthdays (app/lib/birthday-calendar/shown.ts), so its export leaves the same events out.
    const birthdays = type === COLLECTION_TYPE_CALENDAR
      ? parseBirthdayMarker(await collection.getContent(Etebase.OutputFormat.String).catch(() => null))
      : null
    for (const item of items()) {
      try {
        const text = new TextDecoder().decode(await item.getContent())
        if (type === COLLECTION_TYPE_TASKS) tasks.push({ ...deserializeTask(text), id: item.uid, listId: id })
        else if (type === COLLECTION_TYPE_CONTACTS) {
          // The shared parser would turn non-card text into an Untitled contact.
          const card = text.replace(/\r\n?/g, '\n')
          if (!card.split('\n').some((line, i) => isVCardBoundary(line, i === 0) === 'BEGIN')) continue
          contacts.push({ ...deserializeContact(card), id: item.uid, listId: id })
        } else {
          const event = { ...deserializeCalendarEvent(text), id: item.uid, calendarId: id }
          if (birthdays === 'retired' || (birthdays === 'active' && !isGeneratedBirthdayUid(event.uid ?? ''))) other += 1
          else events.push(event)
        }
      } catch {
        // Counted as unreadable below.
      }
    }
  }

  const zip = new JSZip()
  const eventFile = serializeEvents(events)
  const taskFile = serializeTasks(tasks)
  const contactFile = serializeContacts(contacts)
  zip.file('silentsuite-calendar.ics', new TextEncoder().encode(buildCalendarIcs(eventFile.vcomponents)))
  zip.file('silentsuite-tasks.ics', new TextEncoder().encode(buildCalendarIcs(taskFile.vcomponents)))
  zip.file('silentsuite-contacts.vcf', buildContactsVcf(contactFile.vcomponents))

  const { notes, unreadable: unreadableNotes } = await readNotesForExport(notebooks, { isCurrent: () => true })
  other += notebooks.reduce((sum, notebook) => sum + notebook.items.length, 0) - notes.length - unreadableNotes
  const archive = buildNotesArchive(notebooks, notes, { notebook: 'Notebook', untitled: 'Untitled' })
  for (const folder of archive.folders) zip.folder(`${NOTES_ZIP_FOLDER}/${folder}`)
  for (const file of archive.files) zip.file(`${NOTES_ZIP_FOLDER}/${file.path}`, file.bytes)

  const counts = {
    events: events.length - eventFile.skipped,
    tasks: tasks.length - taskFile.skipped,
    contacts: contacts.length - contactFile.skipped,
    notes: notes.length,
    other,
  }
  // Whatever the file holds and nothing above accounts for, so no loss goes unreported.
  const unreadable = backup.itemCount + backup.unreadableRecords - Object.values(counts).reduce((sum, count) => sum + count, 0)
  return { zip, counts: { ...counts, unreadable } }
}
