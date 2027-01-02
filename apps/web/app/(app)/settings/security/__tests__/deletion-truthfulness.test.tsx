import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderToString } from 'react-dom/server'
import { NextIntlClientProvider } from 'next-intl'
import type { StoreApi, UseBoundStore } from 'zustand'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import messages from '@/messages/en.json'
import { useAuthStore, type User } from '@/app/stores/use-auth-store'
import {
  LOGOUT_GENERATION_KEY,
  bumpAccountEpoch,
  establishLogoutGeneration,
  releaseLogoutGeneration,
  writeLogoutGeneration,
} from '@/app/lib/account-epoch'
import SecurityPage from '../page'
import { ErasureStatus } from '@/app/components/erasure-status'
import { forgetErasure, readErasure, rememberErasure, storedErasure } from '@/app/lib/erasure-receipt'

const mocks = vi.hoisted(() => {
  const logout = vi.fn()
  const push = vi.fn()
  const etebaseState: { accountFingerprint: string; account: unknown } = {
    accountFingerprint: 'fp-test-123',
    account: null,
  }
  const etebaseStore = Object.assign(
    (selector: (state: typeof etebaseState) => unknown) => selector(etebaseState),
    { getState: () => etebaseState },
  )
  const core = {
    logIn: vi.fn(),
    signAccountDeletion: vi.fn(),
    encodeLoginEmailChangeRequest: vi.fn(),
    isMfaRequiredError: vi.fn(() => false),
    logout: vi.fn(),
    changePassword: vi.fn(),
    decodeMfaResponse: vi.fn(),
    saveSession: vi.fn(),
  }
  const secureStorage = {
    secureSet: vi.fn(),
    secureRemoveIfEqual: vi.fn(),
  }
  // Changes only on this device as the sign-out count reports them (#1113 D1); null is a failed count.
  const localOnly = { count: 0 as number | null }
  return { erasure: false, logout, push, etebaseState, etebaseStore, core, secureStorage, selfHosted: false, android: false, localOnly }
})

vi.mock('@/app/lib/android-bundle', () => ({ get isAndroidBundle() { return mocks.android } }))

vi.mock('@/app/lib/local-only-changes', () => ({
  captureSignOutAccount: () => ({ accountEpoch: 0, accountFingerprint: 'fp-test-123' }),
  readLocalOnlyChanges: async () => mocks.localOnly.count === null
    ? null
    : { count: mocks.localOnly.count, keys: new Set(Array.from({ length: mocks.localOnly.count }, (_, i) => `record:${i}`)) },
  isSignOutAccountCurrent: () => true,
}))

vi.mock('@silentsuite/core', () => mocks.core)

vi.mock('@/app/lib/secure-storage', () => mocks.secureStorage)

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
}))

// A real Zustand store so the page's selector subscriptions and getState() reads
// behave as they do against the production auth store.
vi.mock('@/app/stores/use-auth-store', async () => {
  const { create } = await import('zustand')
  return {
    useAuthStore: create(() => ({ user: null as unknown, logout: mocks.logout })),
  }
})

vi.mock('@/app/stores/use-etebase-store', () => ({
  useEtebaseStore: mocks.etebaseStore,
}))

// Only the build-time flag is overridden; isCustomServer and the rest of the
// module are the real implementation, evaluated against the mocked config below.
vi.mock('@/app/lib/self-hosted', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/app/lib/self-hosted')>()
  return {
    ...actual,
    get isSelfHosted() {
      return mocks.selfHosted
    },
  }
})

vi.mock('@/app/lib/config', () => ({
  BILLING_API_URL: 'https://api.silentsuite.io',
  ETEBASE_SERVER_URL: 'https://server.silentsuite.io',
}))

type AuthFixtureState = { user: User | null; logout: typeof mocks.logout }
const authStore = useAuthStore as unknown as UseBoundStore<StoreApi<AuthFixtureState>>

const SERVER_URL_KEY = 'silentsuite-server-url'
const CUSTOM_SERVER_URL = 'https://sync.example.test'
const HOSTED_USER: User = { id: 'hosted-user-1', email: 'fixture@example.test', planId: 'annual' }
const SELF_HOSTED_USER: User = { id: 'self-hosted', email: 'fixture@example.test', planId: 'self-hosted', isAdmin: true, onboardedAt: null }

function billingAccountDeleteCalls() {
  return fetchMock.mock.calls.filter(([url, init]) =>
    url === 'https://api.silentsuite.io/account' && (init as RequestInit | undefined)?.method === 'DELETE')
}

const session = vi.fn<() => Promise<Response>>()
/** Billing requests other than session checks. */
let fetchMock: ReturnType<typeof vi.fn>
/** The sync server's answer to switching automatic backups off; by default it has none. */
let backup: (init?: RequestInit) => Promise<Response>

beforeEach(() => {
  mocks.android = false
  mocks.erasure = false
  sessionStorage.clear()
  localStorage.clear()
  vi.unstubAllGlobals()
  releaseLogoutGeneration()
  establishLogoutGeneration(writeLogoutGeneration())
  mocks.logout.mockReset()
  // Like the real logout, clear the signed-in user before the first await.
  mocks.logout.mockImplementation(async () => {
    authStore.setState({ user: null })
  })
  mocks.push.mockReset()
  mocks.localOnly.count = 0
  authStore.setState({ user: HOSTED_USER, logout: mocks.logout })
  mocks.etebaseState.account = { authToken: 'token', serverUrl: 'https://server.silentsuite.io' }
  for (const fn of [...Object.values(mocks.core), ...Object.values(mocks.secureStorage)]) fn.mockReset()
  session.mockReset().mockImplementation(async () => Response.json({
    id: authStore.getState().user?.id, ...(mocks.erasure ? { hostedErasure: true } : {}),
  }))
  fetchMock = vi.fn()
  backup = async () => new Response(null, { status: 404 })
  vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
    if (url === 'https://api.silentsuite.io/auth/session') return session()
    if (url.endsWith('/api/v1/cloud-backup/')) return backup(init)
    if (url.endsWith('/mfa/status/')) return Promise.resolve(new Response(null, { status: 503 }))
    return fetchMock(url, init)
  }))
})

it('offers password changes but no account deletion in the Android bundle', () => {
  mocks.android = true
  authStore.setState({ user: HOSTED_USER })
  renderWithIntl(<SecurityPage />)
  expect(screen.getByRole('button', { name: 'Update password' })).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Delete my account' })).not.toBeInTheDocument()
})

