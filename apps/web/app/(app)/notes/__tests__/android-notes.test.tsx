import 'fake-indexeddb/auto'
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import NotesPage from '../page'
import { BrowserExperiments } from '../../settings/experimental/browser-experiments'
import { AndroidHomePolicy } from '@/app/components/android-home-policy'
import { bumpAccountEpoch, getAccountEpoch } from '@/app/lib/account-epoch'
import { ANDROID_SETTINGS_BRIDGE, AndroidSettingsError, type AndroidSettingsClient } from '@/app/lib/android-settings-channel'
import { finishWebNotesHandoff } from '@/app/lib/android-notes-handoff'
import { androidDomainCanWrite, androidDomainVisible, runAndroidDomainWrite } from '@/app/lib/android-presentation'
import { clearAll, enqueue, getAll } from '@/app/lib/offline-queue'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { registerNoteEditor, useNoteStore, type StoredNote } from '@/app/stores/use-note-store'
import { useNotebookStore, type Notebook } from '@/app/stores/use-notebook-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useExperimentalStore } from '@/app/stores/use-experimental-store'
import { useSyncStore } from '@/app/stores/use-sync-store'
import { useToastStore } from '@/app/stores/use-toast-store'
import { chooseNoteAction } from './note-actions'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'

const sdk = vi.hoisted(() => ({ createCollection: vi.fn(), deleteItem: vi.fn(), listCollections: vi.fn() }))
vi.hoisted(() => vi.stubEnv('NEXT_PUBLIC_ANDROID_BUNDLE', 'true'))
vi.mock('@silentsuite/core', async (original) => ({ ...await original<object>(), ...sdk }))
vi.mock('../../settings/experimental/browser-experiments', () => import('@/android-bundle/hidden-settings'))
const router = vi.hoisted(() => ({ replace: vi.fn(), push: vi.fn() }))
vi.mock('next/navigation', () => ({ usePathname: () => '/notes/', useRouter: () => router }))

const email = 'notes@example.test'
const notebook = { uid: 'notebook', accessLevel: 1, getMeta: () => ({ name: 'Personal Notes' }) }
const fetchCollection = vi.fn()
const account = { getCollectionManager: () => ({ fetch: fetchCollection }) }
const item = { uid: 'note', getContent: vi.fn(async () => 'example note'), getMeta: () => ({}) }
let guideOffer: boolean
let destination: string | null
let unsyncedNotes: boolean
let offerReads: number
let presentationFailed: boolean
let owner: 'native' | 'web' | 'transition'
let fingerprint: string
let attempt = 0

function bundle() {
  renderWithIntl(<AndroidHomePolicy><BrowserExperiments /><NotesPage /></AndroidHomePolicy>)
}

/** What the data provider would have loaded, and a create that lists its note. */
function notesInStore() {
  const note = (id: string, title: string): StoredNote => ({ id, uid: id, title, content: '', notebookId: 'notebook',
    created_at: new Date(0), updated_at: new Date(0), revision: null })
  const before = [useNoteStore.getState(), useNotebookStore.getState()] as const
  onTestFinished(() => { useNoteStore.setState(before[0], true); useNotebookStore.setState(before[1], true) })
  const createNote = vi.fn(async () => {
    const created = note('new-note', '')
    useNoteStore.setState(state => ({ notes: [...state.notes, created] }))
    return created
  })
  useNoteStore.setState({ notes: [note('note', 'Shopping')], createNote })
  useNotebookStore.setState({ activeListId: 'notebook', narrowedListIds: [],
    lists: [{ id: 'notebook', name: 'Personal', color: '#047857', visible: true, accessLevel: 1 }] as Notebook[] })
  return createNote
}

async function changeOwner(next: typeof owner) {
  owner = next
  await act(async () => { window.dispatchEvent(new Event('focus')) })
}

