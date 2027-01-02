import 'fake-indexeddb/auto'
import { webcrypto } from 'node:crypto'
import { ensureEncryptedEnvelope, ensureFingerprint } from '@/app/lib/data-cache'
import { installLocks } from '@/app/lib/__tests__/web-locks-test-utils'
import { getAll, getPendingCount } from '@/app/lib/offline-queue'
import { saveReplicaName } from '@/app/lib/secure-storage'
import { useCalendarStore } from '../use-calendar-store'
import { useTaskStore } from '../use-task-store'
import { useExperimentalStore } from '../use-experimental-store'
import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NoteContactPair } from '@silentsuite/core'
import { bumpAccountEpoch, getAccountEpoch } from '@/app/lib/account-epoch'
import { noteContactLinkMoveCommitted, requestNoteContactLinkRefresh, resetNoteContactLinks } from '@/app/lib/note-contact-links/trigger'
import { useAuthStore } from '../use-auth-store'
import { useContactStore } from '../use-contact-store'
import { useEtebaseStore } from '../use-etebase-store'
import { useNoteStore } from '../use-note-store'
import { useSyncStore } from '../use-sync-store'
import {
  setPrivateLink, privateLinkTimeline, searchPrivateLinkTargets,
  startNoteContactLinkSession,
  useCanLinkNoteContact,
  useCanRemoveUnavailableNoteContactLink,
  useLinkedContacts,
  useLinkedNotes,
  useLinkableContacts,
  useNoteContactLinkStore,
} from '../use-note-contact-link-store'

const transport = vi.hoisted(() => ({
  create: vi.fn(),
  read: vi.fn(),
  setLinked: vi.fn(),
  remapNote: vi.fn(),
  remapContact: vi.fn(),
}))

vi.mock('@silentsuite/core', async (importOriginal) => ({
  ...await importOriginal<typeof import('@silentsuite/core')>(),
  createNoteContactLinkTransport: transport.create,
}))

const pair: NoteContactPair = {
  note: { collectionUid: 'notebook', itemUid: 'note' },
  contact: { collectionUid: 'address-book', itemUid: 'contact' },
}
const otherPair: NoteContactPair = {
  note: { collectionUid: 'notebook', itemUid: 'another-note' },
  contact: { collectionUid: 'address-book', itemUid: 'contact' },
}
const book = { uid: pair.contact.collectionUid, accessLevel: 0, stoken: 'book-token' }
const notebook = { uid: pair.note.collectionUid, accessLevel: 0, stoken: 'note-token' }
const note = { id: pair.note.itemUid, notebookId: notebook.uid, title: 'Same title' }
const contact = { id: pair.contact.itemUid, listId: book.uid, displayName: 'Same name' }
const fetchItem = vi.fn()
const fetchCollection = vi.fn()
let stop: (() => void) | undefined

type Guards = { assertCurrent: () => void; assertWritable: () => void }

function account() {
  return { getCollectionManager: () => ({ fetch: fetchCollection, getItemManager: () => ({ fetch: fetchItem }) }) }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((settle) => { resolve = settle })
  return { promise, resolve }
}

function install(fingerprint = 'account-a') {
  useEtebaseStore.setState({
    isInitialized: true,
    account: account(),
    accountFingerprint: fingerprint,
    collections: { calendar: [], tasks: [], contacts: [book], notes: [notebook], preferences: [] },
    domainLoadState: { calendar: 'loaded', tasks: 'loaded', contacts: 'loaded', notes: 'loaded', preferences: 'unknown' },
    itemCache: new Map([[note.id, { uid: note.id }], [contact.id, { uid: contact.id }]]),
    itemTypeMap: new Map([[note.id, 'notes'], [contact.id, 'contacts']]),
    itemCollectionMap: new Map([[note.id, notebook.uid], [contact.id, book.uid]]),
  })
  useNoteStore.setState({ notes: [note] as never[] })
  useContactStore.setState({ contacts: [contact] as never[] })
}

function setNotebooks(notes: typeof notebook[]) {
  useEtebaseStore.setState((state) => ({ collections: { ...state.collections, notes } }))
}

function removeNote() {
  const state = useEtebaseStore.getState()
  const cache = new Map(state.itemCache)
  const types = new Map(state.itemTypeMap)
  const scopes = new Map(state.itemCollectionMap)
  cache.delete(note.id)
  types.delete(note.id)
  scopes.delete(note.id)
  useEtebaseStore.setState({ itemCache: cache, itemTypeMap: types, itemCollectionMap: scopes })
  useNoteStore.setState({ notes: [] })
}