describe('Security page account action when self-hosted', () => {
  beforeEach(() => {
    mocks.selfHosted = true
  })

  it('describes signing out of this device instead of promising account deletion', () => {
    renderWithIntl(<SecurityPage />)

    expect(screen.getByRole('button', { name: 'Sign out of this device' })).toBeInTheDocument()
    expect(screen.getByText(/your account and data on your server are not deleted/i)).toBeInTheDocument()

    expect(screen.queryByRole('button', { name: /delete/i })).not.toBeInTheDocument()
    expect(screen.queryByText(/permanent/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/will be deleted/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/cannot be recovered/i)).not.toBeInTheDocument()
  })

  it('keeps the typed confirmation but asks for SIGNOUT with sign-out wording', () => {
    renderWithIntl(<SecurityPage />)

    fireEvent.click(screen.getByRole('button', { name: 'Sign out of this device' }))

    expect(screen.getByRole('heading', { name: 'Confirm sign out' })).toBeInTheDocument()
    expect(screen.getByText('SIGNOUT')).toBeInTheDocument()
    expect(screen.getByPlaceholderText('Type SIGNOUT')).toBeInTheDocument()

    expect(screen.queryByRole('heading', { name: /deletion/i })).not.toBeInTheDocument()
    expect(screen.queryByPlaceholderText(/DELETE/)).not.toBeInTheDocument()
    expect(screen.queryByText('DELETE')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /delete/i })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled()
  })

  it('enables sign-out only after the exact SIGNOUT token', () => {
    renderWithIntl(<SecurityPage />)

    fireEvent.click(screen.getByRole('button', { name: 'Sign out of this device' }))

    const confirm = screen.getByRole('button', { name: 'Sign out' })
    const input = screen.getByPlaceholderText('Type SIGNOUT')
    expect(confirm).toBeDisabled()

    fireEvent.click(confirm)
    expect(mocks.logout).not.toHaveBeenCalled()

    for (const wrong of ['DELETE', 'signout', 'SIGN OUT', 'SIGNOUT ']) {
      fireEvent.change(input, { target: { value: wrong } })
      expect(confirm).toBeDisabled()
    }

    fireEvent.change(input, { target: { value: 'SIGNOUT' } })
    expect(confirm).toBeEnabled()
    expect(mocks.logout).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('shows a sign-out loading label while signing out', async () => {
    mocks.logout.mockReturnValue(new Promise<void>(() => {}))
    renderWithIntl(<SecurityPage />)

    fireEvent.click(screen.getByRole('button', { name: 'Sign out of this device' }))
    fireEvent.change(screen.getByPlaceholderText('Type SIGNOUT'), { target: { value: 'SIGNOUT' } })
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))

    expect(await screen.findByRole('button', { name: 'Signing out...' })).toBeDisabled()
    expect(screen.queryByText(/deleting/i)).not.toBeInTheDocument()
  })

  it('only signs out locally and never calls the billing account DELETE', async () => {
    renderWithIntl(<SecurityPage />)

    fireEvent.click(screen.getByRole('button', { name: 'Sign out of this device' }))
    fireEvent.change(screen.getByPlaceholderText('Type SIGNOUT'), { target: { value: 'SIGNOUT' } })
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))

    await waitFor(() => expect(mocks.push).toHaveBeenCalledWith('/'))
    expect(mocks.logout).toHaveBeenCalledTimes(1)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('counts changes only on this device first, and Cancel keeps them signed in', async () => {
    mocks.localOnly.count = 2
    renderWithIntl(<SecurityPage />)

    fireEvent.click(screen.getByRole('button', { name: 'Sign out of this device' }))
    fireEvent.change(screen.getByPlaceholderText('Type SIGNOUT'), { target: { value: 'SIGNOUT' } })
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))

    expect((await screen.findAllByText('2 changes are only on this device. Logging out deletes them.')).length).toBeGreaterThan(0)
    expect(screen.queryByRole('heading', { name: 'Confirm sign out' })).not.toBeInTheDocument()
    expect(mocks.logout).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(mocks.logout).not.toHaveBeenCalled()
    expect(mocks.push).not.toHaveBeenCalled()
  })

  it('treats a failed count as having changes, and signs out only after Log out and delete is confirmed', async () => {
    mocks.localOnly.count = null
    renderWithIntl(<SecurityPage />)

    fireEvent.click(screen.getByRole('button', { name: 'Sign out of this device' }))
    fireEvent.change(screen.getByPlaceholderText('Type SIGNOUT'), { target: { value: 'SIGNOUT' } })
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))

    expect((await screen.findAllByText(/could not check for changes that are only on this device/)).length).toBeGreaterThan(0)
    expect(mocks.logout).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Log out and delete' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Delete and log out' }))

    await waitFor(() => expect(mocks.push).toHaveBeenCalledWith('/'))
    expect(mocks.logout).toHaveBeenCalledTimes(1)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('cancelling the sign-out confirmation does nothing', () => {
    renderWithIntl(<SecurityPage />)

    fireEvent.click(screen.getByRole('button', { name: 'Sign out of this device' }))
    fireEvent.change(screen.getByPlaceholderText('Type SIGNOUT'), { target: { value: 'SIGNOUT' } })
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    expect(screen.queryByRole('heading', { name: 'Confirm sign out' })).not.toBeInTheDocument()
    expect(mocks.logout).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('Security page account action when hosted (control)', () => {
  const backupCalls = () => vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/api/v1/cloud-backup/'))
  const confirmDelete = async () => {
    fireEvent.click(await screen.findByRole('button', { name: 'Delete my account' }))
    fireEvent.change(screen.getByPlaceholderText('Type DELETE'), { target: { value: 'DELETE' } })
    fireEvent.click(screen.getByRole('button', { name: 'Confirm Delete' }))
  }

  beforeEach(() => {
    mocks.selfHosted = false
  })

  it.each<[string, () => Promise<Response>]>([
    ['network failure', async () => { throw new TypeError('offline') }],
    ['service error', async () => Response.json({ id: HOSTED_USER.id }, { status: 503 })],
    ['wrong account', async () => Response.json({ id: 'other', hostedErasure: true })],
    ['missing identity', async () => Response.json({})],
    ['invalid capability', async () => Response.json({ id: HOSTED_USER.id, hostedErasure: 'true' })],
  ])('offers neither action on %s', async (_label, lookup) => {
    session.mockImplementationOnce(lookup)
    renderWithIntl(<SecurityPage />)
    expect(await screen.findByText(messages.Erasure.unavailable)).toBeInTheDocument()
    expect(fetch).toHaveBeenCalledWith('https://api.silentsuite.io/auth/session', expect.objectContaining({
      method: 'GET', credentials: 'include', cache: 'no-store', redirect: 'error',
    }))
    expect(screen.queryByRole('button', { name: 'Delete my account' })).toBeNull()
    expect(backupCalls()).toHaveLength(0)
  })

  it.each(['offline', 'changed', 'enabled'])('rechecks before disconnect when the session is %s', async state => {
    renderWithIntl(<SecurityPage />)
    await screen.findByRole('button', { name: 'Delete my account' })
    session.mockImplementationOnce(async () => {
      if (state === 'offline') throw new TypeError('offline')
      return Response.json(state === 'changed' ? { id: 'other' } : { id: HOSTED_USER.id, hostedErasure: true })
    })
    await confirmDelete()
    expect(await screen.findByText(messages.Erasure.unavailable)).toBeInTheDocument()
    expect(backupCalls()).toHaveLength(0)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('refuses a different Billing session after disconnect', async () => {
    backup = async () => {
      session.mockResolvedValueOnce(Response.json({ id: 'other' }))
      return new Response(null, { status: 204 })
    }
    renderWithIntl(<SecurityPage />)
    await confirmDelete()
    expect(await screen.findByText(/Automatic backups are off. Deletion is unavailable/)).toBeInTheDocument()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.each([204, 404])('switches automatic backups off first (%s)', async (status) => {
    const order: string[] = []
    backup = async () => { order.push('backups'); return new Response(null, { status }) }
    fetchMock.mockImplementation(async () => { order.push('account'); return { ok: true, json: async () => ({}) } })
    renderWithIntl(<SecurityPage />)
    await confirmDelete()
    await waitFor(() => expect(mocks.push).toHaveBeenCalledWith('/'))
    expect(order).toEqual(['backups', 'account'])
    expect(backupCalls()[0]![1]).toMatchObject({ method: 'DELETE', headers: { Authorization: 'Token token' } })
  })

  it.each<[string, () => void]>([
    ['the server fails', () => { backup = async () => new Response(null, { status: 503 }) }],
    ['there is no answer', () => { backup = () => Promise.reject(new TypeError('offline')) }],
  ])('keeps the account when backups cannot be switched off because %s, and lets the user try again', async (_case, fail) => {
    fail()
    renderWithIntl(<SecurityPage />)
    await confirmDelete()
    expect(await screen.findByText(/Automatic backups couldn’t be switched off, so your account wasn’t deleted/)).toBeInTheDocument()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(mocks.logout).not.toHaveBeenCalled()

    backup = async () => new Response(null, { status: 204 })
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({}) })
    fireEvent.click(screen.getByRole('button', { name: 'Confirm Delete' }))
    await waitFor(() => expect(mocks.push).toHaveBeenCalledWith('/'))
  })

  it('disables Cancel while the backup disconnect is pending', async () => {
    backup = () => new Promise<Response>(() => {})
    renderWithIntl(<SecurityPage />)
    await confirmDelete()
    await waitFor(() => expect(backupCalls()).toHaveLength(1))
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
    expect(billingAccountDeleteCalls()).toHaveLength(0)
  })

  it('never sends the account deletion if Security closed during backup disconnect', async () => {
    let finish!: (response: Response) => void
    backup = () => new Promise<Response>((resolve) => { finish = resolve })
    const view = renderWithIntl(<SecurityPage />)
    await confirmDelete()
    await waitFor(() => expect(backupCalls()).toHaveLength(1))
    view.unmount()
    await act(async () => { finish(new Response(null, { status: 204 })) })
    expect(billingAccountDeleteCalls()).toHaveLength(0)
    expect(mocks.logout).not.toHaveBeenCalled()
  })

  it('reports the completed backup disconnect if Billing then refuses account deletion', async () => {
    backup = async () => new Response(null, { status: 204 })
    fetchMock.mockResolvedValue({ ok: false, json: async () => ({ detail: 'Deletion refused' }) })
    renderWithIntl(<SecurityPage />)
    await confirmDelete()
    expect(await screen.findByText('Automatic backups are off. Deletion refused')).toBeInTheDocument()
    expect(backupCalls()).toHaveLength(1)
    expect(billingAccountDeleteCalls()).toHaveLength(1)
    expect(mocks.logout).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Confirm Delete' })).toBeEnabled()
  })

  it('stops waiting when the server never answers, and lets the user try again', async () => {
    const limit = new AbortController()
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(limit.signal)
    backup = (init) => new Promise((_resolve, reject) => {
      init!.signal!.addEventListener('abort', () => reject(new DOMException('synthetic', 'TimeoutError')))
    })
    renderWithIntl(<SecurityPage />)
    await confirmDelete()
    await waitFor(() => expect(backupCalls()).toHaveLength(1))
    expect(timeout).toHaveBeenCalledWith(15_000)
    expect(screen.getByRole('button', { name: 'Deleting...' })).toBeDisabled()
    limit.abort()
    expect(await screen.findByText(/so your account wasn’t deleted. Try again/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Confirm Delete' })).toBeEnabled()
    expect(fetchMock).not.toHaveBeenCalled()
    timeout.mockRestore()
  })

  it.each<[string, () => void]>([
    ['this tab has no sync session', () => { mocks.etebaseState.account = null }],
    ['the sync session has ended', () => { backup = async () => new Response(null, { status: 401 }) }],
  ])('still deletes the account when %s', async (_case, without) => {
    without()
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({}) })
    renderWithIntl(<SecurityPage />)
    await confirmDelete()
    await waitFor(() => expect(mocks.push).toHaveBeenCalledWith('/'))
    expect(billingAccountDeleteCalls()).toHaveLength(1)
  })

  it('deletes nothing when another account signs in while backups are switched off', async () => {
    backup = async () => { authStore.setState({ user: { ...HOSTED_USER, id: 'hosted-user-2' } }); return new Response(null, { status: 204 }) }
    renderWithIntl(<SecurityPage />)
    await confirmDelete()
    await waitFor(() => expect(backupCalls()).toHaveLength(1))
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(mocks.logout).not.toHaveBeenCalled()
  })

  it('shows the dated Bitcoin refusal without signing out', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({
      type: 'https://api.silentsuite.io/errors/account-deletion-incomplete',
      retryAt: '2031-01-26T12:00:00.001Z', detail: 'fallback',
    }, { status: 503 }))
    renderWithIntl(<SecurityPage />)
    await confirmDelete()
    expect(await screen.findByText(/Try again.*2031/)).toBeInTheDocument()
    expect(mocks.logout).not.toHaveBeenCalled()
  })

  describe('when the answer to the deletion is lost', () => {
    const problem = (status: number, type: string, detail = '') =>
      Response.json({ type: `https://api.silentsuite.io/errors/${type}`, status, detail }, { status })
    const ended = () => problem(401, 'internal-error', 'Session is no longer current')
    const unconfirmed = () => problem(503, 'refresh-unconfirmed')
    const lost = (): Response => { throw new TypeError('Failed to fetch') }

    /** Answers the DELETE with `deletion`; afterwards session checks and renewals get the given answers. */
    function answers(deletion: () => Response, after: () => Response, renewal: () => Response = unconfirmed) {
      fetchMock.mockImplementation(async (url: string) => {
        if (url.endsWith('/auth/refresh')) return renewal()
        session.mockImplementation(async () => after())
        return deletion()
      })
    }
    const renewals = () => fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/auth/refresh'))

    it.each<[string, () => Response]>([
      ['no answer came', lost],
      ['the browser sent it again after the account was gone', ended],
      ['a gateway answered', () => new Response('<html>', { status: 502 })],
    ])('leaves as after any deletion when %s and the account is proven gone', async (_case, deletion) => {
      answers(deletion, ended)
      renderWithIntl(<SecurityPage />)
      await confirmDelete()
      await waitFor(() => expect(mocks.push).toHaveBeenCalledWith('/'))
      expect(mocks.logout).toHaveBeenCalledTimes(1)
      expect(billingAccountDeleteCalls()).toHaveLength(1)
      expect(renewals()[0]![1].headers.Accept).toContain('session-revoked')
    })

    it.each<[string, () => Response, () => Response]>([
      ['the account still answers', () => Response.json({ id: HOSTED_USER.id }), unconfirmed],
      ['there is still no answer', lost, lost],
      ['only the access token ran out', () => problem(401, 'internal-error', 'Invalid or expired access token'), unconfirmed],
      ['the account signed out everywhere', ended, () => problem(401, 'session-revoked')],
      ['the session can be renewed', ended, () => Response.json({ id: HOSTED_USER.id })],
      ['the renewal fails', ended, () => problem(503, 'internal-error')],
    ])('claims nothing and stays signed in when %s', async (_case, after, renewal) => {
      answers(lost, after, renewal)
      renderWithIntl(<SecurityPage />)
      await confirmDelete()
      expect(await screen.findByText(messages.DeleteAccount.unconfirmed)).toBeInTheDocument()
      expect(mocks.logout).not.toHaveBeenCalled()
      expect(mocks.push).not.toHaveBeenCalled()
      expect(screen.getByRole('button', { name: 'Confirm Delete' })).toBeEnabled()
    })

    it('leaves on the next try when the deletion finished later', async () => {
      answers(lost, () => Response.json({ id: HOSTED_USER.id }))
      renderWithIntl(<SecurityPage />)
      await confirmDelete()
      await screen.findByText(messages.DeleteAccount.unconfirmed)
      session.mockImplementation(async () => ended())
      fireEvent.click(screen.getByRole('button', { name: 'Confirm Delete' }))
      await waitFor(() => expect(mocks.push).toHaveBeenCalledWith('/'))
      expect(billingAccountDeleteCalls()).toHaveLength(1)
    })

    it('leaves another account alone that signed in meanwhile', async () => {
      answers(() => { authStore.setState({ user: { ...HOSTED_USER, id: 'hosted-user-2' } }); return lost() }, ended)
      renderWithIntl(<SecurityPage />)
      await confirmDelete()
      await waitFor(() => expect(billingAccountDeleteCalls()).toHaveLength(1))
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
      expect(renewals()).toHaveLength(0)
      expect(mocks.logout).not.toHaveBeenCalled()
    })
  })

  it('explains what account deletion leaves behind and keeps typed DELETE confirmation', async () => {
    renderWithIntl(<SecurityPage />)

    expect(await screen.findByText('This permanently deletes your SilentSuite account and cancels any active subscription. Your encrypted calendar, contacts, tasks and notes are stored separately and are not erased by this step. Connected calendars and external shares also stay, a backup cloud may stay connected, and shares may keep working, so disconnect and revoke them first. Email info@silentsuite.io if you want them erased too.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Sign out of this device' })).not.toBeInTheDocument()

    fireEvent.click(await screen.findByRole('button', { name: 'Delete my account' }))

    expect(screen.getByRole('heading', { name: 'Confirm Account Deletion' })).toBeInTheDocument()
    expect(screen.queryByPlaceholderText('Type SIGNOUT')).not.toBeInTheDocument()
    const confirm = screen.getByRole('button', { name: 'Confirm Delete' })
    expect(confirm).toBeDisabled()

    fireEvent.change(screen.getByPlaceholderText('Type DELETE'), { target: { value: 'delete' } })
    expect(confirm).toBeDisabled()

    fireEvent.change(screen.getByPlaceholderText('Type DELETE'), { target: { value: 'DELETE' } })
    expect(confirm).toBeEnabled()
  })

  it('sends the billing account DELETE, then signs out and redirects', async () => {
    let resolveFetch: (res: unknown) => void = () => {}
    fetchMock.mockReturnValue(new Promise((resolve) => { resolveFetch = resolve }))
    renderWithIntl(<SecurityPage />)

    fireEvent.click(await screen.findByRole('button', { name: 'Delete my account' }))
    fireEvent.change(screen.getByPlaceholderText('Type DELETE'), { target: { value: 'DELETE' } })
    fireEvent.click(screen.getByRole('button', { name: 'Confirm Delete' }))

    expect(await screen.findByRole('button', { name: 'Deleting...' })).toBeDisabled()
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    expect(fetchMock).toHaveBeenCalledWith('https://api.silentsuite.io/account', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirmation: 'DELETE' }),
      credentials: 'include',
    })
    expect(mocks.logout).not.toHaveBeenCalled()

    resolveFetch({ ok: true, json: async () => ({}) })

    await waitFor(() => expect(mocks.push).toHaveBeenCalledWith('/'))
    expect(mocks.logout).toHaveBeenCalledTimes(1)
  })

  it('shows the billing error and stays signed in when deletion fails', async () => {
    fetchMock.mockResolvedValue({ ok: false, json: async () => ({ detail: 'Deletion refused' }) })
    renderWithIntl(<SecurityPage />)

    fireEvent.click(await screen.findByRole('button', { name: 'Delete my account' }))
    fireEvent.change(screen.getByPlaceholderText('Type DELETE'), { target: { value: 'DELETE' } })
    fireEvent.click(screen.getByRole('button', { name: 'Confirm Delete' }))

    expect(await screen.findByText('Deletion refused')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Confirm Delete' })).toBeEnabled()
    expect(mocks.logout).not.toHaveBeenCalled()
    expect(mocks.push).not.toHaveBeenCalled()
  })
})

