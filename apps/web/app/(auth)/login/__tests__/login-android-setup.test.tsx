import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import {
  adoptAndroidSession, changeOwnServerCertificate, chooseOwnServer, handOffSession, leaveSetup, signInAtOwnServer,
} from '@/app/lib/android-setup'
import { installOwnServer, ownServerNative } from '@/app/lib/__tests__/own-server-native'

const bridge = vi.hoisted(() => ({ present: false }))
const route = vi.hoisted(() => ({ replace: vi.fn(), query: new URLSearchParams() }))
const authState = {
  login: vi.fn(async () => {}),
  unlockEtebaseSession: vi.fn(async () => {}),
  restoreSession: vi.fn(async () => {}),
  fetchSubscription: vi.fn(async () => {}),
  isLoading: false,
  error: null as string | null,
  signupUnfinished: false,
  desktopAuthIssue: null as string | null,
  checkDesktopAccount: vi.fn(),
  clearError: vi.fn(),
  isAuthenticated: false,
}

vi.mock('next/navigation', () => ({ useRouter: () => route, useSearchParams: () => route.query }))
vi.mock('@/app/stores/use-auth-store', () => ({
  AUTH_REFRESH_RETRY_MESSAGE: 'restore-retry',
  useAuthStore: Object.assign((selector?: (s: typeof authState) => unknown) =>
    selector ? selector(authState) : authState, { getState: () => authState }),
}))
const bound = vi.hoisted(() => ({ account: null as string | null }))
vi.mock('@/app/lib/android-bundle', () => ({
  isAndroidBundle: true,
  androidBoundAccount: () => bound.account,
  androidLoginEmail: (account: string) => account,
  isLoginAllowedForAndroidAccount: () => true,
}))
const logIn = vi.hoisted(() => ({ waiting: [] as Array<() => void>, release() { this.waiting.splice(0).forEach((go) => go()) } }))
vi.mock('@/app/lib/etebase-auth', () => ({
  etebaseLogIn: vi.fn(() => new Promise((resolve) => {
    logIn.waiting.push(() => resolve({ accountFingerprint: 'fp', savedSession: 'session' }))
  })),
}))
vi.mock('@/app/lib/android-setup', () => ({
  androidSetupBridge: () => (bridge.present ? { postMessage: vi.fn() } : null),
  adoptAndroidSession: vi.fn(async () => null),
  handOffSession: vi.fn(async () => 'committed'),
  leaveSetup: vi.fn(async () => true),
  chooseOwnServer: vi.fn(async () => 'left'),
  signInAtOwnServer: vi.fn(async () => 'committed'),
  changeOwnServerCertificate: vi.fn(async () => null),
}))

import LoginPage from '../page'
import { etebaseLogIn } from '@/app/lib/etebase-auth'
import { MfaLoginCancelled } from '@/app/lib/mfa'

beforeEach(() => {
  bridge.present = false
  bound.account = null
  window.history.replaceState(null, '')
  vi.mocked(handOffSession).mockClear()
  vi.mocked(leaveSetup).mockReset()
  vi.mocked(chooseOwnServer).mockReset()
  vi.mocked(signInAtOwnServer).mockReset()
  vi.mocked(changeOwnServerCertificate).mockReset()
  vi.mocked(adoptAndroidSession).mockReset().mockResolvedValue(null)
  authState.login.mockClear()
})

