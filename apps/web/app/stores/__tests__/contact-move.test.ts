// @vitest-environment node
// The pinned Etebase SDK and libsodium reject byte arrays from the jsdom realm, as in the web744 suites.
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { _resetForTests as resetOfflineQueue, _setEncryptedQueuePersistenceAvailableForTests, getAll, insertIfNoOutstanding, replay } from '@/app/lib/offline-queue'
import { _resetForTests as resetDataCache } from '@/app/lib/data-cache'
import { useFreeSelection } from '@/app/lib/hosted-plan'
import { bumpAccountEpoch, getAccountEpoch } from '@/app/lib/account-epoch'
import { failCommits } from '@/app/lib/__tests__/idb-commit-failure'
import { bindNoteContactLinkSync } from '@/app/lib/note-contact-links/trigger'
import { deserializeContact } from '@silentsuite/core'

const mocks = vi.hoisted(() => ({ showErrorToast: vi.fn(), requestBirthdayReconcile: vi.fn() }))
vi.mock('@/app/stores/use-toast-store', () => ({ showErrorToast: mocks.showErrorToast }))
vi.mock('@/app/lib/birthday-calendar/trigger', () => ({ requestBirthdayReconcile: mocks.requestBirthdayReconcile }))
vi.mock('@/app/stores/use-label-suggestions-store', () => ({
  useLabelSuggestionsStore: { getState: () => ({ recordUsage: vi.fn() }) },
}))

import { useEtebaseStore } from '../use-etebase-store'
import { registerContactOwner, resetContactLifecycle, setContactFieldDraft, useContactStore } from '../use-contact-store'
import { useContactListStore } from '../use-contact-list-store'
import { useAuthStore } from '../use-auth-store'
import { useSyncStore } from '../use-sync-store'
import { EtebaseRequest, ReferenceServer, deleteDatabase, installContactAccount, makeSavedContact, queueGuard, respond } from './web744-sdk-fixture'

vi.setConfig({ testTimeout: 20_000 })

// Labels, a photo, a birthday, the favorite and a property this app does not know.
const VCARD = [
  'BEGIN:VCARD', 'VERSION:3.0', 'UID:vcard-move', 'FN:Ada Example', 'N:Example;Ada;;;', 'BDAY:1990-04-02',
  'CATEGORIES:Family,Chess', 'PHOTO;ENCODING=b;TYPE=PNG:iVBORw0KGgo=', 'X-SILENTSUITE-FAVORITE:1', 'X-OTHER-APP:kept', 'END:VCARD',
].join('\r\n')

const requestPath = (url: string) => new URL(url).pathname.split('/').filter(Boolean).map(decodeURIComponent).join('/')
const isWriteTo = (collection: any, url: string, options: any) => String(options?.method ?? 'get').toLowerCase() === 'post'
  && requestPath(url).includes(collection.uid) && /item\/(transaction|batch)$/.test(requestPath(url))