// Issue #935: the hosted web app (build flag off) connected to a custom server.
describe('Security page account action on the hosted frontend with a self-hosted session', () => {
  beforeEach(() => {
    mocks.selfHosted = false
    // A billing DELETE would succeed here, as it could with a stale hosted cookie,
    // so only routing keeps a self-hosted session away from it.
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({}) })
  })

  function expectNoAccountAction() {
    expect(screen.queryByRole('button', { name: /delete my account/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Sign out of this device' })).not.toBeInTheDocument()
    expect(screen.queryByText(/permanent/i)).not.toBeInTheDocument()
  }

  async function signOutThroughDangerZone() {
    expect(screen.queryByRole('button', { name: /delete my account/i })).not.toBeInTheDocument()
    expect(screen.queryByText(/permanent/i)).not.toBeInTheDocument()
    expect(screen.getByText(/your account and data on your server are not deleted/i)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Sign out of this device' }))
    fireEvent.change(screen.getByPlaceholderText('Type SIGNOUT'), { target: { value: 'SIGNOUT' } })
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))

    await waitFor(() => expect(mocks.push).toHaveBeenCalledWith('/'))
    expect(mocks.logout).toHaveBeenCalledTimes(1)
    expect(billingAccountDeleteCalls()).toEqual([])
  }

  it('offers no account action when a hosted account sees a different server', () => {
    localStorage.setItem(SERVER_URL_KEY, CUSTOM_SERVER_URL)
    renderWithIntl(<SecurityPage />)
    expectNoAccountAction()
  })

  it('routes a custom server account to device sign-out', async () => {
    localStorage.setItem(SERVER_URL_KEY, CUSTOM_SERVER_URL)
    authStore.setState({ user: SELF_HOSTED_USER })
    renderWithIntl(<SecurityPage />)
    await signOutThroughDangerZone()
  })

  it('routes a self-hosted marker user with no stored server URL to device sign-out without the billing account DELETE', async () => {
    authStore.setState({ user: SELF_HOSTED_USER })
    renderWithIntl(<SecurityPage />)

    await signOutThroughDangerZone()
  })

  it('offers no account action while the signed-in identity is unresolved', () => {
    authStore.setState({ user: null })
    renderWithIntl(<SecurityPage />)

    expectNoAccountAction()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('offers no account action when the stored server URL cannot be read', () => {
    const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('Storage access denied', 'SecurityError')
    })
    try {
      renderWithIntl(<SecurityPage />)

      expectNoAccountAction()
      expect(fetchMock).not.toHaveBeenCalled()
    } finally {
      getItem.mockRestore()
    }
  })

  it('renders no hosted deletion action on the server before the account mode is known', () => {
    const html = renderToString(
      <NextIntlClientProvider locale="en" messages={messages}>
        <SecurityPage />
      </NextIntlClientProvider>,
    )

    expect(html).toContain('Change password')
    expect(html).not.toContain('Delete my account')
    expect(html).not.toContain('This action is permanent')
    expect(html).not.toContain('Sign out of this device')
  })

  // Characterization: a hosted identity on the default server keeps deletion.
  it('keeps hosted deletion for a hosted identity whose stored server is the default', async () => {
    localStorage.setItem(SERVER_URL_KEY, 'https://server.silentsuite.io')
    renderWithIntl(<SecurityPage />)

    expect(await screen.findByRole('button', { name: 'Delete my account' })).toBeInTheDocument()
    expect(await screen.findByText('This permanently deletes your SilentSuite account and cancels any active subscription. Your encrypted calendar, contacts, tasks and notes are stored separately and are not erased by this step. Connected calendars and external shares also stay, a backup cloud may stay connected, and shares may keep working, so disconnect and revoke them first. Email info@silentsuite.io if you want them erased too.')).toBeInTheDocument()
  })
})

