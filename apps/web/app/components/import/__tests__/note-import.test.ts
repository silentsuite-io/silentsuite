import { beforeEach, expect, it, vi } from 'vitest'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useNoteStore } from '@/app/stores/use-note-store'
import { useNotebookStore } from '@/app/stores/use-notebook-store'
import { useFreeSelection } from '@/app/lib/hosted-plan'
import { getAccountEpoch } from '@/app/lib/account-epoch'
import { notebookImport, planNotes } from '../note-import'

const queue = vi.hoisted(() => ({ enqueue: vi.fn(), getAll: vi.fn(), readOutstanding: vi.fn() }))
vi.mock('@/app/lib/offline-queue', async original => ({ ...await original<object>(), ...queue }))
const fresh = vi.hoisted(() => vi.fn())
vi.mock('@silentsuite/core', async original => ({ ...await original<object>(), getCollection: fresh }))

const notebook = { uid: 'book', accessLevel: 1, item: {}, stoken: 'current' }
const row = { path: 'a.md', title: 'a', offset: 0, modified: 100,
  file: { arrayBuffer: async () => new TextEncoder().encode('hello').buffer } as File }
const item = (uid: string, etag = 'old') => ({
  uid, etag, encryptedItem: { lastEtag: etag }, getMeta: () => ({ name: 'a' }),
  _clone: () => item(uid, 'new'), setMeta: vi.fn(), setContent: vi.fn(),
})
const manager = { fetch: vi.fn(), create: vi.fn(), transaction: vi.fn(), list: vi.fn() }
const progress = vi.fn()

beforeEach(() => {
  vi.resetAllMocks()
  fresh.mockResolvedValue(notebook)
  queue.getAll.mockResolvedValue([])
  queue.readOutstanding.mockResolvedValue([])
  manager.list.mockResolvedValue({ data: [], done: true })
  manager.create.mockResolvedValue(item('created'))
  useAuthStore.setState({ canWrite: () => true, hostedPlan: 'premium' })
  useNotebookStore.setState({ lists: [{ id: 'book', accessLevel: 1, name: 'Book', visible: true, color: '' }] })
  useEtebaseStore.setState(state => ({
    account: { getCollectionManager: () => ({ getItemManager: () => manager }) }, accountFingerprint: 'test',
    collections: { ...state.collections, notes: [notebook] }, itemCache: new Map(), itemTypeMap: new Map(),
    itemCollectionMap: new Map(), domainLoadState: { ...state.domainLoadState, notes: 'loaded' },
  }))
  useNoteStore.setState({ notes: [] })
})

it('matches normalized titles and never updates ambiguous matches', () => {
  const rows = [{ ...row, title: 'é' }, { ...row, title: 'e\u0301' }]
  const existing = new Map([['é', [{ uid: 'id', etag: 'r' }]]])
  expect(planNotes(rows, existing, 'update').skipped).toHaveLength(2)
  expect(planNotes(rows, existing, 'skip').jobs).toHaveLength(0)
  expect(planNotes(rows, existing, 'add').jobs).toHaveLength(2)
  expect(planNotes(rows, new Map(), 'skip').jobs).toHaveLength(2)
})

it('counts queued Free notes and exempts incoming notebooks', async () => {
  useAuthStore.setState({ hostedPlan: 'free' })
  queue.getAll.mockResolvedValue([{ type: 'create', collectionType: 'notes', tempId: 'pending' }])
  const session = notebookImport('book', () => true)
  expect((await session.inspect()).available).toBe(9)
  useFreeSelection.setState({ epoch: getAccountEpoch(), usage: { incomingCollections: ['book'], editableCollections: ['book'], ownedCollections: [] } as any })
  expect((await session.inspect()).available).toBe(Infinity)
  useFreeSelection.setState({ usage: null })
})

it('reconciles an acknowledged create after the response is lost', async () => {
  manager.transaction.mockRejectedValueOnce(new Error('offline'))
  const run = notebookImport('book', () => true).start([{ row }], [])
  await expect(run(progress)).rejects.toThrow('offline')
  expect(progress).not.toHaveBeenCalled()
  manager.fetch.mockResolvedValue(item('created'))
  await run(progress)
  expect(manager.transaction).toHaveBeenCalledTimes(1)
  expect(progress).toHaveBeenCalledWith(1)
  expect(queue.enqueue).not.toHaveBeenCalled()
})

it('retries the same update revision and never queues later rows', async () => {
  const match = { uid: 'id', etag: 'old' }
  useNoteStore.setState({ notes: [{ id: 'id', revision: 'old', notebookId: 'book' } as any], canWriteNote: () => true })
  manager.fetch.mockResolvedValue(item('id'))
  manager.transaction.mockRejectedValueOnce(new Error('offline'))
  const run = notebookImport('book', () => true).start([{ row, match }, { row }], [])
  await expect(run(progress)).rejects.toThrow('offline')
  expect(manager.create).not.toHaveBeenCalled()
  await run(progress)
  expect(manager.transaction.mock.calls[0]![0][0]).toBe(manager.transaction.mock.calls[1]![0][0])
  expect(progress).toHaveBeenLastCalledWith(2)
  expect(queue.enqueue).not.toHaveBeenCalled()
})

it('stops after account changes before committing', async () => {
  manager.create.mockImplementation(() => {
    useEtebaseStore.setState({ accountFingerprint: 'other' })
    return item('created')
  })
  await expect(notebookImport('book', () => true).start([{ row }], [])(progress)).rejects.toThrow()
  expect(manager.transaction).not.toHaveBeenCalled()
})

it('skips a file that disappeared after preview and continues with later notes', async () => {
  const gone = { ...row, path: 'gone.md', file: { arrayBuffer: async () => { throw new Error('Removed') } } as unknown as File }
  manager.create.mockResolvedValueOnce(item('a')).mockResolvedValueOnce(item('b'))
  const skipped: { path: string; reason: string }[] = []
  const run = notebookImport('book', () => true).start([{ row }, { row: gone }, { row }], skipped)
  await run(progress)
  expect(skipped).toEqual([{ path: 'gone.md', reason: 'File changed or unavailable' }])
  expect(useNoteStore.getState().notes.map(note => note.id)).toEqual(['a', 'b'])
  expect(progress).toHaveBeenLastCalledWith(2)
})

it('advances past an unreadable batch and reports each file once across resume', async () => {
  const gone = { ...row, file: { arrayBuffer: async () => { throw new Error('Removed') } } as unknown as File }
  const skipped: { path: string; reason: string }[] = []
  const jobs = [...Array.from({ length: 10 }, () => ({ row: gone })), { row }, { row: gone }]
  manager.transaction.mockRejectedValueOnce(new Error('offline'))
  const run = notebookImport('book', () => true).start(jobs, skipped)
  await expect(run(progress)).rejects.toThrow('offline')
  expect(skipped).toHaveLength(10)
  manager.fetch.mockResolvedValue(item('created'))
  await run(progress)
  expect(skipped).toHaveLength(11)
  expect(manager.transaction).toHaveBeenCalledTimes(1)
  expect(progress).toHaveBeenLastCalledWith(1)
})
