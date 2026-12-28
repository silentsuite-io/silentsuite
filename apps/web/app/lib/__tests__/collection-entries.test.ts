import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { publishAndroidPresentation } from '../android-presentation'
import { listCollectionEntries, listEntryVersions, restoreEntryVersion, type CollectionEntry } from '../collection-entries'
import { parseCollectionHash, sharingCollection, collectionHref } from '../collection-link'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'

vi.mock('@/app/lib/android-bundle', async original => ({ ...await original<object>(), isAndroidBundle: true }))
const queue = vi.hoisted(() => ({ getAll: vi.fn(async () => [] as unknown[]) }))
vi.mock('@/app/lib/offline-queue', async original => ({ ...await original<object>(), getAll: queue.getAll }))
const core = vi.hoisted(() => ({
  listItems: vi.fn(), listItemRevisions: vi.fn(), getCollection: vi.fn(), createItem: vi.fn(), updateItemIfUnchanged: vi.fn(),
}))
const phone = vi.hoisted(() => ({ waiting: vi.fn(async () => false) }))
vi.mock('@/app/lib/android-unsent-changes', () => ({ phoneEditsWaiting: phone.waiting }))
vi.mock('@silentsuite/core', async original => ({ ...await original<object>(), ...core }))

const card = (name: string, uid = 'c1') => `BEGIN:VCARD\r\nVERSION:4.0\r\nUID:${uid}\r\nFN:${name}\r\nEND:VCARD\r\n`
const item = (uid: string, content: string, { mtime = 1000, deleted = false, etag = uid + '-1' }: { mtime?: number; deleted?: boolean; etag?: string } = {}) => ({
  uid, etag, isDeleted: deleted, getMeta: () => ({ name: uid, mtime }), getContent: async () => new TextEncoder().encode(content),
}) as unknown as CollectionEntry['item']
const book = { uid: 'book', accessLevel: 1, isDeleted: false, getContent: async () => '' }
const list = async () => {
  let entries: CollectionEntry[] = []
  await listCollectionEntries('contacts', book as never, next => { entries = next })
  return entries
}

beforeEach(() => {
  publishAndroidPresentation({ calendar: false, contacts: false, tasks: false })
  for (const mock of Object.values(core)) mock.mockReset()
  core.getCollection.mockResolvedValue(book)
  queue.getAll.mockResolvedValue([])
  useEtebaseStore.setState({ account: {} as never, accountFingerprint: 'fp' })
  useAuthStore.setState({ hostedPlan: null, canWrite: () => true } as never)
})
afterEach(() => { useEtebaseStore.setState({ account: null, accountFingerprint: null }) })

it('lists every page newest first and leaves out cleaned-up deletions', async () => {
  core.listItems
    .mockResolvedValueOnce({ items: [item('a', card('Ann\\, Bee'), { mtime: 1 }), item('gone', '', { deleted: true, mtime: 0 })], stoken: 's1', done: false })
    .mockResolvedValueOnce({ items: [item('b', card('Bob'), { mtime: 3 }), item('d', '', { deleted: true, mtime: 2 })], stoken: 's2', done: true })
  expect((await list()).map(({ uid, title, deleted }) => [uid, title, deleted])).toEqual([['b', 'Bob', false], ['d', '', true], ['a', 'Ann, Bee', false]])
  expect(core.listItems.mock.calls.map(call => call[2])).toEqual([null, 's1'])
})

it('reads the name inside the event, not a time zone or a folded half', async () => {
  const { entryTitle } = await import('../collection-entries')
  expect(entryTitle('calendar', 'BEGIN:VCALENDAR\r\nBEGIN:VTIMEZONE\r\nSUMMARY:no\r\nEND:VTIMEZONE\r\nBEGIN:VEVENT\r\nSUMMARY;ALTREP="http://x:1/":Long\r\n  name\r\nEND:VEVENT\r\n', {})).toBe('Long name')
})

it('takes the versions before a web deletion, which keeps nothing itself', async () => {
  const deleted = item('d', '', { deleted: true, etag: 'd-3' })
  core.listItemRevisions
    .mockResolvedValueOnce({ items: [deleted, item('d', card('Dee'), { etag: 'd-2' })], iterator: 'i', done: false })
    .mockResolvedValueOnce({ items: [item('d', card('D'), { etag: 'd-1' })], iterator: null, done: true })
  const versions = await listEntryVersions('contacts', book as never, { uid: 'd', title: '', changedAt: 1, deleted: true, item: deleted })
  expect(versions.map(({ etag }) => etag)).toEqual(['d-2', 'd-1'])
})

