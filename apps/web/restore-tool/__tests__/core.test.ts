// @vitest-environment node
import { beforeAll, describe, expect, it, vi } from 'vitest'
import {
  birthdayMarkerContent, deserializeCalendarEvent, deserializeContact, deserializeTask,
} from '@silentsuite/core'
import {
  buildCalendarIcs, buildContactsVcf, serializeContacts, serializeEvents, serializeTasks,
} from '@/app/lib/export-files'
import { openBackup, restoreFiles } from '../core'
import { backupFile, backupRecords, createAccount, headerRecord, type FileRecord, type FixtureCollection } from './backup-fixture'

// Every open runs the real key derivation (256 MiB), about a second each.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const event = (uid: string, title: string) => [
  'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Test//EN', 'BEGIN:VEVENT', `UID:${uid}`, 'DTSTAMP:20261201T080000Z',
  'CREATED:20261201T080000Z', 'LAST-MODIFIED:20261201T080000Z',
  'DTSTART:20261224T170000Z', 'DTEND:20261224T180000Z', `SUMMARY:${title}`, 'X-KEEP-ME:yes', 'END:VEVENT', 'END:VCALENDAR',
].join('\r\n')
const TASK = [
  'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Test//EN', 'BEGIN:VTODO', 'UID:t1', 'DTSTAMP:20261201T080000Z',
  'CREATED:20261201T080000Z', 'LAST-MODIFIED:20261201T080000Z', 'SUMMARY:Buy bread', 'END:VTODO', 'END:VCALENDAR',
].join('\r\n')
// Without REV, each export uses the current time and can differ by a second.
const CONTACT = ['BEGIN:VCARD', 'VERSION:4.0', 'UID:c1', 'REV:20261201T080000Z', 'FN:Zoë Ångström', 'N:Ångström;Zoë;;;', 'END:VCARD'].join('\r\n')
// Large and without repeats, so the library splits it into several chunks.
const LONG_NOTE = Array.from({ length: 40_000 }, (_, line) => `line ${line * 7919}`).join('\n')

const COLLECTIONS: FixtureCollection[] = [
  { type: 'etebase.vevent', meta: { name: 'Home' }, items: [{ content: event('e1', 'Dinner') }, { content: event('e2', 'Lunch') }] },
  { type: 'etebase.vtodo', meta: { name: 'Tasks' }, items: [{ content: TASK }] },
  { type: 'etebase.vcard', meta: { name: 'People' }, items: [{ content: CONTACT }] },
  { type: 'etebase.md.note', meta: { name: 'Journal' }, items: [
    { meta: { name: 'Long', mtime: 1_766_000_000_000 }, content: LONG_NOTE },
    { meta: { name: 'Short' }, content: 'hello' },
    { meta: { name: 'Empty' }, content: '' },
  ] },
  { type: 'etebase.md.note', meta: { name: 'No notes yet' }, items: [] },
  { type: 'silentsuite.preferences', items: [{ content: '{}' }] },
]
const PASSWORD = 'correct horse'

let owner: Awaited<ReturnType<typeof createAccount>>
let records: FileRecord[]
const copy = () => structuredClone(records)

beforeAll(async () => {
  owner = await createAccount(PASSWORD)
  records = await backupRecords(owner, COLLECTIONS)
})

const problem = (name: string) => ({ name: 'BackupError', problem: name })