function start() {
  stop = startNoteContactLinkSession()
  return useNoteContactLinkStore.getState().refresh()
}

beforeEach(() => {
  vi.resetAllMocks()
  bumpAccountEpoch()
  useAuthStore.setState({ canWrite: () => true })
  useSyncStore.setState({ isOnline: true })
  install()
  fetchCollection.mockImplementation(async (uid) => uid === notebook.uid ? notebook : book)
  fetchItem.mockResolvedValue({ uid: note.id, isDeleted: true, verify: () => true })
  transport.read.mockResolvedValue([])
  transport.create.mockImplementation((_account, guards: Guards) => ({
    read: async () => {
      guards.assertCurrent()
      const pairs = await transport.read()
      guards.assertCurrent()
      return pairs
    },
    setLinked: async (target: NoteContactPair, linked: boolean, beforeWrite: () => Promise<void>) => {
      await beforeWrite()
      guards.assertWritable()
      return transport.setLinked(target, linked)
    },
    remapNote: async (source: NoteContactPair['note'], destination: NoteContactPair['note']) => {
      guards.assertWritable()
      return transport.remapNote(source, destination)
    },
    remapContact: async (source: NoteContactPair['contact'], destination: NoteContactPair['contact']) => {
      guards.assertWritable()
      return transport.remapContact(source, destination)
    },
  }))
})

afterEach(() => {
  stop?.()
  stop = undefined
  useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
  useNoteStore.setState({ notes: [] })
  useContactStore.setState({ contacts: [] })
})