describe('Android sign-in screen', () => {
  it('replaces the remember choice with a statement, because the Android account always keeps its session', async () => {
    bridge.present = true
    renderWithIntl(<LoginPage />)
    expect(await screen.findByText('This device stays signed in.')).toBeInTheDocument()
    expect(screen.queryByRole('checkbox', { name: 'Keep me signed in on this device' })).not.toBeInTheDocument()
  })

  it('shows the signup note only on a completed return to Android', async () => {
    bridge.present = true
    renderWithIntl(<LoginPage />)
    await screen.findByText('This device stays signed in.')
    expect(screen.queryByText(/Your account is ready/)).toBeNull()
    document.documentElement.dataset.afterSignup = '1'
    try {
      fireEvent(window, new Event('androidsignupcomplete'))
      expect(await screen.findByText(/Your account is ready/)).toBeVisible()
    } finally {
      delete document.documentElement.dataset.afterSignup
    }
  })

  it('hands sign-up to Android and says so when it could not open', async () => {
    bridge.present = true
    vi.mocked(leaveSetup).mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    renderWithIntl(<LoginPage />)
    fireEvent.click(await screen.findByRole('button', { name: 'Sign up' }))
    expect((await screen.findByRole('alert')).textContent).toBe('Could not open sign-up. Try again.')
    fireEvent.click(screen.getByRole('button', { name: 'Sign up' }))
    await waitFor(() => expect(leaveSetup).toHaveBeenCalledTimes(2))
    expect(vi.mocked(leaveSetup).mock.calls[1][1]).toEqual({ op: 'signup' })
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Sign up' })).toBeDisabled()
  })

  it('hands another server to Android and never signs in there against the hosted one', async () => {
    bridge.present = true
    vi.mocked(chooseOwnServer).mockResolvedValue('left')
    const { container } = renderWithIntl(<LoginPage />)
    fireEvent.click(await screen.findByRole('button', { name: 'Own server' }))
    expect(screen.queryByLabelText(/^password$/i)).not.toBeInTheDocument()
    const field = screen.getByLabelText('Server URL')
    const submit = () => act(async () => { fireEvent.submit(container.querySelector('form')!) })
    await submit()
    expect(screen.getByRole('alert').textContent).toBe('Enter a valid server URL.')
    expect(chooseOwnServer).not.toHaveBeenCalled()
    fireEvent.change(field, { target: { value: 'sync.example.com/?bootstrap_token=x' } })
    await submit()
    expect(vi.mocked(chooseOwnServer).mock.calls[0][1]).toBe('https://sync.example.com/')
    expect(handOffSession).not.toHaveBeenCalled()
  })

  it('lets Android sign in at the server it kept, and never touches a session itself', async () => {
    bridge.present = true
    const own = { server: 'https://sync.example.com/work/', certificate: false }
    vi.mocked(chooseOwnServer).mockResolvedValueOnce('invalid').mockResolvedValue(own)
    vi.mocked(etebaseLogIn).mockClear()
    const { container } = renderWithIntl(<LoginPage />)
    fireEvent.click(await screen.findByRole('button', { name: 'Own server' }))
    fireEvent.change(screen.getByLabelText('Server URL'), { target: { value: 'sync.example.com/work' } })
    const submit = () => act(async () => { fireEvent.submit(container.querySelector('form')!) })
    await submit()
    expect(screen.getByRole('alert').textContent).toBe('Enter a valid server URL.')
    await submit()
    expect(screen.getByText(own.server)).toBeInTheDocument()

    fireEvent.change(screen.getByLabelText('Username'), { target: { value: ' First.User ' } })
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: ' secret ' } })
    const answers: [string, string | null][] = [
      ['credentials', 'Username or password is incorrect.'],
      ['cancelled', null],
      ['certificateRequired', 'This server requires a client certificate.'],
      ['exists', 'This account is already on this phone.'],
    ]
    for (const [reason, text] of answers) {
      vi.mocked(signInAtOwnServer).mockResolvedValueOnce(reason)
      await submit()
      expect(screen.queryByRole('alert')?.textContent ?? null).toBe(text)
    }
    expect(vi.mocked(signInAtOwnServer).mock.calls[0].slice(1)).toEqual([own, 'First.User', ' secret '])

    vi.mocked(changeOwnServerCertificate).mockResolvedValueOnce({ ...own, certificate: true })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Choose client certificate' })) })
    expect(screen.getByRole('button', { name: 'Remove client certificate' })).toBeInTheDocument()

    vi.mocked(signInAtOwnServer).mockResolvedValueOnce('committed')
    await submit()
    expect(screen.getByRole('button', { name: 'Logging in...' })).toBeDisabled()
    expect(handOffSession).not.toHaveBeenCalled()
    expect(etebaseLogIn).not.toHaveBeenCalled()
  })

  it('returns from the own-server sign-in to the server with Back', async () => {
    bridge.present = true
    vi.mocked(chooseOwnServer).mockResolvedValue({ server: 'https://sync.example.com/', certificate: false })
    const { container } = renderWithIntl(<LoginPage />)
    fireEvent.click(await screen.findByRole('button', { name: 'Own server' }))
    fireEvent.change(screen.getByLabelText('Server URL'), { target: { value: 'sync.example.com' } })
    await act(async () => { fireEvent.submit(container.querySelector('form')!) })
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(await screen.findByLabelText('Server URL')).toHaveValue('sync.example.com')
  })

  it('shows an error for a refused sign-in, but not for leaving the 2FA step', async () => {
    bridge.present = true
    const { container } = renderWithIntl(<LoginPage />)
    await screen.findByText('This device stays signed in.')
    fireEvent.change(screen.getByLabelText(/email/i), { target: { value: 'user@example.com' } })
    fireEvent.change(screen.getByLabelText(/^password$/i), { target: { value: 'secret' } })
    const submit = () => act(async () => { fireEvent.submit(container.querySelector('form')!) })
    vi.mocked(etebaseLogIn).mockRejectedValueOnce(new MfaLoginCancelled())
    await submit()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Log in' })).toBeEnabled())
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    vi.mocked(etebaseLogIn).mockRejectedValueOnce(new Error('refused'))
    await submit()
    expect((await screen.findByRole('alert')).textContent).toBe('Sign-in failed.')
    expect(handOffSession).not.toHaveBeenCalled()
    vi.mocked(handOffSession).mockResolvedValueOnce('exists')
    await submit()
    await act(async () => { logIn.release() })
    expect(await screen.findByText('This account is already on this phone.')).toBeInTheDocument()
  })

  it('returns from the server form with Back', async () => {
    bridge.present = true
    renderWithIntl(<LoginPage />)
    fireEvent.click(await screen.findByRole('button', { name: 'Own server' }))
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(await screen.findByLabelText(/^password$/i)).toBeInTheDocument()
  })

  it('keeps the remember choice in the ordinary bundle login', () => {
    renderWithIntl(<LoginPage />)
    expect(screen.getByRole('checkbox', { name: 'Keep me signed in on this device' })).toBeInTheDocument()
    expect(screen.queryByText('This device stays signed in.')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Own server' })).not.toBeInTheDocument()
    expect(screen.queryByText('Sign up')).not.toBeInTheDocument()
  })

  it('hands over one session when the form is submitted again while the first attempt runs', async () => {
    bridge.present = true
    const { container } = renderWithIntl(<LoginPage />)
    await screen.findByText('This device stays signed in.')
    fireEvent.change(screen.getByLabelText(/email/i), { target: { value: 'user@example.com' } })
    fireEvent.change(screen.getByLabelText(/^password$/i), { target: { value: 'secret' } })
    const form = container.querySelector('form')!
    await act(async () => { fireEvent.submit(form) })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Log in' })).toBeDisabled())
    await act(async () => { fireEvent.submit(form) })
    await act(async () => { logIn.release() })
    await waitFor(() => expect(handOffSession).toHaveBeenCalledTimes(1))
    await act(async () => { await new Promise((r) => setTimeout(r, 50)) })
    expect(handOffSession).toHaveBeenCalledTimes(1)
  })
})