describe('openBackup', () => {
  it('returns every collection and the exact content of every item', async () => {
    const { collections, itemCount } = await openBackup(backupFile(records), PASSWORD)
    const read = await Promise.all(collections.map(async ({ type, collection, items }) => ({
      type,
      uid: collection.uid,
      meta: collection.getMeta(),
      items: await Promise.all([...items()].map(async (item) => ({
        uid: item.uid, meta: item.getMeta(), content: new TextDecoder().decode(await item.getContent()),
      }))),
    })))
    const uids = (type: string, col?: string) => records.filter((record) => record.t === type && (!col || record.col === col))
      .map((record) => record.item?.uid ?? record.uid)
    expect(read).toEqual(COLLECTIONS.map(({ type, meta = {}, items }, index) => {
      const uid = uids('col')[index]
      return { type, uid, meta, items: items.map((item, at) => ({ uid: uids('item', uid)[at], meta: item.meta ?? {}, content: item.content })) }
    }))
    expect(itemCount).toBe(8)
    expect(records.some((record) => record.t === 'item' && record.content.chunks.length > 2)).toBe(true)
  })

  it('refuses a wrong password', async () => {
    await expect(openBackup(backupFile(records), 'nope')).rejects.toMatchObject(problem('wrong-password'))
  })

  it('opens a file from before a password change with the old password, or with a newer file and the new one', async () => {
    const file = backupFile(records)
    const newer = backupFile([headerRecord(await owner.recordFor('new password'))])
    await expect(openBackup(file, 'new password')).rejects.toMatchObject(problem('wrong-password'))
    await expect(openBackup(file, PASSWORD)).resolves.toMatchObject({ itemCount: 8 })
    const { counts } = await restoreFiles(await openBackup(file, 'new password', newer))
    expect(counts).toMatchObject({ events: 2, tasks: 1, contacts: 1, notes: 3, unreadable: 0 })
    await expect(openBackup(file, PASSWORD, newer)).rejects.toMatchObject(problem('wrong-password'))
  })

  it('refuses a newer file that is unreadable or from another account', async () => {
    const other = await createAccount('new password')
    for (const newer of [new TextEncoder().encode('hello'), backupFile([headerRecord(other.record)])]) {
      await expect(openBackup(backupFile(records), 'new password', newer)).rejects.toMatchObject(problem('newer-backup-unusable'))
    }
  })

  it('refuses a truncated file wherever it was cut, and one with bytes after the end', async () => {
    const file = backupFile(records)
    const withoutEnd = file.length - (backupFile([]).length - 'SSBACKUP1\n'.length)
    for (const length of [9, 10, 12, 60, Math.floor(file.length / 2), withoutEnd, file.length - 1]) {
      await expect(openBackup(file.subarray(0, length), PASSWORD), `cut at ${length}`).rejects.toMatchObject(problem('damaged'))
    }
    await expect(openBackup(new Uint8Array([...file, 0]), PASSWORD)).rejects.toMatchObject(problem('damaged'))
    await expect(openBackup(new Uint8Array([...file, ...file.subarray(withoutEnd)]), PASSWORD)).rejects.toMatchObject(problem('damaged'))
  })

  it('refuses a wrong checksum, wrong counts and a flipped byte', async () => {
    const flipped = backupFile(records)
    flipped[Math.floor(flipped.length / 2)]! ^= 1
    for (const file of [
      flipped,
      backupFile(records, { sha256: new Uint8Array(32) }),
      backupFile(records, { sha256: new Uint8Array() }),
      backupFile(records, { items: 7 }),
      backupFile(records, { collections: 5 }),
    ]) await expect(openBackup(file, PASSWORD)).rejects.toMatchObject(problem('damaged'))
  })

  it('refuses a record that runs past the end of the file', async () => {
    const file = backupFile(records)
    file.set([0xff, 0xff, 0xff, 0xff], 10)
    await expect(openBackup(file, PASSWORD)).rejects.toMatchObject(problem('damaged'))
  })

  it('refuses a newer format, before judging the rest of the file, and a file that is no backup', async () => {
    const header = { ...records[0], format: 2 }
    await expect(openBackup(backupFile([header], { sha256: 'other' }), PASSWORD)).rejects.toMatchObject(problem('newer-format'))
    await expect(openBackup(backupFile(records, {}, 'SSBACKUP2\n'), PASSWORD)).rejects.toMatchObject(problem('newer-format'))
    for (const text of ['', 'PK\u0003\u0004 some zip file']) {
      await expect(openBackup(new TextEncoder().encode(text), PASSWORD)).rejects.toMatchObject(problem('not-a-backup'))
    }
  })

  it('skips record types and fields it does not know', async () => {
    const extended = copy().map((record) => ({ ...record, later: 1 }) as FileRecord)
    extended.splice(1, 0, { t: 'later', data: new Uint8Array(5) })
    extended.push({ t: 'later' })
    const { counts } = await restoreFiles(await openBackup(backupFile(extended), PASSWORD))
    expect(counts).toEqual({ events: 2, tasks: 1, contacts: 1, notes: 3, other: 1, unreadable: 0 })
  })
})