describe('private Notes and Contacts link session', () => {
  it('sends no links listing for an account with no notebook, starts with its first one and discovers new pairs on an otherwise idle sync tick', async () => {
    setNotebooks([])
    await start()
    requestNoteContactLinkRefresh(getAccountEpoch())
    await useNoteContactLinkStore.getState().refresh()
    expect(transport.create).not.toHaveBeenCalled()
    expect(transport.read).not.toHaveBeenCalled()
    expect(useNoteContactLinkStore.getState().status).toBe('idle')

    setNotebooks([notebook])
    await waitFor(() => expect(transport.read).toHaveBeenCalledTimes(1))
    await useNoteContactLinkStore.getState().refresh()
    expect(useNoteContactLinkStore.getState().links).toEqual([])
    transport.read.mockResolvedValue([pair])
    requestNoteContactLinkRefresh(getAccountEpoch())
    await useNoteContactLinkStore.getState().refresh()
    expect(useNoteContactLinkStore.getState().links).toEqual([{ noteId: note.id, contactId: contact.id }])
  })

  it('links both ways when endpoints are shared read-only and refuses without online account write access', async () => {
    await start()
    useContactStore.setState({ contacts: [contact, { id: 'temporary', listId: book.uid }] as never[] })
    const { result } = renderHook(() => ({
      contacts: useLinkedContacts(note.id),
      notes: useLinkedNotes(contact.id),
      candidates: useLinkableContacts(),
      canLink: useCanLinkNoteContact(note.id, contact.id),
    }))
    expect(result.current.canLink).toBe(true)
    expect(result.current.candidates).toEqual([contact])
    const actions = useNoteContactLinkStore.getState()
    transport.setLinked.mockResolvedValue([pair])
    await act(async () => { expect(await actions.setLinked(note.id, contact.id, true)).toBe('saved') })
    expect(result.current.contacts).toEqual([{ id: contact.id, collectionId: book.uid, item: contact }])
    expect(result.current.notes).toEqual([{ id: note.id, collectionId: notebook.uid, item: note }])

    act(() => useAuthStore.setState({ canWrite: () => false }))
    expect(result.current.canLink).toBe(false)
    expect(await actions.setLinked(note.id, contact.id, false)).toBe('unavailable')
    act(() => {
      useAuthStore.setState({ canWrite: () => true })
      useSyncStore.setState({ isOnline: false })
    })
    expect(result.current.canLink).toBe(false)
    expect(await actions.setLinked(note.id, contact.id, false)).toBe('unavailable')
    expect(transport.setLinked).toHaveBeenCalledTimes(1)
  })

  it('never publishes an old read after the last notebook goes or a new account restores', async () => {
    const old = deferred<NoteContactPair[]>()
    transport.read.mockReturnValueOnce(old.promise)
    const pending = start()
    await waitFor(() => expect(transport.read).toHaveBeenCalledTimes(1))
    setNotebooks([])
    expect(useNoteContactLinkStore.getState().status).toBe('idle')
    requestNoteContactLinkRefresh(getAccountEpoch())
    expect(transport.read).toHaveBeenCalledTimes(1)
    bumpAccountEpoch()
    resetNoteContactLinks()
    // Old account writes to its display map before the replacement is published.
    useEtebaseStore.setState({ itemCache: new Map() })
    expect(transport.read).toHaveBeenCalledTimes(1)
    install('account-b')
    await useNoteContactLinkStore.getState().refresh()
    old.resolve([pair])
    await pending
    expect(useNoteContactLinkStore.getState().links).toEqual([])
    expect(useNoteContactLinkStore.getState().status).toBe('ready')
  })

  it('ignores a queued pair write when the exact endpoint scope changes', async () => {
    await start()
    const hold = deferred<NoteContactPair[]>()
    transport.read.mockReturnValueOnce(hold.promise)
    const outstanding = useNoteContactLinkStore.getState().refresh()
    const link = useNoteContactLinkStore.getState().setLinked(note.id, contact.id, true)
    useEtebaseStore.setState({ itemCollectionMap: new Map([[note.id, notebook.uid], [contact.id, 'other-book']]) })
    hold.resolve([])
    await outstanding
    expect(await link).toBe('unavailable')
    expect(transport.setLinked).not.toHaveBeenCalled()
  })

  it('offers exact removal after scoped absence and tombstones only that pair', async () => {
    transport.read.mockResolvedValue([pair, otherPair])
    removeNote()
    await start()
    const { result } = renderHook(() => useLinkedNotes(contact.id))
    const unavailable = result.current[0]
    expect(unavailable).toMatchObject({ id: note.id, collectionId: notebook.uid, item: null })
    if (!unavailable || unavailable.item !== null) throw new Error('Expected unavailable note row')
    const { result: canRemove } = renderHook(() => useCanRemoveUnavailableNoteContactLink(unavailable.linkKey))
    expect(canRemove.current).toBe(true)
    transport.setLinked.mockResolvedValue([otherPair])
    await act(async () => {
      expect(await useNoteContactLinkStore.getState().removeUnavailable(unavailable.linkKey)).toBe('saved')
    })
    expect(transport.setLinked).toHaveBeenCalledExactlyOnceWith(pair, false)
    expect(result.current).toEqual([])
    expect(canRemove.current).toBe(false)
  })

  it('withholds stale proof on a failed domain and refuses a collection-revocation 404', async () => {
    transport.read.mockResolvedValue([pair])
    removeNote()
    const etebase = useEtebaseStore.getState()
    useEtebaseStore.setState({ domainLoadState: { ...etebase.domainLoadState, notes: 'failed' } })
    await start()
    const { result } = renderHook(() => useLinkedNotes(contact.id))
    expect(result.current).toEqual([])
    expect(fetchItem).not.toHaveBeenCalled()
    const notFound = Object.assign(new Error(), { name: 'NotFoundError' })
    fetchItem.mockRejectedValue(notFound)
    fetchCollection.mockResolvedValueOnce(notebook).mockRejectedValueOnce(notFound)
    await act(async () => {
      useEtebaseStore.setState({ domainLoadState: etebase.domainLoadState })
      await useNoteContactLinkStore.getState().refresh()
    })
    expect(result.current).toEqual([])
    expect(useNoteContactLinkStore.getState().missing.size).toBe(0)
    expect(transport.setLinked).not.toHaveBeenCalled()
  })

  it('drops unavailable rows when the current private inventory cannot be read', async () => {
    transport.read.mockResolvedValue([pair])
    removeNote()
    await start()
    const { result } = renderHook(() => useLinkedNotes(contact.id))
    expect(result.current).toHaveLength(1)
    transport.read.mockRejectedValue(new Error('inventory unavailable'))
    await act(async () => { await useNoteContactLinkStore.getState().refresh() })
    expect(useNoteContactLinkStore.getState().status).toBe('error')
    expect(useNoteContactLinkStore.getState().unreadableChanges).toBe(false)
    expect(result.current).toEqual([])
  })

  it('drops the unavailable action if the exact endpoint becomes live before dispatch', async () => {
    transport.read.mockResolvedValue([pair])
    removeNote()
    await start()
    const key = [...useNoteContactLinkStore.getState().missing.keys()][0]!
    fetchItem.mockResolvedValue({ uid: note.id, isDeleted: false })
    expect(await useNoteContactLinkStore.getState().removeUnavailable(key)).toBe('unavailable')
    expect(useNoteContactLinkStore.getState().missing.size).toBe(0)
    expect(transport.setLinked).not.toHaveBeenCalled()
  })

  it('retries a confirmed move on the next sync trigger using exact source and destination scopes', async () => {
    await start()
    const epoch = getAccountEpoch()
    const destination = { collectionUid: 'destination', itemUid: 'moved-note' }
    transport.remapNote.mockRejectedValueOnce(new Error('uncertain')).mockResolvedValue([{ ...pair, note: destination }])
    noteContactLinkMoveCommitted({ epoch, source: pair.note, destination })
    await useNoteContactLinkStore.getState().refresh()
    expect(useNoteContactLinkStore.getState().status).toBe('error')
    requestNoteContactLinkRefresh(epoch)
    await useNoteContactLinkStore.getState().refresh()
    expect(transport.remapNote.mock.calls).toEqual([[pair.note, destination], [pair.note, destination]])
    expect(useNoteContactLinkStore.getState().pairs).toEqual([{ ...pair, note: destination }])
  })

  it('follows a contact moved to another address book', async () => {
    await start()
    const destination = { collectionUid: 'destination', itemUid: 'moved-contact' }
    transport.remapContact.mockResolvedValue([{ ...pair, contact: destination }])
    noteContactLinkMoveCommitted({ epoch: getAccountEpoch(), domain: 'contacts', source: pair.contact, destination })
    await useNoteContactLinkStore.getState().refresh()
    expect(transport.remapContact.mock.calls).toEqual([[pair.contact, destination]])
    expect(transport.remapNote).not.toHaveBeenCalled()
    expect(useNoteContactLinkStore.getState().pairs).toEqual([{ ...pair, contact: destination }])
  })
})

