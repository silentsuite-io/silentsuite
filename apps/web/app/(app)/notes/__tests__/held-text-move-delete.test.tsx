// @vitest-environment node
import { chooseNoteAction } from './note-actions'
import { act, fireEvent, within } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import type { ReactNode } from 'react'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import messages from '@/messages/en.json'

/**
 * Node's realm for bytes, encoders and crypto, as the pinned SDK and libsodium
 * require; a real jsdom supplies only the DOM names Node lacks. The shared setup
 * file loads react-dom before this file runs, and react-dom decides at load
 * whether a DOM exists, so a fresh react-dom client is loaded once the DOM is up.
 * The same harness as web744-note-editor.test.tsx and failed-online-save.test.tsx.
 */
const harness = vi.hoisted(() => {
  const nodeProcess = (globalThis as any).process
  const { createRequire } = nodeProcess.getBuiltinModule('node:module')
  const path = nodeProcess.getBuiltinModule('node:path')
  const requireWeb = createRequire(path.resolve(__dirname, '../../../../package.json'))
  // IndexedDB belongs to Node's global, as in the node-environment store tests; with a
  // window present the auto installer would put it on the window instead.
  requireWeb('fake-indexeddb/auto')
  const { JSDOM } = requireWeb('jsdom')
  const jsdom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/', pretendToBeVisual: true })
  const window = jsdom.window
  const replaced: [string, PropertyDescriptor | undefined][] = []
  const install = (name: string, value: unknown) => {
    replaced.push([name, Object.getOwnPropertyDescriptor(globalThis, name)])
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value })
  }
  install('window', window)
  for (const name of Object.getOwnPropertyNames(window)) {
    // DOM names only: never anything Node already provides.
    if (name in globalThis) continue
    const value = window[name]
    install(name, typeof value === 'function' && !/^[A-Z]/.test(name) ? value.bind(window) : value)
  }
  // The browser says it is online throughout: only the server cannot be reached.
  const navigatorOnLine = Object.getOwnPropertyDescriptor(globalThis.navigator, 'onLine')
  Object.defineProperty(globalThis.navigator, 'onLine', { configurable: true, get: () => true })
  for (const id of Object.keys(requireWeb.cache)) {
    if (/[\\/]react-dom[\\/](client\.js|cjs[\\/]react-dom-client\.)/.test(id)) delete requireWeb.cache[id]
  }
  const client = requireWeb('react-dom/client')
  return {
    window,
    createRoot: client.createRoot as (container: Element) => { render: (node: ReactNode) => void; unmount: () => void },
    restore() {
      for (const [name, descriptor] of replaced.reverse()) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor)
        else delete (globalThis as any)[name]
      }
      if (navigatorOnLine) Object.defineProperty(globalThis.navigator, 'onLine', navigatorOnLine)
      else delete (globalThis.navigator as any).onLine
      window.close()
    },
  }
})

const toastMock = vi.hoisted(() => ({ showErrorToast: vi.fn() }))
vi.mock('@/app/stores/use-toast-store', () => toastMock)
vi.mock('@/app/stores/use-label-suggestions-store', () => ({
  useLabelSuggestionsStore: { getState: () => ({ recordUsage: vi.fn(), reset: vi.fn() }) },
}))
// Only external UI widgets are replaced; the editor, stores, core and SDK are real.
vi.mock('@/app/components/PullToRefresh', () => ({
  PullToRefresh: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}))
vi.mock('@/app/components/MobileCollectionSheet', () => ({
  MobileCollectionSheet: () => null,
}))
vi.mock('react-markdown', () => ({
  default: ({ children }: { children: string }) => <div>{children}</div>,
}))
vi.mock('../MarkdownEditor', () => ({
  MarkdownEditor: ({ value, onChange, ariaLabel, readOnly }: { value: string; onChange: (value: string) => void; ariaLabel: string; readOnly?: boolean }) => (
    <textarea aria-label={ariaLabel} value={value} readOnly={readOnly} onChange={(event) => onChange(event.target.value)} />
  ),
}))