// The session's login name differs from the Billing contact email on purpose:
// re-authentication must use the login name (after a login email change they can differ).
const LIVE_ACCOUNT = { serverUrl: 'https://server.silentsuite.io', fixture: 'live-etebase-account', user: { username: 'login@example.test' } }
const TEST_ACCOUNT = { fixture: 'verification-session' }
vi.mock('@/app/lib/etebase-auth', () => ({ issueBillingLinkProof: vi.fn(async () => 'fresh-proof') }))

const PASSWORD_PATCH_URL = 'https://api.silentsuite.io/account/password'
const SUCCESS_TEXT = 'Password updated successfully. Other sessions have been signed out.'
const BILLING_WARNING = 'Password changed, but other sessions may not have been signed out.'
const SERVER_UNKNOWN = "We couldn't confirm which server this account uses. Please sign in again."

function passwordPatchCalls() {
  return fetchMock.mock.calls.filter(([url]) => url === PASSWORD_PATCH_URL)
}

function submitPasswordChange() {
  fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'OldPassw0rd' } })
  fireEvent.change(screen.getByLabelText('New password'), { target: { value: 'NewPassw0rd' } })
  fireEvent.change(screen.getByLabelText('Confirm new password'), { target: { value: 'NewPassw0rd' } })
  fireEvent.click(screen.getByRole('button', { name: 'Update password' }))
}