describe('Android web home adoption', () => {
  it('asks again when Android signals focus after refusing the first request', async () => {
    bound.account = 'user@example.com'
    const adopted = { savedSession: 'shared', accountFingerprint: 'fp' }
    vi.mocked(adoptAndroidSession).mockResolvedValueOnce(null).mockResolvedValue(adopted)
    renderWithIntl(<LoginPage />)
    await waitFor(() => expect(adoptAndroidSession).toHaveBeenCalledTimes(1))
    expect(screen.queryByLabelText(/^password$/i)).toBeNull()
    expect(screen.getByRole('status')).toHaveTextContent('Opening your account')
    await act(async () => { window.dispatchEvent(new Event('focus')) })
    await waitFor(() => expect(authState.login).toHaveBeenCalledWith('user@example.com', '', undefined, true, adopted))
    expect(authState.login).toHaveBeenCalledTimes(1)
  })

  it('unlocks a signed-in page whose saved session is gone with the account\'s own session', async () => {
    bound.account = 'user@example.com'
    authState.isAuthenticated = true
    route.query = new URLSearchParams('reason=unlock')
    try {
      const adopted = { savedSession: 'shared', accountFingerprint: 'fp' }
      vi.mocked(adoptAndroidSession).mockResolvedValue(adopted)
      renderWithIntl(<LoginPage />)
      await waitFor(() => expect(route.replace).toHaveBeenCalledWith('/calendar/'))
      expect(authState.unlockEtebaseSession).toHaveBeenCalledExactlyOnceWith('user@example.com', '', undefined, adopted)
      expect(authState.login).not.toHaveBeenCalled()
    } finally {
      authState.isAuthenticated = false
      route.query = new URLSearchParams()
    }
  })

  it('stops the timed retries after a few refusals', async () => {
    vi.useFakeTimers()
    try {
      bound.account = 'user@example.com'
      renderWithIntl(<LoginPage />)
      for (let i = 0; i < 10; i++) await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
      expect(adoptAndroidSession).toHaveBeenCalledTimes(5)
      expect(authState.login).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('Android web home on the user\'s own server', () => {
  it('takes the account over with its server and never asks for a password', async () => {
    installOwnServer(ownServerNative({}))
    try {
      bound.account = 'First.User'
      const adopted = { savedSession: 'copy', accountFingerprint: 'fp', serverUrl: 'https://sync.example.invalid/work/' }
      vi.mocked(adoptAndroidSession).mockResolvedValue(adopted)
      renderWithIntl(<LoginPage />)
      await waitFor(() => expect(authState.login).toHaveBeenCalledWith('First.User', '', adopted.serverUrl, true, adopted))
      expect(screen.getByRole('status')).toHaveTextContent('Checking your account')
      expect(screen.queryByLabelText(/^password$/i)).not.toBeInTheDocument()
    } finally {
      installOwnServer(null)
    }
  })

  it('offers only to try again when Android does not hand the account over', async () => {
    vi.useFakeTimers()
    installOwnServer(ownServerNative({}))
    try {
      bound.account = 'First.User'
      renderWithIntl(<LoginPage />)
      for (let i = 0; i < 6; i++) await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
      expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
      expect(screen.queryByLabelText(/^password$/i)).not.toBeInTheDocument()
      expect(authState.login).not.toHaveBeenCalled()
    } finally {
      installOwnServer(null)
      vi.useRealTimers()
    }
  })
})