function setNotebooks(notes: unknown[]) {
  useEtebaseStore.setState(state => ({ collections: { ...state.collections, notes } }))
}

beforeEach(async () => {
  bumpAccountEpoch()
  await clearAll()
  localStorage.clear()
  localStorage.setItem('silentsuite-android-account', email)
  fingerprint = `notes-account-${++attempt}`
  owner = 'web'
  presentationFailed = false
  guideOffer = false
  destination = null
  unsyncedNotes = false
  offerReads = 0
  router.replace.mockReset()
  router.push.mockReset()
  const port = Object.assign(new EventTarget(), {
    postMessage(raw: string) {
      const { id, operation } = JSON.parse(raw)
      if (operation === 'takeDestination') {
        const path = destination
        destination = null
        queueMicrotask(() => port.dispatchEvent(new MessageEvent('message', {
          data: JSON.stringify({ version: 1, id, ok: true, result: { path } }),
        })))
        return
      }
      expect(operation).toBe('readPresentation')
      if (guideOffer) offerReads++
      const result = { calendar: true, tasks: true, contacts: true, notesEditor: owner, ...(guideOffer ? { guideOffer: true } : {}), ...(destination ? { destination: true } : {}), ...(unsyncedNotes ? { unsyncedNotes: true } : {}) }
      queueMicrotask(() => port.dispatchEvent(new MessageEvent('message', {
        data: JSON.stringify(presentationFailed
          ? { version: 1, id, ok: false, error: 'failed' }
          : { version: 1, id, ok: true, result }),
      })))
    },
  })
  vi.stubGlobal(ANDROID_SETTINGS_BRIDGE, port)
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
  useExperimentalStore.setState({ hydrated: true })
  useAuthStore.setState({ isAuthenticated: true, user: { id: 'notes-user', email }, canWrite: () => true })
  useSyncStore.setState({ isOnline: true, simulateSyncCycle: vi.fn() })
  useEtebaseStore.setState({
    ...useEtebaseStore.getInitialState(), account, accountFingerprint: fingerprint, isInitialized: true,
    collections: { ...useEtebaseStore.getInitialState().collections, notes: [notebook] },
    itemCache: new Map([[item.uid, item]]),
    itemTypeMap: new Map([[item.uid, 'notes']]),
    itemCollectionMap: new Map([[item.uid, notebook.uid]]),
    domainLoadState: { ...useEtebaseStore.getInitialState().domainLoadState, notes: 'loaded' },
  })
  fetchCollection.mockReset()
  item.getContent.mockClear()
  sdk.createCollection.mockReset().mockResolvedValue(notebook)
  sdk.deleteItem.mockReset().mockResolvedValue(undefined)
  sdk.listCollections.mockReset().mockResolvedValue([])
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('Notes in the Android bundle', () => {
  it('opens a pending guide once even if focus repeats the offer before navigation', async () => {
    guideOffer = true
    bundle()
    await waitFor(() => expect(router.push).toHaveBeenCalledWith('/settings/android/#transfers'))
    await changeOwner('web')
    expect(offerReads).toBeGreaterThanOrEqual(2)
    expect(router.push).toHaveBeenCalledTimes(1)
  })

  it('opens a place Android asked for once, and only inside the app', async () => {
    destination = '/settings/android/#tasks-sync'
    bundle()
    await waitFor(() => expect(router.push).toHaveBeenCalledWith('/settings/android/#tasks-sync'))
    await changeOwner('web')
    expect(router.push).toHaveBeenCalledTimes(1)
    destination = 'https://example.test/'
    await changeOwner('web')
    await waitFor(() => expect(destination).toBeNull())
    expect(router.push).toHaveBeenCalledTimes(1)
  })

  it('opens the note a widget names, without its ID in the address', async () => {
    const createNote = notesInStore()
    destination = '/notes/#note/note'
    bundle()
    expect(await screen.findByRole('textbox', { name: 'Note title' })).toHaveValue('Shopping')
    expect(router.push).toHaveBeenCalledWith('/notes/')
    expect(createNote).not.toHaveBeenCalled()
  })

  it('starts one new note for a widget once Notes has moved here', async () => {
    const createNote = notesInStore()
    owner = 'native'
    unsyncedNotes = true
    destination = '/notes/#new/notebook'
    bundle()
    expect(await screen.findByText('Changes from the Android editor are sent first. Then Notes opens here.')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Unsynced Notes' })).toHaveAttribute('href', expect.stringMatching(/^\/settings\/android\/?#notes$/))
    expect(createNote).not.toHaveBeenCalled()
    await changeOwner('web')
    await waitFor(() => expect(createNote).toHaveBeenCalledExactlyOnceWith({ notebookId: 'notebook' }))
    expect(await screen.findByRole('textbox', { name: 'Note title' })).toHaveValue('')
    await changeOwner('web')
    expect(createNote).toHaveBeenCalledOnce()
    // Held text stays on the device after the move, so the way to it stays too.
    unsyncedNotes = false
    await changeOwner('web')
    await waitFor(() => expect(screen.queryByRole('link', { name: 'Unsynced Notes' })).toBeNull())
  })

  it('returns to the list when Back is pressed in an open note, and closes its delete question first', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('max-width'), media: query,
      addEventListener: vi.fn(), removeEventListener: vi.fn() }))
    notesInStore()
    window.history.pushState({ page: 'notes' }, '', '/notes/')
    bundle()
    fireEvent.click(await screen.findByRole('button', { name: /Shopping/ }))
    expect(await screen.findByRole('textbox', { name: 'Note title' })).toHaveValue('Shopping')
    await waitFor(() => expect(window.history.state.silentsuiteAndroidOverlays).toHaveLength(1))
    chooseNoteAction('Delete note…')
    await waitFor(() => expect(window.history.state.silentsuiteAndroidOverlays).toHaveLength(2))

    window.history.back()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(screen.getByRole('textbox', { name: 'Note title' })).toBeVisible()
    window.history.back()
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Note title' })).toBeNull())
    expect(window.history.state).toEqual({ page: 'notes' })
    expect(window.location.pathname).toBe('/notes/')
  })

  it('keeps an open editor when Android asks for another place', async () => {
    bundle()
    await screen.findByRole('button', { name: 'New note' })
    const editor = document.body.appendChild(document.createElement('textarea'))
    onTestFinished(() => editor.remove())
    editor.value = 'unsaved'
    editor.focus()
    destination = '/settings/'
    await changeOwner('web')
    await waitFor(() => expect(useToastStore.getState().toasts.map(toast => toast.message))
      .toContain('Finish or close what you are editing, then try again.'))
    expect(router.push).not.toHaveBeenCalled()
    expect(editor.value).toBe('unsaved')
  })

  it('uses the verified owner instead of the browser rule and gates item download, mutations and replay', async () => {
    owner = 'native'
    const guard = { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint }
    await enqueue({ type: 'delete', collectionType: 'notes', collectionUid: notebook.uid, itemUid: item.uid }, guard)
    bundle()
    await screen.findByText('Notes opens in the Android editor on this device. To use Notes here, change the Notes editor.')
    expect(screen.queryByRole('button', { name: 'New note' })).toBeNull()
    await expect(useEtebaseStore.getState().fetchAllItems('notes')).resolves.toEqual([])
    await expect(useEtebaseStore.getState().refreshCollection('notes')).resolves.toEqual([])
    await expect(useEtebaseStore.getState().createCollection('notes', 'Forbidden')).resolves.toBeNull()
    await expect(useSyncStore.getState().replayOfflineQueue()).resolves.toBe(0)
    expect(await getAll(guard)).toHaveLength(1)
    expect(fetchCollection).not.toHaveBeenCalled()
    expect(item.getContent).not.toHaveBeenCalled()
    expect(sdk.createCollection).not.toHaveBeenCalled()
    expect(sdk.deleteItem).not.toHaveBeenCalled()

    await changeOwner('web')
    expect(await screen.findByRole('button', { name: 'New note' })).toBeInTheDocument()
    await waitFor(async () => expect(await getAll(guard)).toHaveLength(0))
    expect(sdk.deleteItem).toHaveBeenCalledOnce()
    expect(await useEtebaseStore.getState().fetchAllItems('notes')).toHaveLength(1)
    await changeOwner('transition')
    expect(screen.queryByRole('button', { name: 'New note' })).toBeNull()
    expect(androidDomainVisible('notes')).toBe(false)
  })

  it('keeps unsaved editor text mounted during a failed presentation read', async () => {
    bundle()
    await screen.findByRole('button', { name: 'New note' })
    const flush = vi.fn(async () => {})
    const remove = registerNoteEditor('draft-not-yet-durable', {
      draft: () => ({ title: 'Local draft', content: 'Unconfirmed text' }),
      base: () => ({ title: 'Local draft', content: '', revision: 'r1' }),
      chainIdle: () => true,
      flushAndWait: flush,
      isClean: () => false,
      periodGen: () => 1,
    })
    try {
      presentationFailed = true
      await changeOwner('web')
      expect(flush).toHaveBeenCalledOnce()
      expect(screen.getByRole('button', { name: 'New note' })).toBeInTheDocument()
      expect(androidDomainCanWrite('notes')).toBe(false)

      presentationFailed = false
      await changeOwner('web')
      expect(androidDomainCanWrite('notes')).toBe(true)
      expect(screen.getByRole('button', { name: 'New note' })).toBeInTheDocument()
    } finally {
      remove()
    }
  })

  it('waits for admitted Notes writes, blocks on queued notes and revokes before clean settlement', async () => {
    bundle()
    await screen.findByRole('button', { name: 'New note' })
    const attemptId = '95d76315-34ad-41ff-b194-69ed314378b8'
    const guard = { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint }
    await enqueue({ type: 'delete', collectionType: 'notes', collectionUid: notebook.uid, itemUid: item.uid }, guard)
    let release!: () => void
    const admitted = runAndroidDomainWrite('notes', false, () => new Promise<true>(resolve => {
      release = () => resolve(true)
    }))
    await waitFor(() => expect(release).toBeDefined())
    const request = vi.fn(async () => { throw new AndroidSettingsError('blocked') })
    const client = { request, close: vi.fn() } as AndroidSettingsClient
    const blocked = finishWebNotesHandoff(client, attemptId, () => true)
    expect(androidDomainCanWrite('notes')).toBe(false)
    expect(request).not.toHaveBeenCalled()
    release()
    await admitted
    await expect(blocked).rejects.toMatchObject({ code: 'blocked' })
    expect(request).toHaveBeenCalledWith({ operation: 'settleWebNotesHandoff', args: { attemptId, result: 'blocked' } })
    expect(androidDomainCanWrite('notes')).toBe(true)

    await clearAll()
    request.mockImplementationOnce(async () => {
      expect(androidDomainVisible('notes')).toBe(false)
      owner = 'native'
      return null as never
    })
    await act(async () => { await finishWebNotesHandoff(client, attemptId, () => true) })
    expect(request).toHaveBeenLastCalledWith({ operation: 'settleWebNotesHandoff', args: { attemptId, result: 'clean' } })
    expect(androidDomainCanWrite('notes')).toBe(false)
  })

  it('shows no Experimental label in the Android app', async () => {
    bundle()
    await screen.findByRole('button', { name: 'New note' })
    expect(screen.getByRole('heading', { level: 2, name: 'Notes' })).toBeInTheDocument()
    expect(screen.queryByText('Experimental')).not.toBeInTheDocument()
  })

  it('requires the authenticated bound profile and its exact fingerprint', async () => {
    useAuthStore.setState({ isAuthenticated: false })
    bundle()
    await screen.findByRole('link', { name: 'Open settings' })
    expect(androidDomainVisible('notes')).toBe(false)
    cleanup()
    useAuthStore.setState({ isAuthenticated: true })
    localStorage.setItem('silentsuite-android-account', 'other@example.test')
    bundle()
    await screen.findByRole('link', { name: 'Open settings' })
    expect(androidDomainVisible('notes')).toBe(false)
    cleanup()

    localStorage.setItem('silentsuite-android-account', email)
    bundle()
    await screen.findByRole('button', { name: 'New note' })
    await act(async () => { useEtebaseStore.setState({ accountFingerprint: 'different-key' }) })
    expect(screen.queryByRole('button', { name: 'New note' })).toBeNull()
    await expect(useEtebaseStore.getState().createCollection('notes', 'Forbidden')).resolves.toBeNull()
    expect(sdk.createCollection).not.toHaveBeenCalled()
  })

  it('rechecks ownership after local encryption and before a notebook upload', async () => {
    bundle()
    await screen.findByRole('button', { name: 'New note' })
    let resume!: () => void
    const dispatched = vi.fn()
    sdk.createCollection.mockImplementation(async (_account, _type, _meta, beforeDispatch) => {
      await new Promise<void>(resolve => { resume = resolve })
      beforeDispatch()
      dispatched()
      return notebook
    })
    const create = useEtebaseStore.getState().createCollection('notes', 'Cancelled')
    await waitFor(() => expect(resume).toBeDefined())
    await changeOwner('native')
    resume()
    await expect(create).resolves.toBeNull()
    expect(dispatched).not.toHaveBeenCalled()
  })

  it.each(['existing', 'read-only', 'offline'])('skips first notebook creation when %s', async mode => {
    if (mode !== 'existing') setNotebooks([])
    if (mode === 'read-only') useAuthStore.setState({ canWrite: () => false })
    if (mode === 'offline') {
      vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
      useSyncStore.setState({ isOnline: false })
    }
    bundle()
    await screen.findByRole('button', { name: 'New note' })
    if (mode === 'offline') expect(screen.getByText('Connect to create your first notebook.')).toBeInTheDocument()
    if (mode === 'read-only') expect(screen.queryByText(/first notebook can.t be created yet/)).toBeNull()
    expect(sdk.createCollection).not.toHaveBeenCalled()
  })

  it('creates one first notebook through the bundled route with browser experiments replaced', async () => {
    setNotebooks([])
    bundle()
    await waitFor(() => expect(useEtebaseStore.getState().collections.notes).toEqual([notebook]))
    expect(sdk.createCollection).toHaveBeenCalledExactlyOnceWith(
      account, 'etebase.md.note', expect.objectContaining({ name: 'Personal Notes' }), expect.any(Function),
    )
    expect(screen.queryByRole('switch', { name: 'Enable Notes' })).toBeNull()
  })

  it('refreshes before retry after a lost response and keeps the notebook found by refresh', async () => {
    setNotebooks([])
    sdk.createCollection.mockRejectedValueOnce(new TypeError('Response lost'))
    bundle()
    await screen.findByText('Couldn’t set up your first notebook. Try again.')
    sdk.listCollections.mockRejectedValueOnce(new TypeError('Listing unavailable'))
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await screen.findByText('Couldn’t set up your first notebook. Try again.')
    expect(sdk.createCollection).toHaveBeenCalledOnce()
    sdk.listCollections.mockResolvedValueOnce([notebook])
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(useEtebaseStore.getState().collections.notes).toEqual([notebook]))
    expect(sdk.listCollections.mock.calls).toEqual([[account, 'etebase.md.note'], [account, 'etebase.md.note']])
    expect(sdk.createCollection).toHaveBeenCalledOnce()
  })
})
