// Log out, in this tab and in another tab, seen from a signed-in tab where one account store's module does
// not load, as a chunk the page has not fetched yet fails to (offline, or after a new deploy). In its own file
// because the module mock changes the module registry for the tests that would run after it. Also a sign-up in
// this tab while such a module is still loading. Secure storage,
// offline queue and data cache run on fake-indexeddb; the build-mode flag, the toast module and the sync
// server's logout route are stubbed. All data is synthetic.
import 'fake-indexeddb/auto'
import { beforeEach, expect, it, vi } from 'vitest'
import { waitFor } from '@testing-library/react'

const toastMock = vi.hoisted(() => ({ showErrorToast: vi.fn(), clearToasts: vi.fn() }))
vi.mock('@/app/stores/use-toast-store', () => toastMock)
vi.mock('@/app/lib/self-hosted', async importOriginal => ({
  ...await importOriginal<typeof import('@/app/lib/self-hosted')>(),
  isSelfHosted: true,
}))
vi.mock('@/app/lib/etebase-auth', async importOriginal => ({
  ...await importOriginal<typeof import('@/app/lib/etebase-auth')>(),
  etebaseSignUp: async () => ({ authToken: 'synthetic-token-B', savedSession: 'SYNTHETIC-ETEBASE-SESSION-B' }),
}))
const realFetch = globalThis.fetch
vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input)
  if (url.endsWith('/api/v1/authentication/logout/')) return Promise.resolve(new Response(null, { status: 204 }))
  return realFetch(input, init)
})
vi.stubGlobal('BroadcastChannel', undefined)

import { refusedSessionWasReplaced, useAuthStore, watchSignedOutElsewhere } from '../use-auth-store'
import { useEtebaseStore } from '../use-etebase-store'
import { useNoteStore } from '../use-note-store'
import { useCalendarStore } from '../use-calendar-store'
import { useTaskStore } from '../use-task-store'
import { useContactStore } from '../use-contact-store'
import { useNotebookStore } from '../use-notebook-store'
import { useSyncStore } from '../use-sync-store'
import { establishLogoutGeneration, getAccountEpoch, LOGOUT_GENERATION_KEY, releaseLogoutGeneration } from '@/app/lib/account-epoch'
import { ensureFingerprint } from '@/app/lib/data-cache'
import { secureClear, secureGet, secureSet } from '@/app/lib/secure-storage'

const OLD_GENERATION = 'synthetic-generation-old'
const NEW_GENERATION = 'synthetic-generation-new'
const SESSION_A = 'SYNTHETIC-ETEBASE-SESSION-A'
const userA = { id: 'self-hosted', email: '', planId: 'self-hosted', isAdmin: true, onboardedAt: null }

/** Account A's items, notes, notebook names and last sync, as this tab shows them. */
function accountState() {
  return {
    events: useCalendarStore.getState().events.length,
    tasks: useTaskStore.getState().tasks.length,
    contacts: useContactStore.getState().contacts.length,
    notes: useNoteStore.getState().notes.length,
    notebookNames: useNotebookStore.getState().lists.map((list) => list.name),
    lastSyncedAt: useSyncStore.getState().lastSyncedAt,
  }
}
const CLEARED = { events: 0, tasks: 0, contacts: 0, notes: 0, notebookNames: ['Personal Notes'], lastSyncedAt: null }

/** Runs `signOut` while the label color store's module does not load. */
async function withoutLabelColorModule(signOut: () => Promise<void>) {
  vi.doMock('@/app/stores/use-label-color-store', () => { throw new Error('synthetic chunk load failure') })
  try {
    // Precondition: the store's module does not load.
    await expect(import('@/app/stores/use-label-color-store')).rejects.toThrow()
    await signOut()
  } finally {
    vi.doUnmock('@/app/stores/use-label-color-store')
  }
}

beforeEach(async () => {
  releaseLogoutGeneration()
  localStorage.clear()
  sessionStorage.clear()
  await secureClear()
  toastMock.clearToasts.mockClear()
  useAuthStore.setState({ user: userA, isAuthenticated: true, isLoading: false, error: null })
  useEtebaseStore.setState({ syncEngine: null, account: null, accountFingerprint: 'synthetic-fingerprint-A' })
  // Account A's decrypted items and names, as a loaded tab holds them.
  useCalendarStore.setState({ events: [{ id: 'ev-a', title: 'Synthetic A appointment' }] } as never)
  useTaskStore.setState({ tasks: [{ id: 'task-a', title: 'Synthetic A task' }] } as never)
  useContactStore.setState({ contacts: [{ id: 'ct-a', fullName: 'Synthetic A contact' }] } as never)
  useNoteStore.setState({ notes: [{ content: 'Private draft' } as ReturnType<typeof useNoteStore.getState>['notes'][number]] })
  useNotebookStore.setState({ lists: [{ id: 'nb-a', name: 'Synthetic A notebook', color: '#f59e0b', visible: true, accessLevel: 1 }], activeListId: 'nb-a' })
  useSyncStore.setState({ lastSyncedAt: new Date(Date.now() - 5 * 60_000) })
  expect(accountState()).toEqual({ events: 1, tasks: 1, contacts: 1, notes: 1, notebookNames: ['Synthetic A notebook'], lastSyncedAt: expect.any(Date) })
})