describe('Security page password change billing boundary', () => {
  beforeEach(() => {
    mocks.selfHosted = false
    mocks.etebaseState.account = LIVE_ACCOUNT
    mocks.core.logIn.mockResolvedValue(TEST_ACCOUNT)
    mocks.core.logout.mockResolvedValue(undefined)
    mocks.core.changePassword.mockResolvedValue(undefined)
    mocks.core.saveSession.mockResolvedValue('saved-session')
    mocks.secureStorage.secureSet.mockResolvedValue(undefined)
    mocks.secureStorage.secureRemoveIfEqual.mockResolvedValue(undefined)
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({}) })
  })

  it('keeps the device preference and proves the newly saved session', async () => {
    const { issueBillingLinkProof } = await import('@/app/lib/etebase-auth')
    authStore.setState({ user: { ...HOSTED_USER, rememberDevice: true } })
    renderWithIntl(<SecurityPage />)
    submitPasswordChange()
    expect(await screen.findByText(SUCCESS_TEXT)).toBeInTheDocument()
    expect(issueBillingLinkProof).toHaveBeenCalledWith('saved-session', 'https://server.silentsuite.io')
    expect(JSON.parse(passwordPatchCalls()[0][1].body)).toEqual({ etebaseLinkProof: 'fresh-proof', rememberDevice: true })
  })

  it('shows the existing warning and skips acknowledgment when proof issuance fails', async () => {
    const { issueBillingLinkProof } = await import('@/app/lib/etebase-auth')
    vi.mocked(issueBillingLinkProof).mockRejectedValueOnce(new Error('offline'))
    renderWithIntl(<SecurityPage />)
    submitPasswordChange()
    expect(await screen.findByText(BILLING_WARNING)).toBeInTheDocument()
    expect(passwordPatchCalls()).toHaveLength(0)
  })

  it('changes the password on the hosted server and sends the billing password PATCH for a hosted account', async () => {
    renderWithIntl(<SecurityPage />)
    submitPasswordChange()

    expect(await screen.findByText(SUCCESS_TEXT)).toBeInTheDocument()
    expect(mocks.core.logIn).toHaveBeenCalledWith('https://server.silentsuite.io', 'login@example.test', 'OldPassw0rd')
    expect(mocks.core.changePassword).toHaveBeenCalledWith(LIVE_ACCOUNT, 'NewPassw0rd', undefined)
    // Hosted user without "Keep me signed in": the new session stays in the tab.
    expect(mocks.secureStorage.secureSet).toHaveBeenCalledWith('etebase_session', 'saved-session', { persist: false, owner: 'hosted-user-1', current: expect.any(Function) })
    expect(passwordPatchCalls()).toEqual([[PASSWORD_PATCH_URL, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
      body: JSON.stringify({ etebaseLinkProof: 'fresh-proof', rememberDevice: false }),
      credentials: 'include',
    }]])
    expect(screen.queryByText(BILLING_WARNING)).not.toBeInTheDocument()
  })

  it.each([HOSTED_USER, SELF_HOSTED_USER])('stops when another tab selects a different server for $id', async user => {
    if (user === SELF_HOSTED_USER) {
      localStorage.setItem(SERVER_URL_KEY, CUSTOM_SERVER_URL)
      mocks.etebaseState.account = { ...LIVE_ACCOUNT, serverUrl: CUSTOM_SERVER_URL }
    }
    authStore.setState({ user })
    renderWithIntl(<SecurityPage />)
    localStorage.setItem(SERVER_URL_KEY, 'https://other.example.test')
    submitPasswordChange()
    expect(await screen.findByText(SERVER_UNKNOWN)).toBeInTheDocument()
    expectAbortedBeforeAnyChange()
  })

  it('uses only the live server when a legacy signup URL still has a bootstrap query', async () => {
    localStorage.setItem(SERVER_URL_KEY, CUSTOM_SERVER_URL + '/?bootstrap_token=fixture')
    mocks.etebaseState.account = { ...LIVE_ACCOUNT, serverUrl: CUSTOM_SERVER_URL + '/' }
    authStore.setState({ user: SELF_HOSTED_USER })
    renderWithIntl(<SecurityPage />)
    submitPasswordChange()

    expect(await screen.findByText(BILLING_WARNING)).toBeInTheDocument()
    expect(mocks.core.logIn).toHaveBeenCalledExactlyOnceWith(CUSTOM_SERVER_URL + '/', 'login@example.test', 'OldPassw0rd')
    expect(mocks.core.changePassword).toHaveBeenCalledWith(mocks.etebaseState.account, 'NewPassw0rd', undefined)
    expect(passwordPatchCalls()).toEqual([])
  })

  it('changes the password on the custom server without the billing password PATCH and keeps the sessions warning', async () => {
    mocks.etebaseState.account = { ...LIVE_ACCOUNT, serverUrl: CUSTOM_SERVER_URL }
    localStorage.setItem(SERVER_URL_KEY, CUSTOM_SERVER_URL)
    authStore.setState({ user: SELF_HOSTED_USER })
    renderWithIntl(<SecurityPage />)
    submitPasswordChange()

    expect(await screen.findByText(BILLING_WARNING)).toBeInTheDocument()
    expect(mocks.core.logIn).toHaveBeenCalledWith(CUSTOM_SERVER_URL, 'login@example.test', 'OldPassw0rd')
    expect(mocks.core.changePassword).toHaveBeenCalledWith(mocks.etebaseState.account, 'NewPassw0rd', undefined)
    // A custom server always keeps the session on the device.
    expect(mocks.secureStorage.secureSet).toHaveBeenCalledWith('etebase_session', 'saved-session', { persist: true, owner: null, current: expect.any(Function) })
    expect(passwordPatchCalls()).toEqual([])
    // Nothing here signed other sessions out, so that claim must not appear.
    expect(screen.queryByText(SUCCESS_TEXT)).not.toBeInTheDocument()
  })

  // Characterization: standalone self-hosted builds never sent the PATCH.
  it('changes the password on the build server without the billing password PATCH in a self-hosted build', async () => {
    mocks.selfHosted = true
    authStore.setState({ user: SELF_HOSTED_USER })
    renderWithIntl(<SecurityPage />)
    submitPasswordChange()

    expect(await screen.findByText(SUCCESS_TEXT)).toBeInTheDocument()
    expect(mocks.core.logIn).toHaveBeenCalledWith('https://server.silentsuite.io', 'login@example.test', 'OldPassw0rd')
    expect(mocks.core.changePassword).toHaveBeenCalledWith(LIVE_ACCOUNT, 'NewPassw0rd', undefined)
    expect(passwordPatchCalls()).toEqual([])
  })

  function expectAbortedBeforeAnyChange() {
    expect(mocks.core.logIn).not.toHaveBeenCalled()
    expect(mocks.core.changePassword).not.toHaveBeenCalled()
    expect(mocks.secureStorage.secureSet).not.toHaveBeenCalled()
    expect(passwordPatchCalls()).toEqual([])
    expect(screen.queryByText(SUCCESS_TEXT)).not.toBeInTheDocument()
    expect(screen.queryByText(BILLING_WARNING)).not.toBeInTheDocument()
  }

  it('stops before verifying the password when the stored server URL cannot be read', async () => {
    renderWithIntl(<SecurityPage />)
    const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('Storage access denied', 'SecurityError')
    })
    try {
      submitPasswordChange()
      expect(await screen.findByText(SERVER_UNKNOWN)).toBeInTheDocument()
      expectAbortedBeforeAnyChange()
    } finally {
      getItem.mockRestore()
    }
  })

  it('stops before verifying the password in a self-hosted build when the stored server URL cannot be read', async () => {
    mocks.selfHosted = true
    authStore.setState({ user: SELF_HOSTED_USER })
    renderWithIntl(<SecurityPage />)
    const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('Storage access denied', 'SecurityError')
    })
    try {
      submitPasswordChange()
      expect(await screen.findByText(SERVER_UNKNOWN)).toBeInTheDocument()
      expectAbortedBeforeAnyChange()
    } finally {
      getItem.mockRestore()
    }
  })

  it('stops before verifying the password for a self-hosted marker user with no stored server URL', async () => {
    authStore.setState({ user: SELF_HOSTED_USER })
    renderWithIntl(<SecurityPage />)
    submitPasswordChange()

    expect(await screen.findByText(SERVER_UNKNOWN)).toBeInTheDocument()
    expectAbortedBeforeAnyChange()
  })

  // Characterization: a missing user already stops with the existing message.
  it('stops before verifying the password when no user is signed in', async () => {
    authStore.setState({ user: null })
    renderWithIntl(<SecurityPage />)
    submitPasswordChange()

    expect(await screen.findByText('Unable to determine your account email. Please sign in again.')).toBeInTheDocument()
    expectAbortedBeforeAnyChange()
  })
})