const version = { etag: 'old', changedAt: 1, content: card('Old'), meta: { name: 'a', mtime: 1, extra: 'kept' } }
const entry = (deleted = false): CollectionEntry => ({ uid: 'a', title: 'Ann', changedAt: 2, deleted, item: item('a', deleted ? '' : card('Ann'), { deleted }) })

it('replaces a live entry only at the version shown', async () => {
  core.updateItemIfUnchanged.mockResolvedValueOnce({ kind: 'saved' }).mockResolvedValueOnce({ kind: 'conflict' })
  const shown = entry()
  expect(await restoreEntryVersion('contacts', 'book', shown, version)).toBe('restored')
  expect(core.updateItemIfUnchanged.mock.calls[0]!.slice(2, 5)).toEqual([shown.item, version.content, { name: 'a', extra: 'kept', mtime: expect.any(Number) }])
  expect(await restoreEntryVersion('contacts', 'book', shown, version)).toBe('changed')
  expect(core.createItem).not.toHaveBeenCalled()
})

it('brings a deleted entry back once, as a new one', async () => {
  core.listItems.mockResolvedValueOnce({ items: [item('b', card('Bob', 'c2'))], stoken: 's', done: true })
  core.createItem.mockResolvedValue({})
  expect(await restoreEntryVersion('contacts', 'book', entry(true), version)).toBe('restored')
  expect(core.createItem.mock.calls[0]!.slice(2, 4)).toEqual([version.content, { extra: 'kept', mtime: expect.any(Number) }])
  core.listItems.mockResolvedValueOnce({ items: [item('new', card('Old'))], stoken: 's', done: true })
  expect(await restoreEntryVersion('contacts', 'book', entry(true), version)).toBe('changed')
  expect(core.createItem).toHaveBeenCalledTimes(1)
})

it('refuses without access, with an edit waiting, in a Birthdays calendar and after an account change', async () => {
  core.getCollection.mockResolvedValueOnce({ ...book, accessLevel: 0 })
  expect(await restoreEntryVersion('contacts', 'book', entry(), version)).toBe('readOnly')
  queue.getAll.mockResolvedValueOnce([{ collectionType: 'contacts', itemUid: 'a' }])
  expect(await restoreEntryVersion('contacts', 'book', entry(), version)).toBe('unsaved')
  phone.waiting.mockResolvedValueOnce(true)
  expect(await restoreEntryVersion('contacts', 'book', entry(), version)).toBe('unsaved')
  expect(phone.waiting).toHaveBeenLastCalledWith('contacts', 'book', 'a')
  core.getCollection.mockResolvedValueOnce({ ...book, getContent: async () => JSON.stringify({ type: 'silentsuite.birthdays', v: 1, state: 'active' }) })
  expect(await restoreEntryVersion('calendar', 'book', entry(), version)).toBe('readOnly')
  core.getCollection.mockImplementationOnce(async () => {
    useEtebaseStore.setState({ account: {} as never, accountFingerprint: 'other' })
    return book
  })
  expect(await restoreEntryVersion('contacts', 'book', entry(), version)).toBe('failed')
  expect(core.updateItemIfUnchanged).not.toHaveBeenCalled()
})

it('names a collection only by a safe fragment', () => {
  expect(collectionHref({ type: 'contacts', uid: 'b_1', deleted: true })).toBe('/settings/collection/#contacts/b_1/deleted')
  expect(parseCollectionHash('#contacts/b_1/deleted')).toEqual({ type: 'contacts', uid: 'b_1', deleted: true })
  expect(parseCollectionHash('#contacts/deleted')).toEqual({ type: 'contacts', uid: undefined, deleted: true })
  for (const bad of ['', '#preferences/x', '#calendar/../x', '#calendar/a b', '#calendar/']) expect(parseCollectionHash(bad)).toBeNull()
  expect(sharingCollection('#collection=b_1')).toBe('b_1')
  expect(sharingCollection('#android-account=x')).toBeNull()
})