import NotesPage from '../page'
import { PendingSyncBanner } from '@/app/components/PendingSyncBanner'
import { getAccountEpoch } from '@/app/lib/account-epoch'
import { _resetOwedReplayForTests, useSyncStore } from '@/app/stores/use-sync-store'
import { _resetForTests as resetOfflineQueue, getAll } from '@/app/lib/offline-queue'
import { _resetForTests as resetDataCache } from '@/app/lib/data-cache'
import { _resetDeletedNotebooksForTests, openHeldNoteRecords, useEtebaseStore } from '@/app/stores/use-etebase-store'
import { getHeldNoteDraft, resetNoteLifecycle, settleNoteTextForCount, useNoteStore } from '@/app/stores/use-note-store'
import { useNotebookStore } from '@/app/stores/use-notebook-store'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useSidebarStore } from '@/app/stores/use-sidebar-store'
import { useExperimentalStore } from '@/app/stores/use-experimental-store'
import {
  EtebaseRequest,
  FINGERPRINT,
  ReferenceServer,
  deleteDatabase,
  installNoteAccount,
  makeSavedNote,
  queueGuard,
} from '@/app/stores/__tests__/web744-sdk-fixture'

vi.setConfig({ testTimeout: 30_000 })

const BASE_TITLE = 'Base title held text page'
const BASE_BODY = 'BASE BODY R0 held text page'
const OTHER_TITLE = 'Another note held text page'
const OTHER_BODY = 'ANOTHER NOTE BODY held text page'
const TYPED_BODY = 'TYPED TEXT NOT ON THE SERVER held text page'
const MOVE_REFUSED_TOAST = 'Note not moved: its latest text is not saved yet.'
const DELETE_REFUSED_TOAST = 'Note not deleted: its latest text is not saved yet.'

/**
 * Text typed into a note before Move or Delete, whose last save then fails, stays reachable. The
 * page, the note store, the Etebase store, the queue and the SDK are real; the reference server is
 * the transport. The one controlled delay: `updateNote` of the note store is wrapped, so each editor
 * save is a deferred promise the test resolves false at the moment the case needs (a failed save at
 * a chosen time). Everything else, including moveNote, deleteNote, deleteItem and the held-record
 * write, is real.
 */

const mounted: { unmount: () => void }[] = []

function ui() {
  return within(document.body)
}

function renderNotesPage({ withBanner = false } = {}) {
  const container = document.body.appendChild(document.createElement('div'))
  const root = harness.createRoot(container)
  act(() => {
    root.render(
      <NextIntlClientProvider locale="en" messages={messages}>
        {/* The shared banner, as the app shell mounts it above every page. */}
        {withBanner && <PendingSyncBanner />}
        <NotesPage />
      </NextIntlClientProvider>,
    )
  })
  let unmounted = false
  const view = {
    unmount: () => {
      if (unmounted) return
      unmounted = true
      act(() => root.unmount())
      container.remove()
    },
  }
  mounted.push(view)
  return view
}

/** Lets the real editor chain, SDK crypto and IndexedDB work finish. */
async function settle() {
  await act(async () => {
    for (let i = 0; i < 30; i++) await new Promise((resolve) => setTimeout(resolve, 10))
  })
}

const titleBox = () => ui().getByRole('textbox', { name: 'Note title' }) as HTMLInputElement
const bodyBox = () => ui().getByRole('textbox', { name: 'Note body' }) as HTMLTextAreaElement
const notebookPicker = () => ui().getByRole('combobox', { name: 'Notebook' }) as HTMLSelectElement
const storedNote = (uid: string): any => useNoteStore.getState().notes.find((note) => note.id === uid)

/** Chooses the notebook and presses Move: choosing alone moves nothing. */
function moveTo(notebookId: string) {
  chooseNoteAction('Move', ui())
  fireEvent.change(notebookPicker(), { target: { value: notebookId } })
  fireEvent.click(ui().getByRole('button', { name: 'Move' }))
}

/** The held note texts the queue gives back after a reload: what a restarted page reopens. */
async function reopenableTexts() {
  const reopened = await openHeldNoteRecords()
  return reopened === 'not-ready' ? reopened : reopened.map((held) => held.draft.content)
}

interface PendingSave {
  noteId: string
  content: string
  settled: boolean
  /** Resolves the editor's save as not saved (a failed save, no refusal). */
  fail: () => void
}