// ---------------------------------------------------------------------------
// Account boundaries while an action is open or in flight
// ---------------------------------------------------------------------------

function deferred<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}

const ACCOUNT_CHANGED_DIALOG = 'Your account changed. Close this dialog and try again.'
const ACCOUNT_CHANGED_PASSWORD = 'Your account changed during the password update. Please sign in again.'
const OTHER_HOSTED_USER: User = { id: 'hosted-user-2', email: 'other@example.test', planId: 'annual' }

const ACTION_MODES = [
  {
    label: 'local sign-out',
    user: SELF_HOSTED_USER,
    storedUrl: CUSTOM_SERVER_URL as string | null,
    open: 'Sign out of this device',
    token: 'SIGNOUT',
    confirm: 'Sign out',
  },
  {
    label: 'hosted deletion',
    user: HOSTED_USER,
    storedUrl: null as string | null,
    open: 'Delete my account',
    token: 'DELETE',
    confirm: 'Confirm Delete',
  },
]

const BOUNDARY_CHANGES: Array<[string, (user: User) => void]> = [
  ['same-id account replacement', (user) => { bumpAccountEpoch(); authStore.setState({ user: { ...user } }) }],
  ['account epoch change', () => { bumpAccountEpoch() }],
  ['logout in another tab', () => { localStorage.setItem(LOGOUT_GENERATION_KEY, 'other-tab-logout') }],
]

describe('Security page account action across account boundaries', () => {
  beforeEach(() => {
    mocks.selfHosted = false
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({}) })
  })

  async function openAndConfirmReady(mode: typeof ACTION_MODES[number]) {
    if (mode.storedUrl) localStorage.setItem(SERVER_URL_KEY, mode.storedUrl)
    authStore.setState({ user: mode.user })
    renderWithIntl(<SecurityPage />)
    fireEvent.click(await screen.findByRole('button', { name: mode.open }))
    fireEvent.change(screen.getByPlaceholderText(`Type ${mode.token}`), { target: { value: mode.token } })
  }

  for (const mode of ACTION_MODES) {
    it.each(BOUNDARY_CHANGES)(`does not run the ${mode.label} after a %s while the dialog is open`, async (_label, change) => {
      await openAndConfirmReady(mode)
      act(() => change(mode.user))

      fireEvent.click(screen.getByRole('button', { name: mode.confirm }))

      expect(await screen.findByText(ACCOUNT_CHANGED_DIALOG)).toBeInTheDocument()
      expect(mocks.logout).not.toHaveBeenCalled()
      expect(mocks.push).not.toHaveBeenCalled()
      expect(billingAccountDeleteCalls()).toEqual([])
    })

    // Characterization: a logout that finishes with nobody signed in redirects.
    it(`redirects after the ${mode.label} logout completes with nobody signed in`, async () => {
      const pendingLogout = deferred()
      mocks.logout.mockImplementation(() => {
        authStore.setState({ user: null })
        return pendingLogout.promise
      })
      await openAndConfirmReady(mode)
      fireEvent.click(screen.getByRole('button', { name: mode.confirm }))

      await waitFor(() => expect(mocks.logout).toHaveBeenCalledTimes(1))
      expect(mocks.push).not.toHaveBeenCalled()
      await act(async () => pendingLogout.resolve())
      await waitFor(() => expect(mocks.push).toHaveBeenCalledWith('/'))
    })

    it(`does not redirect a newer account that signs in while the ${mode.label} logout is pending`, async () => {
      const pendingLogout = deferred()
      mocks.logout.mockImplementation(() => {
        authStore.setState({ user: null })
        return pendingLogout.promise
      })
      await openAndConfirmReady(mode)
      fireEvent.click(screen.getByRole('button', { name: mode.confirm }))

      await waitFor(() => expect(mocks.logout).toHaveBeenCalledTimes(1))
      act(() => { bumpAccountEpoch(); authStore.setState({ user: OTHER_HOSTED_USER }) })
      await act(async () => pendingLogout.resolve())

      expect(mocks.push).not.toHaveBeenCalled()
    })
  }

  it('does not sign out a newer account when the account changes while the hosted DELETE is pending', async () => {
    const pendingDelete = deferred<{ ok: boolean; json: () => Promise<unknown> }>()
    fetchMock.mockReturnValue(pendingDelete.promise)
    await openAndConfirmReady(ACTION_MODES[1])
    fireEvent.click(screen.getByRole('button', { name: 'Confirm Delete' }))

    await waitFor(() => expect(billingAccountDeleteCalls()).toHaveLength(1))
    act(() => { bumpAccountEpoch(); authStore.setState({ user: OTHER_HOSTED_USER }) })
    await act(async () => pendingDelete.resolve({ ok: true, json: async () => ({}) }))

    expect(mocks.logout).not.toHaveBeenCalled()
    expect(mocks.push).not.toHaveBeenCalled()
  })

  it('lets deletion be confirmed again after a pending DELETE result is discarded for a same-id account replacement', async () => {
    const pendingDelete = deferred<{ ok: boolean; json: () => Promise<unknown> }>()
    fetchMock.mockReturnValue(pendingDelete.promise)
    await openAndConfirmReady(ACTION_MODES[1])
    fireEvent.click(screen.getByRole('button', { name: 'Confirm Delete' }))

    await waitFor(() => expect(billingAccountDeleteCalls()).toHaveLength(1))
    const pendingButton = screen.getByRole('button', { name: 'Deleting...' })
    // Same id and mode: the section stays mounted with its request still pending.
    act(() => { authStore.setState({ user: { ...HOSTED_USER } }) })
    expect(screen.getByRole('button', { name: 'Deleting...' })).toBe(pendingButton)

    await act(async () => pendingDelete.resolve({ ok: true, json: async () => ({}) }))

    expect(mocks.logout).not.toHaveBeenCalled()
    expect(mocks.push).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Delete my account' }))
    fireEvent.change(screen.getByPlaceholderText('Type DELETE'), { target: { value: 'DELETE' } })
    expect(screen.getByRole('button', { name: 'Confirm Delete' })).toBeEnabled()
  })
})