describe('moving a contact to another address book', () => {
  const originalRequest = EtebaseRequest.default
  const originalReplay = useSyncStore.getState().replayOfflineQueue
  const onLine = Object.getOwnPropertyDescriptor(globalThis.navigator, 'onLine')
  const setOnline = (online: boolean) => Object.defineProperty(globalThis.navigator, 'onLine', { configurable: true, get: () => online })
  let server: ReferenceServer
  let writes: string[]

  const answerNormally = () => {
    EtebaseRequest.default = (url: string, options: any) => {
      if (String(options?.method ?? 'get').toLowerCase() === 'post' && /item\/(transaction|batch)$/.test(requestPath(url))) writes.push(requestPath(url))
      return server.handle(url, options)
    }
  }

  beforeEach(async () => {
    await resetOfflineQueue()
    await resetDataCache()
    await deleteDatabase('silentsuite-offline-queue')
    await deleteDatabase('silentsuite-data-cache')
    resetContactLifecycle()
    mocks.showErrorToast.mockReset()
    mocks.requestBirthdayReconcile.mockReset()
    server = new ReferenceServer()
    writes = []
    answerNormally()
    setOnline(true)
    // The move sends a queued delete at once; the tests replay it themselves.
    useSyncStore.setState({ replayOfflineQueue: async () => 0 })
    useAuthStore.setState({ canWrite: () => true } as any)
  })

  afterEach(() => {
    EtebaseRequest.default = originalRequest
    useSyncStore.setState({ replayOfflineQueue: originalReplay })
    if (onLine) Object.defineProperty(globalThis.navigator, 'onLine', onLine)
    else delete (globalThis.navigator as any).onLine
    resetContactLifecycle()
    useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
    useContactStore.setState({ contacts: [] })
  })

  async function shown() {
    const { account, collection: source, item } = await makeSavedContact(VCARD)
    const target = await account.getCollectionManager().create('etebase.vcard', { name: 'Work', mtime: 1 }, '')
    target.encryptedCollection.__markSaved()
    server.seed(source, [item])
    server.seed(target, [])
    installContactAccount(account, source, item)
    useEtebaseStore.setState((state) => ({ collections: { ...state.collections, contacts: [source, target] } }))
    useContactListStore.setState({ lists: [source, target].map((book, index) => (
      { id: book.uid, name: `Book ${index}`, color: '#fff', visible: true, accessLevel: 2 })), activeListId: 'all' } as any)
    useContactStore.setState({ contacts: [{ ...deserializeContact(VCARD), id: item.uid, listId: source.uid, revision: item.etag }] })
    return { account, source, target, item }
  }
  type Shown = Awaited<ReturnType<typeof shown>>

  async function live(account: any, collection: any): Promise<Array<{ uid: string; text: string }>> {
    const { data } = await account.getCollectionManager().getItemManager(collection).list()
    return Promise.all(data.filter((entry: any) => !entry.isDeleted).map(async (entry: any) => (
      { uid: entry.uid, text: new TextDecoder().decode(await entry.getContent()) })))
  }

  const rows = () => useContactStore.getState().contacts.map((contact) => [contact.id, contact.listId])
  const move = ({ item, target }: Shown) => useContactStore.getState().moveContact(item.uid, target.uid)
  const replayAll = () => {
    const guard = queueGuard()
    return replay((entry, checkpoint) => useEtebaseStore.getState().replayQueuedMutation(entry, guard, checkpoint), guard)
  }

  /** The original is as it was and the target holds no live copy. */
  async function expectUnmoved({ account, source, target, item }: Shown, text = VCARD) {
    expect(await live(account, source)).toEqual([{ uid: item.uid, text }])
    expect(await live(account, target)).toEqual([])
    expect(rows()).toEqual([[item.uid, source.uid]])
  }

  /** The first write to `collection` is answered with `answer`; with `applied`, the server applies it first. */
  function answerFirstWrite(collection: any, answer: number | 'network', applied: boolean) {
    let done = false
    EtebaseRequest.default = async (url: string, options: any) => {
      if (done || !isWriteTo(collection, url, options)) return server.handle(url, options)
      done = true
      if (applied) await server.handle(url, options)
      if (answer === 'network') throw new TypeError('Network request failed')
      return respond(answer, { detail: `Answer ${answer}` })
    }
  }

  it('moves every byte: labels, photo, birthday, favorite and unknown properties', async () => {
    const all = await shown()

    const result = await move(all)

    const copies = await live(all.account, all.target)
    expect(copies.map((copy) => copy.text)).toEqual([VCARD])
    expect(result).toEqual({ kind: 'moved', id: copies[0]!.uid })
    expect(await live(all.account, all.source)).toEqual([])
    expect(rows()).toEqual([[copies[0]!.uid, all.target.uid]])
    expect(useContactStore.getState().contacts[0]).toMatchObject({ uid: 'vcard-move', favorite: true, categories: ['Family', 'Chess'], birthday: '1990-04-02' })
    // The birthday event belongs to the address book and the item, so it is made again for the copy.
    expect(mocks.requestBirthdayReconcile).toHaveBeenCalledWith(getAccountEpoch())
    expect(mocks.showErrorToast).not.toHaveBeenCalled()
  })

  it('leaves the moved contact editable at once', async () => {
    const all = await shown()
    const result = await move(all)
    if (result.kind !== 'moved') throw new Error(result.kind)

    expect(await useContactStore.getState().updateContact(result.id, { title: 'Player' })).toBe(true)
    expect((await live(all.account, all.target))[0]!.text).toContain('TITLE:Player')
  })

  it('takes the links of the contact along', async () => {
    const moved = vi.fn()
    onTestFinished(bindNoteContactLinkSync({ refresh: vi.fn(), reset: vi.fn(), moved }))
    const all = await shown()
    const result = await move(all)
    if (result.kind !== 'moved') throw new Error(result.kind)

    expect(moved).toHaveBeenCalledWith({
      domain: 'contacts',
      epoch: getAccountEpoch(),
      source: { collectionUid: all.source.uid, itemUid: all.item.uid },
      destination: { collectionUid: all.target.uid, itemUid: result.id },
    })
  })

  it('does not move the contact when the copy is refused', async () => {
    const all = await shown()
    answerFirstWrite(all.target, 403, false)
    expect(await move(all)).toEqual({ kind: 'failed' })
    answerNormally()
    await expectUnmoved(all)
  })

  it.each([[502, true], ['network', true], ['network', false]] as const)('keeps the original when the copy is answered with %s (applied: %s)', async (answer, applied) => {
    const all = await shown()
    answerFirstWrite(all.target, answer, applied)
    expect(await move(all)).toEqual({ kind: 'copy-unknown' })
    answerNormally()
    expect((await live(all.account, all.source)).map((entry) => entry.text)).toEqual([VCARD])
    expect(rows()).toEqual([[all.item.uid, all.source.uid]])
  })

  describe('into an address book that changed on another device', () => {
    /** Another device deletes or renames the address book; this one has not synced that yet. */
    async function elsewhere({ account, target }: Shown, change: 'delete' | 'rename') {
      const other = await account.getCollectionManager().fetch(target.uid)
      if (change === 'delete') other.delete()
      else other.setMeta({ ...other.getMeta(), name: 'Renamed' })
      server.replaceCollection(other)
    }
    /** Runs `during` after the move read the address book and before its copy reaches the server. */
    async function moveWith(all: Shown, during: () => Promise<void>) {
      const copy = server.holdNext((method, path) => method === 'post' && path.includes(all.target.uid) && /item\/(transaction|batch)$/.test(path))
      const moving = move(all)
      await copy.arrived
      await during()
      copy.release(false)
      return moving
    }

    it('keeps the contact when it was deleted before the move, and sends nothing', async () => {
      const all = await shown()
      await elsewhere(all, 'delete')
      expect(await move(all)).toEqual({ kind: 'failed' })
      expect(writes).toEqual([])
      await expectUnmoved(all)
      expect(await getAll(queueGuard())).toEqual([])
    })

    it('keeps the contact when it is deleted between the read and the copy', async () => {
      const all = await shown()
      expect(await moveWith(all, () => elsewhere(all, 'delete'))).toEqual({ kind: 'failed' })
      await expectUnmoved(all)
      expect(await getAll(queueGuard())).toEqual([])
    })

    it.each([404, 500, 'network'] as const)('sends nothing when it cannot be read (%s)', async (answer) => {
      const all = await shown()
      EtebaseRequest.default = async (url: string, options: any) => {
        if (!requestPath(url).endsWith(`collection/${all.target.uid}`)) {
          if (isWriteTo(all.source, url, options) || isWriteTo(all.target, url, options)) writes.push(requestPath(url))
          return server.handle(url, options)
        }
        if (answer === 'network') throw new TypeError('Network request failed')
        return respond(answer, { detail: `Answer ${answer}` })
      }
      expect(await move(all)).toEqual({ kind: 'failed' })
      answerNormally()
      expect(writes).toEqual([])
      await expectUnmoved(all)
    })

    it('moves the contact when it was only renamed meanwhile', async () => {
      const all = await shown()
      expect(await moveWith(all, () => elsewhere(all, 'rename'))).toMatchObject({ kind: 'moved' })
      expect(await live(all.account, all.source)).toEqual([])
      expect((await live(all.account, all.target)).map((entry) => entry.text)).toEqual([VCARD])
    })
  })

  it('takes the copy back when the delete of the original is refused', async () => {
    const all = await shown()
    answerFirstWrite(all.source, 403, false)
    expect(await move(all)).toEqual({ kind: 'failed' })
    answerNormally()
    await expectUnmoved(all)
  })

  it.each([[502, true], [502, false], ['network', true], ['network', false]] as const)('finishes the move when the delete of the original is answered with %s (applied: %s)', async (answer, applied) => {
    const all = await shown()
    answerFirstWrite(all.source, answer, applied)
    expect(await move(all)).toMatchObject({ kind: 'moved' })
    answerNormally()
    await replayAll()
    expect((await live(all.account, all.target)).map((entry) => entry.text)).toEqual([VCARD])
    expect(await live(all.account, all.source)).toEqual([])
    expect(rows().map(([, book]) => book)).toEqual([all.target.uid])
  })

  it('keeps both when the unanswered delete cannot be queued', async () => {
    const all = await shown()
    answerFirstWrite(all.source, 502, false)
    const disk = failCommits('QuotaExceededError', { storeName: 'mutations' })
    onTestFinished(() => disk.restore())
    expect(await move(all)).toEqual({ kind: 'kept-both' })
    answerNormally()
    expect((await live(all.account, all.target)).length).toBe(1)
    expect((await live(all.account, all.source)).length).toBe(1)
  })

  it('does not move a contact another device changed', async () => {
    const all = await shown()
    const changed = VCARD.replace('Ada Example', 'Ada Changed')
    const peer = all.item._clone()
    await peer.setContent(changed)
    await all.account.getCollectionManager().getItemManager(all.source).transaction([peer])
    expect(await move(all)).toEqual({ kind: 'failed' })
    await expectUnmoved(all, changed)
  })

  it('sends nothing while an edit is open, waiting or refused', async () => {
    const all = await shown()
    const token = registerContactOwner(all.item.uid)
    setContactFieldDraft(all.item.uid, token, true)
    expect(await move(all)).toEqual({ kind: 'failed' })
    setContactFieldDraft(all.item.uid, token, false)

    _setEncryptedQueuePersistenceAvailableForTests(true)
    onTestFinished(() => _setEncryptedQueuePersistenceAvailableForTests(false))
    await insertIfNoOutstanding({ type: 'update', collectionType: 'contacts', collectionUid: all.source.uid, itemUid: all.item.uid, content: VCARD }, queueGuard())
    expect(await move(all)).toEqual({ kind: 'failed' })
    expect(writes).toEqual([])
    await expectUnmoved(all)
  })

  it('keeps typing that began while the move ran, and lists the copy', async () => {
    const all = await shown()
    const token = registerContactOwner(all.item.uid)
    EtebaseRequest.default = async (url: string, options: any) => {
      if (isWriteTo(all.source, url, options)) setContactFieldDraft(all.item.uid, token, true)
      return server.handle(url, options)
    }
    const result = await move(all)
    if (result.kind !== 'moved') throw new Error(result.kind)
    expect(rows()).toEqual([[all.item.uid, all.source.uid], [result.id, all.target.uid]])
  })

  it('sends nothing to or from a read-only address book, or to a paused one', async () => {
    const all = await shown()
    const { lists } = useContactListStore.getState()
    for (const readOnly of [0, 1]) {
      useContactListStore.setState({ lists: lists.map((list, index) => (index === readOnly ? { ...list, accessLevel: 0 } : list)) })
      expect(await move(all)).toEqual({ kind: 'failed' })
    }
    useContactListStore.setState({ lists })
    const { hostedPlan } = useAuthStore.getState()
    useAuthStore.setState({ hostedPlan: 'free' } as any)
    useFreeSelection.setState({ epoch: getAccountEpoch(), notes: null, usage: {
      revision: 1, storagePercent: 0, editableCollections: [all.source.uid],
      ownedCollections: [all.source.uid, all.target.uid], incomingCollections: [],
    } })
    onTestFinished(() => {
      useAuthStore.setState({ hostedPlan } as any)
      useFreeSelection.setState({ epoch: -1, usage: null, notes: null })
    })
    expect(await move(all)).toEqual({ kind: 'failed' })
    expect(writes).toEqual([])
    await expectUnmoved(all)
  })

  it('sends and queues nothing while offline', async () => {
    const all = await shown()
    setOnline(false)
    expect(await move(all)).toEqual({ kind: 'offline' })
    setOnline(true)
    expect(await getAll(queueGuard())).toEqual([])
    await expectUnmoved(all)
  })

  it('changes nothing in an account that took over meanwhile', async () => {
    const all = await shown()
    EtebaseRequest.default = async (url: string, options: any) => {
      const answer = await server.handle(url, options)
      if (isWriteTo(all.target, url, options)) {
        bumpAccountEpoch()
        useContactStore.setState({ contacts: [] })
      }
      return answer
    }
    expect(await move(all)).toEqual({ kind: 'failed' })
    expect(rows()).toEqual([])
  })
})