describe('private links experiment', () => {
  const event = { collectionUid: 'read-only-calendar', itemUid: 'master' }
  const task = { collectionUid: 'list', itemUid: 'task' }
  const refs = [event, task, pair.note, pair.contact]

  beforeEach(() => {
    useExperimentalStore.setState({ hydrated: true, privateLinksAccounts: [] })
    const state = useEtebaseStore.getState()
    for (const [ref, domain] of [[event, 'calendar'], [task, 'tasks']] as const) {
      state.collections[domain].push({ uid: ref.collectionUid, accessLevel: 0 })
      state.itemCollectionMap.set(ref.itemUid, ref.collectionUid)
      state.itemTypeMap.set(ref.itemUid, domain)
      state.itemCache.set(ref.itemUid, { uid: ref.itemUid })
    }
    useCalendarStore.setState({ events: [{ id: event.itemUid, title: 'Weekly', calendarId: event.collectionUid, startDate: new Date(4), recurrenceRule: 'FREQ=WEEKLY' }] as never[] })
    useTaskStore.setState({ tasks: [{ id: task.itemUid, title: 'Call', listId: task.collectionUid, due_date: new Date(1) }] as never[] })
    useNoteStore.setState({ notes: [{ ...note, updated_at: new Date(2) }] as never[] })
    useContactStore.setState({ contacts: [{ ...contact, updated_at: new Date(3) }] as never[] })
    const records = new Map<string, NoteContactPair>()
    transport.create.mockImplementation((_account, guards: Guards, scope?: string) => {
      const read = async () => [...records.values()].filter(p =>
        (p.note.collectionUid === notebook.uid && p.contact.collectionUid === book.uid) === !scope)
      return {
        read,
        remapNote: async (from: NoteContactPair['note'], to: NoteContactPair['note']) => {
          await transport.remapNote(from, to)
          return read()
        },
        setLinked: async (target: NoteContactPair, linked: boolean, beforeWrite: () => void) => {
          guards.assertWritable()
          beforeWrite()
          await transport.setLinked(target, linked)
          return read()
        },
      }
    })
    transport.setLinked.mockImplementation(async (p, active) => {
      if (active) records.set(JSON.stringify(p), p)
      else records.delete(JSON.stringify(p))
      return [...records.values()]
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    useExperimentalStore.setState({ privateLinksAccounts: [] })
    useCalendarStore.setState({ events: [] })
    useTaskStore.setState({ tasks: [] })
  })

  it('gates both directions, resolves the master once, sorts locally and drops revoked or deleted rows', async () => {
    await start()
    expect(await setPrivateLink(task, event, true)).toBe('unavailable')
    useExperimentalStore.setState({ privateLinksAccounts: ['account-a'] })
    await useNoteContactLinkStore.getState().refresh()
    expect(searchPrivateLinkTargets(task, 'weekly').map(row => row.ref)).toEqual([event])
    for (const [i, a] of refs.entries()) {
      expect(await setPrivateLink(a, a, true)).toBe('unavailable')
      for (const b of refs.slice(i + 1)) {
        expect(await setPrivateLink(a, b, true)).toBe('saved')
        expect(privateLinkTimeline(b).map(row => row.ref)).toContainEqual(a)
        expect(await setPrivateLink(b, a, false)).toBe('saved')
        expect(privateLinkTimeline(a).map(row => row.ref)).not.toContainEqual(b)
        expect(await setPrivateLink(b, a, true)).toBe('saved')
      }
    }
    expect(searchPrivateLinkTargets(task, 'weekly')).toEqual([])
    expect(privateLinkTimeline(pair.contact).map(row => row.ref)).toEqual([event, pair.note, task])
    expect(privateLinkTimeline(pair.contact, 'WEEK').map(row => row.ref)).toEqual([event])
    removeNote()
    useEtebaseStore.setState(state => ({ collections: { ...state.collections, contacts: [] } }))
    expect(privateLinkTimeline(pair.contact)).toEqual([])
    expect(privateLinkTimeline(event).map(row => row.ref)).toEqual([task])
    useExperimentalStore.setState({ privateLinksAccounts: [] })
    expect(privateLinkTimeline(event)).toEqual([])
  })

  it('seals offline edits, restores on restart and replays when online', async ({ onTestFinished }) => {
    vi.stubGlobal('crypto', webcrypto)
    onTestFinished(installLocks())
    await ensureFingerprint('account-a')
    expect(await ensureEncryptedEnvelope(getAccountEpoch(), 'account-a')).toBe(true)
    useExperimentalStore.setState({ privateLinksAccounts: ['account-a'] })
    useSyncStore.setState({ isOnline: false })
    await start()
    expect(await setPrivateLink(task, event, true)).toBe('queued')
    expect(transport.setLinked).not.toHaveBeenCalled()
    const sealed = await getAll()
    expect(await getPendingCount({ accountFingerprint: 'account-a', accountEpoch: getAccountEpoch() })).toBe(1)
    expect(JSON.stringify(sealed)).not.toContain(event.collectionUid)
    stop?.()
    await start()
    expect(privateLinkTimeline(event).map(row => row.ref)).toEqual([task])
    useSyncStore.setState({ isOnline: true })
    await useNoteContactLinkStore.getState().refresh()
    expect(transport.setLinked).toHaveBeenCalledTimes(1)
    expect(await getAll()).toEqual([])
    expect(privateLinkTimeline(event).map(row => row.ref)).toEqual([task])
  })
  it('blocks newer writes behind unreadable work and holds the replay lock through acknowledgement', async ({ onTestFinished }) => {
    vi.stubGlobal('crypto', webcrypto)
    onTestFinished(installLocks())
    const { holdReplayLock, putKeptEntries } = await import('@/app/lib/offline-queue')
    const guard = { accountEpoch: getAccountEpoch(), accountFingerprint: 'account-a' }
    await ensureFingerprint('account-a')
    await ensureEncryptedEnvelope(getAccountEpoch(), 'account-a')
    useExperimentalStore.setState({ privateLinksAccounts: ['account-a'] })
    useSyncStore.setState({ isOnline: false })
    await start()
    expect(await setPrivateLink(task, event, true)).toBe('queued')
    const [entry] = await getAll()
    await putKeptEntries([{ ...entry!, sealed: { iv: [0], ct: [1] } }], guard)
    useSyncStore.setState({ isOnline: true })
    expect(await setPrivateLink(task, event, false)).toBe('failed')
    expect(useNoteContactLinkStore.getState().unreadableChanges).toBe(true)
    expect(transport.setLinked).not.toHaveBeenCalled()
    await putKeptEntries([entry!], guard)
    const hold = deferred<NoteContactPair[]>()
    transport.setLinked.mockReturnValueOnce(hold.promise)
    const replay = useNoteContactLinkStore.getState().refresh()
    await waitFor(() => expect(transport.setLinked).toHaveBeenCalledOnce())
    try {
      expect(await holdReplayLock('exclusive', 20)).toBeNull()
    } finally { hold.resolve([]) }
    await replay
    expect(await getAll()).toEqual([])
    expect(useNoteContactLinkStore.getState().unreadableChanges).toBe(false)
  })

  it('still reads and edits remote links with an unreadable snapshot after account takeover', async ({ onTestFinished }) => {
    vi.stubGlobal('crypto', webcrypto)
    onTestFinished(installLocks())
    await ensureFingerprint('account-b')
    await ensureFingerprint('account-a')
    await ensureEncryptedEnvelope(getAccountEpoch(), 'account-a')
    await saveReplicaName('private-link-snapshot', { iv: [0], ct: [1] }, () => true)
    useExperimentalStore.setState({ privateLinksAccounts: ['account-a'] })
    await start()
    expect(useNoteContactLinkStore.getState().status).toBe('ready')
    expect(await setPrivateLink(pair.note, pair.contact, true)).toBe('saved')
    expect(privateLinkTimeline(pair.note).map(row => row.ref)).toEqual([pair.contact])
  })

  it('keeps a move in this session until write access returns without queuing a warning', async ({ onTestFinished }) => {
    vi.stubGlobal('crypto', webcrypto)
    onTestFinished(installLocks())
    await ensureFingerprint('account-a')
    await ensureEncryptedEnvelope(getAccountEpoch(), 'account-a')
    useExperimentalStore.setState({ privateLinksAccounts: ['account-a'] })
    await start()
    useAuthStore.setState({ canWrite: () => false })
    const destination = { collectionUid: 'moved', itemUid: 'copy' }
    noteContactLinkMoveCommitted({ epoch: getAccountEpoch(), domain: 'calendar', source: event, destination })
    await useNoteContactLinkStore.getState().refresh()
    expect(await getAll()).toEqual([])
    expect(transport.remapNote).not.toHaveBeenCalled()
    useAuthStore.setState({ canWrite: () => true })
    await useNoteContactLinkStore.getState().refresh()
    expect(transport.remapNote).toHaveBeenCalledWith(event, destination)
    await useNoteContactLinkStore.getState().refresh()
    expect(transport.remapNote).toHaveBeenCalledTimes(1)
    expect(await getAll()).toEqual([])
  })

  it('applies a confirmed calendar move before replaying an offline link', async ({ onTestFinished }) => {
    vi.stubGlobal('crypto', webcrypto)
    onTestFinished(installLocks())
    await ensureFingerprint('account-a')
    await ensureEncryptedEnvelope(getAccountEpoch(), 'account-a')
    useExperimentalStore.setState({ privateLinksAccounts: ['account-a'] })
    useSyncStore.setState({ isOnline: false })
    await start()
    expect(await setPrivateLink(event, task, true)).toBe('queued')
    const destination = { collectionUid: 'moved', itemUid: 'copy' }
    const state = useEtebaseStore.getState()
    state.collections.calendar.push({ uid: destination.collectionUid, accessLevel: 0 })
    state.itemTypeMap.set(destination.itemUid, 'calendar')
    state.itemCache.set(destination.itemUid, { uid: destination.itemUid })
    state.itemCollectionMap.set(destination.itemUid, destination.collectionUid)
    useCalendarStore.setState(state => ({
      events: state.events.map(row => ({ ...row, id: destination.itemUid, calendarId: destination.collectionUid })),
    }))
    noteContactLinkMoveCommitted({ epoch: getAccountEpoch(), domain: 'calendar', source: event, destination })
    await useNoteContactLinkStore.getState().refresh()
    stop?.()
    useSyncStore.setState({ isOnline: true })
    await start()
    expect(transport.remapNote).toHaveBeenCalledWith(event, destination)
    expect(privateLinkTimeline(task).map(row => row.ref)).toEqual([destination])
    expect(await getAll()).toEqual([])
  })

})