describe('text typed before Move or Delete whose last save fails', () => {
  const originalRequest = EtebaseRequest.default
  const originalUpdateNote = useNoteStore.getState().updateNote
  const originalMoveNote = useNoteStore.getState().moveNote
  const originalDeleteNote = useNoteStore.getState().deleteNote
  let server: ReferenceServer
  let stopSync: () => void
  let saves: PendingSave[]
  let moves: { id: string; to: string; result?: string | null; done: boolean }[]
  let deletes: { id: string; result?: boolean; done: boolean }[]

  beforeEach(async () => {
    await resetOfflineQueue()
    await resetDataCache()
    await deleteDatabase('silentsuite-offline-queue')
    await deleteDatabase('silentsuite-data-cache')
    resetNoteLifecycle()
    toastMock.showErrorToast.mockReset()
    _resetOwedReplayForTests()
    server = new ReferenceServer()
    EtebaseRequest.default = (url: string, options: unknown) => server.handle(url, options)
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
    useAuthStore.setState({ canWrite: () => true } as any)
    useExperimentalStore.setState({ hydrated: true })
    useSidebarStore.setState({ isExpanded: true } as any)
    useSyncStore.setState({ isOnline: true })
    stopSync = useSyncStore.getState().initializeSync()
    saves = []
    moves = []
    deletes = []
    // The controlled delay: every editor save waits for the test and then reports "not saved".
    useNoteStore.setState({
      updateNote: (async (id: string, draft: { title: string; content: string }) => {
        const pending = { noteId: id, content: draft.content, settled: false } as PendingSave
        saves.push(pending)
        return new Promise<boolean>((resolve) => {
          pending.fail = () => {
            pending.settled = true
            resolve(false)
          }
        })
      }) as any,
      // Real moveNote and deleteNote, only observed.
      moveNote: (async (id: string, to: string) => {
        const record: (typeof moves)[number] = { id, to, done: false }
        moves.push(record)
        const result = await originalMoveNote(id, to)
        record.result = result
        record.done = true
        return result
      }) as any,
      deleteNote: (async (id: string) => {
        const record: (typeof deletes)[number] = { id, done: false }
        deletes.push(record)
        const result = await originalDeleteNote(id)
        record.result = result
        record.done = true
        return result
      }) as any,
    })
  })

  afterEach(async () => {
    for (const save of saves) if (!save.settled) save.fail()
    while (mounted.length > 0) mounted.pop()!.unmount()
    stopSync()
    await settle()
    useNoteStore.setState({ updateNote: originalUpdateNote, moveNote: originalMoveNote, deleteNote: originalDeleteNote })
    await _resetDeletedNotebooksForTests()
    EtebaseRequest.default = originalRequest
    useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
    useNoteStore.setState({ notes: [] })
    _resetOwedReplayForTests()
  })

  afterAll(() => {
    harness.restore()
  })

  /** Notes A (open first) and B in one notebook, plus a second writable notebook to move to. */
  async function twoNotesAndATarget({ open = true, withBanner = false } = {}) {
    const { account, collection, item } = await makeSavedNote(BASE_TITLE, BASE_BODY)
    const other = await account.getCollectionManager().getItemManager(collection).create({ name: OTHER_TITLE, mtime: 1 }, OTHER_BODY)
    other.encryptedItem.__markSaved()
    server.seed(collection, [item, other])
    installNoteAccount(account, collection, item)
    const target = await account.getCollectionManager().create('etebase.md.note', { name: 'Target held text', mtime: 1 }, '')
    target.encryptedCollection.__markSaved()
    server.seed(target, [])
    useEtebaseStore.setState((state) => ({
      itemCache: new Map([...state.itemCache, [other.uid, other]]),
      itemTypeMap: new Map([...state.itemTypeMap, [other.uid, 'notes']]),
      itemCollectionMap: new Map([...state.itemCollectionMap, [other.uid, collection.uid]]),
      collections: { ...state.collections, notes: [...state.collections.notes, target] },
    }) as any)
    useNotebookStore.setState({
      lists: [
        { id: collection.uid, name: 'Notebook held text', color: '#fff', visible: true, accessLevel: 2 },
        { id: target.uid, name: 'Target held text', color: '#fff', visible: true, accessLevel: 2 },
      ],
      activeListId: 'all',
    } as any)
    const at = new Date(1000)
    const earlier = new Date(500)
    useNoteStore.setState({
      notes: [
        { id: item.uid, uid: item.uid, title: BASE_TITLE, content: BASE_BODY, notebookId: collection.uid, created_at: at, updated_at: at, revision: item.etag },
        { id: other.uid, uid: other.uid, title: OTHER_TITLE, content: OTHER_BODY, notebookId: collection.uid, created_at: earlier, updated_at: earlier, revision: other.etag },
      ],
    } as any)
    if (!open) return { account, collection, item, other, target }
    renderNotesPage({ withBanner })
    fireEvent.click(ui().getByRole('button', { name: new RegExp(BASE_TITLE) }))
    await settle()
    await act(() => vi.waitFor(() => expect(bodyBox().value).toBe(BASE_BODY), { timeout: 10_000 }))
    return { account, collection, item, other, target }
  }

  async function openOtherNote() {
    fireEvent.click(ui().getByRole('button', { name: new RegExp(OTHER_TITLE) }))
    await act(() => vi.waitFor(() => expect(titleBox().value).toBe(OTHER_TITLE), { timeout: 10_000 }))
  }

  /** The queue record of the note's text: its notebook and how it is held. */
  async function recordOf(uid: string) {
    return (await getAll(queueGuard())).filter((entry) => entry.itemUid === uid).map((entry) => [entry.type, entry.collectionUid, entry.held])
  }

  it('refuses Move once the editor closed while its save ran, and keeps the text of that last save when it fails', async () => {
    const { collection, item, target } = await twoNotesAndATarget()
    fireEvent.change(bodyBox(), { target: { value: TYPED_BODY } })
    expect(bodyBox().value).toBe(TYPED_BODY)
    moveTo(target.uid)
    // Precondition: Move saves the draft first (save 1) and waits for it; no move yet.
    await act(() => vi.waitFor(() => expect(saves.length).toBe(1), { timeout: 10_000 }))
    expect([saves[0]!.noteId, saves[0]!.content]).toEqual([item.uid, TYPED_BODY])
    expect(moves).toEqual([])
    // Precondition: the list stays open during the save, and the user opens note B.
    await openOtherNote()
    // The closing flush of A's editor queued save 2 behind save 1: not started yet.
    expect(saves.length).toBe(1)
    // Save 1 fails.
    await act(async () => { saves[0]!.fail() })
    // Precondition: moveNote ran; save 2 (the closing save of the same text) is still pending.
    await act(() => vi.waitFor(() => expect(moves.length === 1 && moves[0]!.done).toBe(true), { timeout: 15_000 }))
    await settle()
    expect(saves.length).toBe(2)
    expect([saves[1]!.noteId, saves[1]!.content, saves[1]!.settled]).toEqual([item.uid, TYPED_BODY, false])
    expect(titleBox().value).toBe(OTHER_TITLE)
    // The move is refused, nothing moved, and the toast says why.
    expect(moves[0]!.result).toBeNull()
    expect(storedNote(item.uid)?.notebookId).toBe(collection.uid)
    expect(useNoteStore.getState().notes.map((note) => note.notebookId)).not.toContain(target.uid)
    expect(toastMock.showErrorToast).toHaveBeenCalledWith(MOVE_REFUSED_TOAST)
    // Save 2 fails now.
    await act(async () => { saves[1]!.fail() })
    await settle()
    await settleNoteTextForCount()
    expect(getHeldNoteDraft(item.uid)?.draft.content).toBe(TYPED_BODY)
    // A held queue record in the note's notebook has the text, so a reload reopens it.
    expect(await recordOf(item.uid)).toEqual([['sealed-update', collection.uid, 'retry-exhausted']])
    expect(await reopenableTexts()).toEqual([TYPED_BODY])
  })

  it('keeps a note deleted while its closing save runs, and its typed text when that save fails', async () => {
    const { collection, item } = await twoNotesAndATarget()
    // The delete's request is held at the server until the test lets it through.
    const hold = server.holdNext((method, path) => method === 'post' && /item\/(transaction|batch)$/.test(path))
    fireEvent.click(ui().getByRole('button', { name: 'Note actions' }))
    fireEvent.click(within(ui().getByRole('menu', { name: 'Note actions' })).getByRole('menuitem', { name: 'Delete note…' }))
    fireEvent.click(within(ui().getByRole('dialog', { name: 'Delete note?' })).getByRole('button', { name: 'Delete note' }))
    await act(() => vi.waitFor(() => expect(deletes.length).toBe(1), { timeout: 10_000 }))
    await act(async () => { await hold.arrived })
    // Precondition: the delete is in flight (its request is at the server), the row is still listed, the editor takes text.
    expect(deletes[0]).toMatchObject({ id: item.uid, done: false })
    expect(storedNote(item.uid)).toBeDefined()
    expect(bodyBox().readOnly).toBe(false)
    // Typing after the delete started.
    fireEvent.change(bodyBox(), { target: { value: TYPED_BODY } })
    expect(bodyBox().value).toBe(TYPED_BODY)
    // Switch to note B before the delete completes: A's editor closes and its closing save starts.
    await openOtherNote()
    await act(() => vi.waitFor(() => expect(saves.length).toBe(1), { timeout: 10_000 }))
    expect([saves[0]!.noteId, saves[0]!.content, saves[0]!.settled]).toEqual([item.uid, TYPED_BODY, false])
    expect(deletes[0]!.done).toBe(false)
    // The delete resolves: the server applies it.
    await act(async () => { hold.release(false) })
    await act(() => vi.waitFor(() => expect(deletes[0]!.done).toBe(true), { timeout: 15_000 }))
    await settle()
    expect(deletes[0]!.result).toBe(true)
    expect(saves[0]!.settled).toBe(false)
    // The row stays while the closing save runs.
    expect(storedNote(item.uid)?.notebookId).toBe(collection.uid)
    // A's closing save fails now.
    await act(async () => { saves[0]!.fail() })
    await settle()
    await settleNoteTextForCount()
    expect(getHeldNoteDraft(item.uid)?.draft.content).toBe(TYPED_BODY)
    expect(await recordOf(item.uid)).toEqual([['sealed-update', collection.uid, 'retry-exhausted']])
    expect(await reopenableTexts()).toEqual([TYPED_BODY])
    // Opening the kept row shows the typed text (the list line may still show the last saved title).
    fireEvent.click(ui().getByRole('button', { name: new RegExp(BASE_TITLE) }))
    await act(() => vi.waitFor(() => expect(bodyBox().value).toBe(TYPED_BODY), { timeout: 10_000 }))
  })

  it('keeps a note deleted while its closing save runs when that save fails before the delete ends', async () => {
    const { collection, item } = await twoNotesAndATarget()
    const hold = server.holdNext((method, path) => method === 'post' && /item\/(transaction|batch)$/.test(path))
    fireEvent.click(ui().getByRole('button', { name: 'Note actions' }))
    fireEvent.click(within(ui().getByRole('menu', { name: 'Note actions' })).getByRole('menuitem', { name: 'Delete note…' }))
    fireEvent.click(within(ui().getByRole('dialog', { name: 'Delete note?' })).getByRole('button', { name: 'Delete note' }))
    await act(() => vi.waitFor(() => expect(deletes.length).toBe(1), { timeout: 10_000 }))
    await act(async () => { await hold.arrived })
    fireEvent.change(bodyBox(), { target: { value: TYPED_BODY } })
    await openOtherNote()
    await act(() => vi.waitFor(() => expect(saves.length).toBe(1), { timeout: 10_000 }))
    // Precondition: the delete is in flight and A's closing save runs.
    expect(deletes[0]!.done).toBe(false)
    expect([saves[0]!.noteId, saves[0]!.content, saves[0]!.settled]).toEqual([item.uid, TYPED_BODY, false])
    // The closing save fails first: its text is kept.
    await act(async () => { saves[0]!.fail() })
    await settle()
    expect(getHeldNoteDraft(item.uid)?.draft.content).toBe(TYPED_BODY)
    expect(deletes[0]!.done).toBe(false)
    // Then the server applies the delete.
    await act(async () => { hold.release(false) })
    await act(() => vi.waitFor(() => expect(deletes[0]!.done).toBe(true), { timeout: 15_000 }))
    await settle()
    expect(deletes[0]!.result).toBe(true)
    // The row stays with the kept text, and opening it shows that text.
    expect(storedNote(item.uid)?.notebookId).toBe(collection.uid)
    await settleNoteTextForCount()
    expect(await reopenableTexts()).toEqual([TYPED_BODY])
    fireEvent.click(ui().getByRole('button', { name: new RegExp(BASE_TITLE) }))
    await act(() => vi.waitFor(() => expect(bodyBox().value).toBe(TYPED_BODY), { timeout: 10_000 }))
  })

  it('control: the same closing save failing with the row still listed leaves a held record', async () => {
    const { item } = await twoNotesAndATarget()
    fireEvent.change(bodyBox(), { target: { value: TYPED_BODY } })
    await openOtherNote()
    await act(() => vi.waitFor(() => expect(saves.length).toBe(1), { timeout: 10_000 }))
    expect(storedNote(item.uid)).toBeDefined()
    await act(async () => { saves[0]!.fail() })
    await settle()
    await settleNoteTextForCount()
    expect(await reopenableTexts()).toEqual([TYPED_BODY])
  })

  it('says why Move and Delete are refused in the open editor of a note whose latest text failed to save', async () => {
    const { collection, item, target } = await twoNotesAndATarget()
    /** Fails each save of the open editor as it starts, until `done`: every save of the typed text fails. */
    const failSavesUntil = (done: () => boolean) => act(() => vi.waitFor(() => {
      for (const save of saves) if (!save.settled) save.fail()
      expect(done()).toBe(true)
    }, { timeout: 15_000 }))
    fireEvent.change(bodyBox(), { target: { value: TYPED_BODY } })
    moveTo(target.uid)
    // Precondition: Move saves the typed text first (save 1) and waits for it.
    await act(() => vi.waitFor(() => expect(saves.length).toBe(1), { timeout: 10_000 }))
    expect(moves).toEqual([])
    await failSavesUntil(() => moves.length === 1 && moves[0]!.done)
    await settle()
    // Precondition: every save sent was of the typed text, and failed; the editor is still open on
    // the note, shows that text, and this tab keeps it as not saved.
    expect(saves.map((save) => [save.noteId, save.content, save.settled])).toEqual(saves.map(() => [item.uid, TYPED_BODY, true]))
    expect(bodyBox().value).toBe(TYPED_BODY)
    expect(getHeldNoteDraft(item.uid)?.draft.content).toBe(TYPED_BODY)
    // The move is refused before anything is sent, and the toast says why.
    expect(moves[0]!.result).toBeNull()
    expect(server.transactions).toEqual([])
    expect(storedNote(item.uid)?.notebookId).toBe(collection.uid)
    expect(toastMock.showErrorToast).toHaveBeenCalledWith(MOVE_REFUSED_TOAST)

    toastMock.showErrorToast.mockClear()
    const savesBeforeDelete = saves.length
    fireEvent.click(ui().getByRole('button', { name: 'Note actions' }))
    fireEvent.click(within(ui().getByRole('menu', { name: 'Note actions' })).getByRole('menuitem', { name: 'Delete note…' }))
    fireEvent.click(within(ui().getByRole('dialog', { name: 'Delete note?' })).getByRole('button', { name: 'Delete note' }))
    await act(() => vi.waitFor(() => expect(deletes.length).toBe(1), { timeout: 10_000 }))
    await failSavesUntil(() => deletes[0]!.done)
    await settle()
    // Precondition: the delete's flush sent the typed text again, and that save failed too.
    expect(saves.length).toBeGreaterThan(savesBeforeDelete)
    expect(saves.map((save) => [save.noteId, save.content, save.settled])).toEqual(saves.map(() => [item.uid, TYPED_BODY, true]))
    // The delete is refused before anything is sent; the note and its text stay, and the toast says why.
    expect(deletes[0]!.result).toBe(false)
    expect(server.transactions).toEqual([])
    // The queue holds only the text's own record: no move or delete of the note. (Not
    // settleNoteTextForCount: its flush of the open editor would send the text again.)
    await act(() => vi.waitFor(async () => {
      expect(await recordOf(item.uid)).toEqual([['sealed-update', collection.uid, 'retry-exhausted']])
    }, { timeout: 10_000 }))
    expect(storedNote(item.uid)?.notebookId).toBe(collection.uid)
    expect(bodyBox().value).toBe(TYPED_BODY)
    expect(toastMock.showErrorToast).toHaveBeenCalledWith(DELETE_REFUSED_TOAST)
  })

  describe('after a reload', () => {
    /** The note ids the editor's real save was called for since the last reload. */
    let sentAfterReload: string[]

    /** Another device deletes the note: the server keeps a tombstone. */
    async function deletedElsewhere(account: any, collection: any, item: any) {
      const itemManager = account.getCollectionManager().getItemManager(collection)
      const tombstone = item._clone()
      await tombstone.delete()
      await itemManager.transaction([tombstone])
      const found = (await itemManager.list()).data.find((candidate: any) => candidate.uid === item.uid)
      expect(found?.isDeleted).toBe(true)
    }

    /** The notebook's notes as a fresh read lists them, with the edits waiting in this browser's queue shown over them. */
    async function listNotes(collection: any) {
      await useEtebaseStore.getState().refreshCollection('notes', collection.uid)
      const before = useEtebaseStore.getState().offlineReplayBlocked
      useEtebaseStore.setState({ offlineReplayBlocked: false } as any)
      const items = await useEtebaseStore.getState().fetchAllItems('notes', getAccountEpoch(), true)
        .finally(() => useEtebaseStore.setState({ offlineReplayBlocked: before } as any))
      const core = await import('@silentsuite/core')
      return items.map((row) => ({ ...core.noteFromEtebaseItem(row.uid, row.content, row.meta, row.collectionUid), revision: row.revision }))
    }

    /**
     * A reload: the page's own memory is gone, a fresh listing is shown and the page reopens held
     * text from the queue. From then on the editor's saves are the real ones, observed.
     */
    async function reload(collection: any) {
      while (mounted.length > 0) mounted.pop()!.unmount()
      await settle()
      await settleNoteTextForCount()
      resetNoteLifecycle()
      _resetOwedReplayForTests()
      useNoteStore.setState({ notes: [] })
      sentAfterReload = []
      useNoteStore.setState({
        updateNote: (async (id: string, patch: unknown, capture: unknown) => {
          sentAfterReload.push(id)
          return originalUpdateNote(id, patch as any, capture as any)
        }) as any,
      })
      const rows = await listNotes(collection)
      act(() => useNoteStore.getState().syncFromRemote(rows))
      renderNotesPage({ withBanner: true })
      await act(() => vi.waitFor(() => expect(useNoteStore.getState().heldTextReopen).toBe('done'), { timeout: 10_000 }))
      await settle()
    }

    /** The text of every note the server lists, not deleted, in the notebook. */
    async function liveTexts(account: any, collection: any) {
      const listed = (await account.getCollectionManager().getItemManager(collection).list()).data
      const texts: string[] = []
      for (const candidate of listed) if (!candidate.isDeleted) texts.push(new TextDecoder().decode(await candidate.getContent()))
      return texts
    }

    /** The note is listed in its notebook; opening it shows the typed text; Save as a copy saves that text as a new note. */
    async function opensAndCopies(account: any, collection: any, item: any) {
      expect(storedNote(item.uid)?.notebookId).toBe(collection.uid)
      fireEvent.click(ui().getByRole('button', { name: new RegExp(BASE_TITLE) }))
      await settle()
      await act(() => vi.waitFor(() => expect(bodyBox().value).toBe(TYPED_BODY), { timeout: 10_000 }))
      expect(await liveTexts(account, collection)).not.toContain(TYPED_BODY)
      const copyButton = () => within(ui().getByTestId('note-notice')).getByRole('button', { name: 'Save as a copy' }) as HTMLButtonElement
      // Refused text shows its notice at once. Failed text saves once when it opens, and the notice
      // comes when that save is refused: React renders it between checks, not inside one act.
      await vi.waitFor(async () => {
        await settle()
        expect(copyButton().disabled).toBe(false)
      }, { timeout: 15_000 })
      fireEvent.click(copyButton())
      await act(() => vi.waitFor(async () => expect(await liveTexts(account, collection)).toContain(TYPED_BODY), { timeout: 15_000 }))
    }

    /** Row 4's flow: Delete, then typing, then note B opens, and the delete lands while A's closing save runs. */
    async function deleteLandsWhileClosingSaveRuns(item: any) {
      const hold = server.holdNext((method, path) => method === 'post' && /item\/(transaction|batch)$/.test(path))
      fireEvent.click(ui().getByRole('button', { name: 'Note actions' }))
      fireEvent.click(within(ui().getByRole('menu', { name: 'Note actions' })).getByRole('menuitem', { name: 'Delete note…' }))
      fireEvent.click(within(ui().getByRole('dialog', { name: 'Delete note?' })).getByRole('button', { name: 'Delete note' }))
      await act(() => vi.waitFor(() => expect(deletes.length).toBe(1), { timeout: 10_000 }))
      await act(async () => { await hold.arrived })
      fireEvent.change(bodyBox(), { target: { value: TYPED_BODY } })
      await openOtherNote()
      await act(() => vi.waitFor(() => expect(saves.length).toBe(1), { timeout: 10_000 }))
      expect([saves[0]!.noteId, saves[0]!.content, saves[0]!.settled]).toEqual([item.uid, TYPED_BODY, false])
      await act(async () => { hold.release(false) })
      await act(() => vi.waitFor(() => expect(deletes[0]!.done).toBe(true), { timeout: 15_000 }))
      await settle()
      expect(deletes[0]!.result).toBe(true)
    }

    /** A's closing save fails: its text is held in a record in A's notebook. */
    async function closingSaveFails(collection: any, item: any) {
      await act(async () => { saves[0]!.fail() })
      await settle()
      await settleNoteTextForCount()
      expect(await recordOf(item.uid)).toEqual([['sealed-update', collection.uid, 'retry-exhausted']])
    }

    /** Row 2's flow: A's closing save fails, A is deleted on another device, and the banner's Retry holds the record again. */
    async function retriedAfterDeletedElsewhere(account: any, collection: any, item: any) {
      fireEvent.change(bodyBox(), { target: { value: TYPED_BODY } })
      await openOtherNote()
      await act(() => vi.waitFor(() => expect(saves.length).toBe(1), { timeout: 10_000 }))
      await closingSaveFails(collection, item)
      await deletedElsewhere(account, collection, item)
      const row = () => ui().getByText(messages.SharedSync.heldRetryExhausted).closest<HTMLElement>('div.rounded-lg')!
      await act(() => vi.waitFor(() => expect(row()).toBeTruthy(), { timeout: 10_000 }))
      fireEvent.click(within(row()).getByRole('button', { name: 'Retry' }))
      await act(() => vi.waitFor(async () => expect(await recordOf(item.uid)).toEqual([['sealed-update', collection.uid, 'target-missing']]), { timeout: 15_000 }))
      await settle()
    }

    it('reopens the text of a note deleted here while its closing save ran, on its row, and saves it as a copy', async () => {
      const { account, collection, item } = await twoNotesAndATarget()
      await deleteLandsWhileClosingSaveRuns(item)
      await closingSaveFails(collection, item)

      await reload(collection)

      await opensAndCopies(account, collection, item)
    })

    it('reopens the text of a note deleted on another device while its closing save ran, on its row, and saves it as a copy', async () => {
      const { account, collection, item } = await twoNotesAndATarget()
      fireEvent.change(bodyBox(), { target: { value: TYPED_BODY } })
      await openOtherNote()
      await act(() => vi.waitFor(() => expect(saves.length).toBe(1), { timeout: 10_000 }))
      await deletedElsewhere(account, collection, item)
      // A sync lists the notebook without the note while its closing save runs: the row stays.
      const rows = await listNotes(collection)
      expect(rows.map((row) => row.id)).not.toContain(item.uid)
      act(() => useNoteStore.getState().syncFromRemote(rows))
      expect(storedNote(item.uid)?.notebookId).toBe(collection.uid)
      await closingSaveFails(collection, item)

      await reload(collection)

      await opensAndCopies(account, collection, item)
    })

    it('reopens text that Retry held again after the note was deleted on another device, sends no save to that note, and saves it as a copy', async () => {
      const { account, collection, item } = await twoNotesAndATarget({ withBanner: true })
      await retriedAfterDeletedElsewhere(account, collection, item)

      await reload(collection)

      await opensAndCopies(account, collection, item)
      expect(sentAfterReload).not.toContain(item.uid)
    })

    it('reopens an offline edit that replay held after the note was deleted on another device, sends no save to that note, and saves it as a copy', async () => {
      const { account, collection, item } = await twoNotesAndATarget({ open: false })
      const base = { title: BASE_TITLE, content: BASE_BODY, revision: item.etag as string }
      server.offline = true
      expect(await originalUpdateNote(item.uid, { title: BASE_TITLE, content: TYPED_BODY }, { base } as any)).toBe(true)
      server.offline = false
      expect(await recordOf(item.uid)).toEqual([['sealed-update', collection.uid, undefined]])
      await deletedElsewhere(account, collection, item)

      await useSyncStore.getState().replayOfflineQueue()
      await act(() => vi.waitFor(async () => expect(await recordOf(item.uid)).toEqual([['sealed-update', collection.uid, 'target-missing']]), { timeout: 15_000 }))
      await reload(collection)

      await opensAndCopies(account, collection, item)
      expect(sentAfterReload).not.toContain(item.uid)
    })

    it('Discard on the banner deletes that text\'s record; the text stays in this tab, and the next reload no longer lists the note', async () => {
      const { account, collection, item } = await twoNotesAndATarget({ withBanner: true })
      await retriedAfterDeletedElsewhere(account, collection, item)
      await reload(collection)
      expect(storedNote(item.uid)?.notebookId).toBe(collection.uid)
      const row = () => ui().getByText(messages.SharedSync.heldTargetMissing).closest<HTMLElement>('div.rounded-lg')!
      await act(() => vi.waitFor(() => expect(row()).toBeTruthy(), { timeout: 10_000 }))

      fireEvent.click(within(row()).getByRole('button', { name: 'Discard' }))

      await act(() => vi.waitFor(async () => expect(await recordOf(item.uid)).toEqual([]), { timeout: 10_000 }))
      expect(getHeldNoteDraft(item.uid)?.draft.content).toBe(TYPED_BODY)
      await reload(collection)
      expect(storedNote(item.uid)).toBeUndefined()
    })
  })
})