it('Log out in this tab still empties every store that loads when one store module does not load', async () => {
  await secureSet('etebase_session', SESSION_A, { persist: true, owner: userA.id })

  // The header's Log out, and the sign-out dialog's, call this (header.tsx handleLogout, onLogout).
  await withoutLabelColorModule(() => useAuthStore.getState().logout())

  expect(useAuthStore.getState()).toMatchObject({ user: null, isAuthenticated: false })
  expect(accountState()).toEqual(CLEARED)
  expect(toastMock.clearToasts).toHaveBeenCalled()
})

it('a Log out in another tab still empties every store that loads in this tab when one store module does not load', async () => {
  // As AuthProvider does: this tab watches for a logout elsewhere, with account A bound under the stored generation.
  const stop = watchSignedOutElsewhere()
  localStorage.setItem(LOGOUT_GENERATION_KEY, OLD_GENERATION)
  useEtebaseStore.setState({ account: { synthetic: 'account-A' } } as never)
  establishLogoutGeneration(OLD_GENERATION)
  try {
    await withoutLabelColorModule(async () => {
      localStorage.setItem(LOGOUT_GENERATION_KEY, NEW_GENERATION)
      window.dispatchEvent(new StorageEvent('storage', { key: LOGOUT_GENERATION_KEY, oldValue: OLD_GENERATION, newValue: NEW_GENERATION, storageArea: localStorage }))
      await waitFor(() => expect(useEtebaseStore.getState().account).toBeNull(), { timeout: 1500 })
    })
  } finally {
    stop()
  }
  expect(useAuthStore.getState().user).toBeNull()
  expect(accountState()).toEqual(CLEARED)
  expect(toastMock.clearToasts).toHaveBeenCalledTimes(1)
})

it('a sign-up after a refused session starts with empty stores and keeps its own items, though a store module was still loading', async () => {
  useEtebaseStore.setState({ account: { authToken: 'synthetic-token-A' } } as never)
  // Another account signed in in another tab since: this tab's end clears its stores in memory only.
  await ensureFingerprint('synthetic-fingerprint-C', getAccountEpoch())
  let loads!: () => void
  const loading = new Promise<void>((resolve) => { loads = resolve })
  vi.doMock('@/app/stores/use-label-color-store', async (importOriginal) => { await loading; return importOriginal() })
  try {
    expect(await refusedSessionWasReplaced(getAccountEpoch())).toBe(true)
    expect(useAuthStore.getState().user).toBeNull()

    let atSignUp: unknown
    const signUp = (async () => {
      await useAuthStore.getState().createEtebaseAccount('b@synthetic.invalid', 'synthetic-password')
      useAuthStore.setState((state) => ({ pendingSignup: { ...state.pendingSignup!, provisionedUser: { id: 'synthetic-user-B', planId: 'self-hosted', isAdmin: false } as never } }))
      useAuthStore.getState().completeSignup()
      atSignUp = { ...accountState(), toastsCleared: toastMock.clearToasts.mock.calls.length > 0 }
      useNoteStore.setState({ notes: [{ content: 'Written after the sign-up' } as ReturnType<typeof useNoteStore.getState>['notes'][number]] })
    })()
    await Promise.race([signUp, new Promise((resolve) => setTimeout(resolve, 300))])
    loads()
    await signUp
    await vi.waitFor(() => expect(toastMock.clearToasts).toHaveBeenCalled())

    expect(atSignUp).toEqual({ ...CLEARED, toastsCleared: true })
    expect(useAuthStore.getState().user?.id).toBe('synthetic-user-B')
    expect(await secureGet('etebase_session')).toBe('SYNTHETIC-ETEBASE-SESSION-B')
    expect(useNoteStore.getState().notes.map((note) => note.content)).toEqual(['Written after the sign-up'])
  } finally {
    loads()
    vi.doUnmock('@/app/stores/use-label-color-store')
  }
})