describe('Security page password change across account boundaries', () => {
  beforeEach(() => {
    mocks.selfHosted = false
    mocks.etebaseState.account = LIVE_ACCOUNT
    mocks.core.logIn.mockResolvedValue(TEST_ACCOUNT)
    mocks.core.logout.mockResolvedValue(undefined)
    mocks.core.changePassword.mockResolvedValue(undefined)
    mocks.core.saveSession.mockResolvedValue('saved-session')
    mocks.secureStorage.secureSet.mockResolvedValue(undefined)
    mocks.secureStorage.secureRemoveIfEqual.mockResolvedValue(undefined)
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({}) })
  })

  function switchAccount() {
    act(() => { bumpAccountEpoch(); authStore.setState({ user: OTHER_HOSTED_USER }) })
  }

  it('checks for another tab signing out before reauthentication', async () => {
    renderWithIntl(<SecurityPage />)
    writeLogoutGeneration()
    submitPasswordChange()
    expect(await screen.findByText(ACCOUNT_CHANGED_PASSWORD)).toBeInTheDocument()
    expect(mocks.core.logIn).not.toHaveBeenCalled()
  })

  it('stops if the live account is replaced during verification', async () => {
    const pending = deferred<typeof TEST_ACCOUNT>()
    mocks.core.logIn.mockReturnValue(pending.promise)
    renderWithIntl(<SecurityPage />)
    submitPasswordChange()
    await waitFor(() => expect(mocks.core.logIn).toHaveBeenCalledTimes(1))
    mocks.etebaseState.account = { ...LIVE_ACCOUNT, serverUrl: CUSTOM_SERVER_URL }
    await act(async () => pending.resolve(TEST_ACCOUNT))
    expect(await screen.findByText(ACCOUNT_CHANGED_PASSWORD)).toBeInTheDocument()
    expect(mocks.core.changePassword).not.toHaveBeenCalled()
  })

  it('does not change the live account password when the account changes during verification', async () => {
    const pendingLogIn = deferred<typeof TEST_ACCOUNT>()
    mocks.core.logIn.mockReturnValue(pendingLogIn.promise)
    renderWithIntl(<SecurityPage />)
    submitPasswordChange()

    await waitFor(() => expect(mocks.core.logIn).toHaveBeenCalledTimes(1))
    switchAccount()
    await act(async () => pendingLogIn.resolve(TEST_ACCOUNT))

    expect(await screen.findByText(ACCOUNT_CHANGED_PASSWORD)).toBeInTheDocument()
    expect(mocks.core.changePassword).not.toHaveBeenCalled()
    expect(mocks.core.saveSession).not.toHaveBeenCalled()
    expect(mocks.secureStorage.secureSet).not.toHaveBeenCalled()
    expect(passwordPatchCalls()).toEqual([])
    expect(screen.queryByText(SUCCESS_TEXT)).not.toBeInTheDocument()
  })

  it('does not persist the session when the account changes while it is being saved', async () => {
    const pendingSave = deferred<string>()
    mocks.core.saveSession.mockReturnValue(pendingSave.promise)
    renderWithIntl(<SecurityPage />)
    submitPasswordChange()

    await waitFor(() => expect(mocks.core.saveSession).toHaveBeenCalledTimes(1))
    switchAccount()
    await act(async () => pendingSave.resolve('saved-session'))

    expect(await screen.findByText(ACCOUNT_CHANGED_PASSWORD)).toBeInTheDocument()
    expect(mocks.secureStorage.secureSet).not.toHaveBeenCalled()
    expect(passwordPatchCalls()).toEqual([])
    expect(screen.queryByText(SUCCESS_TEXT)).not.toBeInTheDocument()
  })

  it('removes its own persisted session and skips the PATCH when the account changes during persistence', async () => {
    const pendingPersist = deferred()
    mocks.secureStorage.secureSet.mockReturnValue(pendingPersist.promise)
    renderWithIntl(<SecurityPage />)
    submitPasswordChange()

    await waitFor(() => expect(mocks.secureStorage.secureSet).toHaveBeenCalledTimes(1))
    const { current } = mocks.secureStorage.secureSet.mock.calls[0][2]
    expect(current()).toBe(true)
    switchAccount()
    expect(current()).toBe(false)
    await act(async () => pendingPersist.resolve())

    expect(await screen.findByText(ACCOUNT_CHANGED_PASSWORD)).toBeInTheDocument()
    expect(mocks.secureStorage.secureRemoveIfEqual).toHaveBeenCalledWith('etebase_session', 'saved-session')
    expect(passwordPatchCalls()).toEqual([])
    expect(screen.queryByText(SUCCESS_TEXT)).not.toBeInTheDocument()
  })

  it('skips the billing password PATCH when the session stops being hosted before it is sent', async () => {
    const pendingPersist = deferred()
    mocks.secureStorage.secureSet.mockReturnValue(pendingPersist.promise)
    renderWithIntl(<SecurityPage />)
    submitPasswordChange()

    await waitFor(() => expect(mocks.secureStorage.secureSet).toHaveBeenCalledTimes(1))
    localStorage.setItem(SERVER_URL_KEY, CUSTOM_SERVER_URL)
    await act(async () => pendingPersist.resolve())

    expect(await screen.findByText(BILLING_WARNING)).toBeInTheDocument()
    expect(passwordPatchCalls()).toEqual([])
    expect(mocks.secureStorage.secureRemoveIfEqual).not.toHaveBeenCalled()
  })
})