describe('restoreFiles', () => {
  it('skips and counts a record over the size limit, and restores the rest', async () => {
    const oversized = new Uint8Array(512 * 1024 * 1024 + 1)
    const backup = await openBackup(backupFile([...records, oversized], { items: 9 }), PASSWORD)
    expect(backup).toMatchObject({ itemCount: 8, unreadableRecords: 1 })
    expect((await restoreFiles(backup)).counts)
      .toEqual({ events: 2, tasks: 1, contacts: 1, notes: 3, other: 1, unreadable: 1 })
    // It explains one missing item, not two.
    await expect(openBackup(backupFile([...records, oversized], { items: 10 }), PASSWORD)).rejects.toMatchObject(problem('damaged'))
  })

  it('passes on how much data the backup omitted', async () => {
    await expect(openBackup(backupFile(records), PASSWORD)).resolves.toMatchObject({ damaged: 0 })
    await expect(openBackup(backupFile(records, { damaged: 2 }), PASSWORD)).resolves.toMatchObject({ damaged: 2 })
  })

  it('writes the files "Export All Data" writes', async () => {
    const { zip, counts } = await restoreFiles(await openBackup(backupFile(records), PASSWORD))
    expect(counts).toEqual({ events: 2, tasks: 1, contacts: 1, notes: 3, other: 1, unreadable: 0 })
    expect(Object.keys(zip.files).sort()).toEqual([
      'silentsuite-calendar.ics', 'silentsuite-contacts.vcf', 'silentsuite-notes/', 'silentsuite-notes/Journal/',
      'silentsuite-notes/Journal/Empty.md', 'silentsuite-notes/Journal/Long.md', 'silentsuite-notes/Journal/Short.md',
      'silentsuite-notes/No notes yet/', 'silentsuite-tasks.ics',
    ])
    const text = (name: string) => zip.file(name)!.async('string')
    const [first, second] = COLLECTIONS[0]!.items.map((item) => deserializeCalendarEvent(item.content as string))
    expect(await text('silentsuite-calendar.ics')).toBe(buildCalendarIcs(serializeEvents([first!, second!]).vcomponents))
    expect(await text('silentsuite-calendar.ics')).toContain('X-KEEP-ME:yes')
    expect(await text('silentsuite-tasks.ics')).toBe(buildCalendarIcs(serializeTasks([deserializeTask(TASK)]).vcomponents))
    expect(await zip.file('silentsuite-contacts.vcf')!.async('uint8array'))
      .toEqual(new Uint8Array(buildContactsVcf(serializeContacts([deserializeContact(CONTACT)]).vcomponents)))
    const long = await text('silentsuite-notes/Journal/Long.md')
    expect(long.startsWith('---\n')).toBe(true)
    expect(long.endsWith(LONG_NOTE)).toBe(true)
  })

  it('leaves out and counts changed, missing and unparsable items, and restores the rest', async () => {
    const changed = await backupRecords(owner, [
      ...COLLECTIONS,
      { type: 'etebase.vevent', items: [{ content: 'not a calendar item' }] },
      { type: 'etebase.vcard', items: [
        { content: '' }, { content: 'not a contact' },
        { content: 'BEGIN:VCARD \t\rVERSION:4.0\rUID:c4\rFN:Classic Mac\rEND:VCARD' },
        { content: 'BEGIN:VCARD \t\r\nVERSION:4.0\r\nUID:c3\r\nFN:Kept from backup\r\nEND:VCARD' },
        { content: 'BEGIN:VCARD\r\nVERSION:4.0\r\nUID:c2\r\nFN:No revision\r\nEND:VCARD' },
      ] },
      { type: 'etebase.vtodo', items: [{ content: TASK }] },
    ])
    const items = changed.filter((record) => record.t === 'item')
    items[0]!.content.chunks[0][1][30] ^= 1
    items[2]!.content.meta[0] ^= 1
    items[4]!.content.chunks[0][1] = null
    // A collection whose key does not open takes its items with it.
    changed.filter((record) => record.t === 'col').at(-1)!.collectionKey[30] ^= 1
    const { zip, counts } = await restoreFiles(await openBackup(backupFile(changed), PASSWORD))
    expect(counts).toEqual({ events: 1, tasks: 0, contacts: 4, notes: 2, other: 1, unreadable: 7 })
    const contacts = await zip.file('silentsuite-contacts.vcf')!.async('string')
    expect(contacts.match(/BEGIN:VCARD/g)).toHaveLength(4)
    expect(contacts).toContain('FN:Classic Mac')
    expect(contacts).toContain('FN:Kept from backup')
    expect(contacts).toContain('FN:No revision')
    expect(await zip.file('silentsuite-calendar.ics')!.async('string')).toContain('SUMMARY:Lunch')
  })

  it('leaves out what the app hides in Birthdays calendars, and counts it', async () => {
    const birthday = { content: event(`ss-bday1-${'a'.repeat(32)}`, 'Zoë') }
    const own = { content: event('e3', 'Own entry') }
    const file = backupFile(await backupRecords(owner, [
      { type: 'etebase.vevent', content: birthdayMarkerContent('active'), items: [birthday, own] },
      { type: 'etebase.vevent', content: birthdayMarkerContent('retired'), items: [birthday] },
    ]))
    const { counts } = await restoreFiles(await openBackup(file, PASSWORD))
    expect(counts).toMatchObject({ events: 1, other: 2, unreadable: 0 })
  })

  it('serializes without the Buffer that Node and the web app\'s bundler provide but the page lacks', () => {
    vi.stubGlobal('Buffer', undefined)
    try {
      const long = 'ö'.repeat(100)
      const retained = CONTACT.replace('END:VCARD', `X-KEEP-ME:${long}\r\nEND:VCARD`)
      expect(serializeEvents([deserializeCalendarEvent(event('e1', long))]).skipped).toBe(0)
      expect(serializeTasks([deserializeTask(TASK)]).skipped).toBe(0)
      expect(serializeContacts([deserializeContact(retained)]).skipped).toBe(0)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