describe('paired hosted erasure in Settings', () => {
  const operationId = 'c73ebd13-6798-40e9-a40d-b0457028d518'
  const deletionProof = 'a'.repeat(43)
  const code = 'ABCDEF0123456789'
  const url = 'https://api.silentsuite.io/account/erasure'
  const authorize = 'https://server.silentsuite.io/api/v1/billing/deletion/authorize/'
  const accepted = { operationId, stage: 'accepted' }
  const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status })

  beforeEach(() => {
    mocks.selfHosted = false
    mocks.erasure = true
    useAuthStore.setState({ deletionAccepted: false })
    mocks.etebaseState.account = {
      user: { username: HOSTED_USER.email }, serverUrl: 'https://server.silentsuite.io/', authToken: 'fixture',
    }
    mocks.core.signAccountDeletion.mockResolvedValue({})
    mocks.core.encodeLoginEmailChangeRequest.mockReturnValue(new Uint8Array([42]))
    fetchMock.mockImplementation(async (path: string) => {
      if (path === url + '/code') return reply(200, { operationId, expiresAt: new Date(Date.now() + 60000).toISOString() })
      if (path === authorize) return reply(200, { deletionProof })
      if (path === url) return reply(202, accepted)
      return reply(503, {})
    })
  })

  async function open() {
    renderWithIntl(<SecurityPage />)
    fireEvent.click(await screen.findByRole('button', { name: 'Delete my account' }))
    expect(screen.getByText(/If you want a refund/)).toBeInTheDocument()
    expect(screen.queryByPlaceholderText('Type DELETE')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Email me a code' }))
    fireEvent.change(await screen.findByLabelText(/16-character/), { target: { value: code.toLowerCase() } })
    const button = screen.getByRole('button', { name: 'Delete permanently' })
    expect(button).toBeDisabled()
    fireEvent.change(screen.getAllByLabelText('Current password').at(-1)!, { target: { value: 'typed' } })
    return button
  }

  it.each(['bitcoin_24_days', 'bitcoin_48_days', 'payment_review'])('dates only timed holds for %s', async error => {
    fetchMock.mockResolvedValueOnce(reply(409, { error, retryAt: '2031-01-26T12:00:00.001Z' }))
    renderWithIntl(<SecurityPage />)
    fireEvent.click(await screen.findByRole('button', { name: 'Delete my account' }))
    fireEvent.click(screen.getByRole('button', { name: 'Email me a code' }))
    expect(await screen.findByText(error === 'payment_review' ? messages.Erasure.payment_review : /Try again.*2031/)).toBeInTheDocument()
    expect(mocks.logout).not.toHaveBeenCalled()
  })

  it('does not request a code for a different Billing session', async () => {
    renderWithIntl(<SecurityPage />)
    fireEvent.click(await screen.findByRole('button', { name: 'Delete my account' }))
    session.mockResolvedValueOnce(reply(200, { id: 'other', hostedErasure: true }))
    fireEvent.click(screen.getByRole('button', { name: 'Email me a code' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(messages.Erasure.changed)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('never downgrades or submits a proof after opt-in is withdrawn', async () => {
    const button = await open()
    mocks.erasure = false
    fireEvent.click(button)
    expect(await screen.findByRole('alert')).toHaveTextContent(messages.Erasure.changed)
    expect(fetchMock.mock.calls.map(([path]) => path)).toEqual([url + '/code', authorize])
    expect(mocks.logout).not.toHaveBeenCalled()
  })

  it('checks the receipt on closing an uncertain dialog', async () => {
    const button = await open()
    fetchMock.mockResolvedValueOnce(reply(200, { deletionProof })).mockResolvedValueOnce(reply(503, {}))
    fireEvent.click(button)
    expect(await screen.findByRole('alert')).toHaveTextContent(/couldn’t confirm/)
    fetchMock.mockResolvedValueOnce(reply(200, { stage: 'accepted' }))
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(await screen.findByText(/still pending/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Delete my account' })).toBeNull()
  })

  it('requires the requested factor and signs out only on the matching acceptance', async () => {
    const button = await open()
    fetchMock.mockResolvedValueOnce(reply(401, { code: 'mfa_required', methods: ['totp'] }))
    fireEvent.click(button)
    fireEvent.change(await screen.findByPlaceholderText('000000'), { target: { value: '123456' } })
    expect(mocks.logout).not.toHaveBeenCalled()
    fireEvent.click(button)
    await waitFor(() => expect(mocks.logout).toHaveBeenCalledOnce())
    expect(useAuthStore.getState().deletionAccepted).toBe(true)
    expect(mocks.core.signAccountDeletion).toHaveBeenLastCalledWith(mocks.etebaseState.account, 'typed', operationId, { method: 'totp', code: '123456' })
    const calls = fetchMock.mock.calls.filter(([path]) => path.startsWith(url))
    expect(calls.map(([path, init]) => [path, init.method, JSON.parse(init.body)])).toEqual([
      [url + '/code', 'POST', {}],
      [url, 'DELETE', { operationId, deletionProof, confirmation: 'DELETE', code }],
    ])
    expect(billingAccountDeleteCalls()).toHaveLength(0)
  })

  it.each([503, 200, 202])('does not retry, fall back or log out after uncertain status %i', async status => {
    const button = await open()
    fetchMock.mockResolvedValueOnce(reply(200, { deletionProof })).mockResolvedValueOnce(reply(status, { ...accepted, operationId: 'other' }))
    fireEvent.click(button)
    expect(await screen.findByRole('alert')).toHaveTextContent(/couldn’t confirm/)
    expect(fetchMock.mock.calls.filter(([path]) => path === url)).toHaveLength(1)
    expect(billingAccountDeleteCalls()).toHaveLength(0)
    expect(mocks.logout).not.toHaveBeenCalled()
  })

  it('drops the signature if the epoch changes before submission', async () => {
    const button = await open()
    mocks.core.signAccountDeletion.mockImplementationOnce(async () => { bumpAccountEpoch(); return {} })
    fireEvent.click(button)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(fetchMock.mock.calls.some(([path]) => path === authorize || path === url)).toBe(false)
    expect(mocks.logout).not.toHaveBeenCalled()
  })

  it('does not sign out a replacement account after acceptance', async () => {
    const button = await open()
    fetchMock.mockResolvedValueOnce(reply(200, { deletionProof })).mockImplementationOnce(async () => {
      authStore.setState({ user: { ...HOSTED_USER, id: 'other' } })
      return reply(202, accepted)
    })
    fireEvent.click(button)
    await waitFor(() => expect(authStore.getState().user?.id).toBe('other'))
    expect(mocks.logout).not.toHaveBeenCalled()
  })

  it('reconciles a lost reply using only the tab receipt and never resends the deletion', async () => {
    const button = await open()
    fetchMock.mockResolvedValueOnce(reply(200, { deletionProof }))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(reply(200, { stage: 'erasing' }))
    fireEvent.click(button)
    await waitFor(() => expect(mocks.logout).toHaveBeenCalledOnce())
    expect(fetchMock.mock.calls.filter(([path]) => path === url)).toHaveLength(1)
    expect(fetchMock).toHaveBeenCalledWith(url + '/status', expect.objectContaining({
      method: 'POST', credentials: 'omit', redirect: 'error', cache: 'no-store', body: JSON.stringify({ operationId }),
    }))
    expect(JSON.stringify(localStorage)).not.toContain(operationId)
    for (const secret of [deletionProof, code, 'typed', HOSTED_USER.email, operationId, HOSTED_USER.id]) {
      expect(JSON.stringify(sessionStorage)).not.toContain(secret)
    }
  })

  it('keeps only encrypted data in this tab and rejects corrupted and expired receipts', async () => {
    const stored = await rememberErasure(operationId, HOSTED_USER.id, () => true)
    expect(stored).toBeTruthy()
    expect(stored).not.toContain(operationId)
    expect(stored).not.toContain(HOSTED_USER.id)
    const [iv, cipher] = JSON.parse(stored!)
    cipher[0] ^= 1
    sessionStorage.setItem('silentsuite-erasure-receipt', JSON.stringify([iv, cipher]))
    expect(await readErasure()).toBeNull()
    expect(storedErasure()).toBeNull()

    await rememberErasure(operationId, HOSTED_USER.id, () => true)
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 86400001)
    try {
      expect(await readErasure()).toBeNull()
      expect(storedErasure()).toBeNull()
    } finally { now.mockRestore() }
  })

  it('cannot save or clear a receipt on behalf of a stale dialog', async () => {
    const first = await rememberErasure(operationId, HOSTED_USER.id, () => true)
    const next = await rememberErasure(operationId, 'replacement', () => true)
    expect(next).toBeTruthy()
    expect(await rememberErasure(operationId, HOSTED_USER.id, () => false)).toBeNull()
    forgetErasure(first!)
    expect(storedErasure()).toBe(next)
    expect((await readErasure())?.userId).toBe('replacement')
  })

  it('checks a pending receipt even when new requests are disabled', async () => {
    await rememberErasure(operationId, HOSTED_USER.id, () => true)
    mocks.erasure = false
    fetchMock.mockResolvedValueOnce(reply(200, { stage: 'erasing' }))
    renderWithIntl(<SecurityPage />)
    expect(await screen.findByText(/still pending/)).toBeInTheDocument()
    expect(session).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: 'Delete my account' })).toBeNull()
  })

  it('recovers after reload, keeps 404 uncertain and clears the handle only on verified completion', async () => {
    await rememberErasure(operationId, HOSTED_USER.id, () => true)
    mocks.erasure = false
    authStore.setState({ user: null })
    fetchMock.mockResolvedValueOnce(reply(404, {})).mockResolvedValueOnce(reply(200, { stage: 'accepted' }))
      .mockResolvedValueOnce(reply(200, { stage: 'erased' }))
    const view = renderWithIntl(<ErasureStatus />)
    expect(await screen.findByText(/couldn’t confirm/)).toBeInTheDocument()
    expect((await readErasure())?.operationId).toBe(operationId)
    view.unmount()
    renderWithIntl(<ErasureStatus />)
    expect(await screen.findByText(/still pending/)).toBeInTheDocument()
    fireEvent.click(screen.getByText('Check deletion status'))
    expect(await screen.findByText('Your account has been deleted.')).toBeInTheDocument()
    expect(await readErasure()).toBeNull()
    expect(document.body.textContent).not.toContain(operationId)
  })

  it('discards late status on a new account with the same email', async () => {
    await rememberErasure(operationId, HOSTED_USER.id, () => true)
    const pending = deferred<Response>()
    fetchMock.mockImplementation((path: string) => path === url + '/status' ? pending.promise : Promise.resolve(reply(503, {})))
    renderWithIntl(<SecurityPage />)
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(url + '/status', expect.anything()))
    act(() => authStore.setState({ user: { ...HOSTED_USER, id: 'new' } }))
    await act(async () => pending.resolve(reply(200, { stage: 'erased' })))
    await waitFor(() => expect(storedErasure()).toBeNull())
    expect(await readErasure()).toBeNull()
    expect(screen.queryByText('Your account has been deleted.')).toBeNull()
    expect(await screen.findByRole('button', { name: 'Delete my account' })).toBeEnabled()
    expect(mocks.logout).not.toHaveBeenCalled()
  })
})
