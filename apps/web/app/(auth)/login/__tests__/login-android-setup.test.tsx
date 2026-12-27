import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { adoptAndroidSession, handOffSession } from '@/app/lib/android-setup'

const bridge = vi.hoisted(() => ({ present: false }))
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

vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: vi.fn() }), useSearchParams: () => new URLSearchParams() }))
vi.mock('@/app/stores/use-auth-store', () => ({
  AUTH_REFRESH_RETRY_MESSAGE: 'restore-retry',
  useAuthStore: Object.assign((selector?: (s: typeof authState) => unknown) =>
    selector ? selector(authState) : authState, { getState: () => authState }),
}))
const bound = vi.hoisted(() => ({ account: null as string | null }))
vi.mock('@/app/lib/android-bundle', () => ({
  isAndroidBundle: true,
  androidBoundAccount: () => bound.account,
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
}))

import LoginPage from '../page'

beforeEach(() => {
  bridge.present = false
  bound.account = null
  vi.mocked(handOffSession).mockClear()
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

  it('offers neither another server nor a sign-up link: Android accepts hosted sessions only', async () => {
    bridge.present = true
    renderWithIntl(<LoginPage />)
    await screen.findByText('This device stays signed in.')
    expect(screen.queryByText('Advanced Settings')).not.toBeInTheDocument()
    expect(screen.queryByPlaceholderText('https://sync.example.com')).not.toBeInTheDocument()
    expect(screen.queryByText('Sign up')).not.toBeInTheDocument()
  })

  it('keeps the remember choice in the ordinary bundle login', () => {
    renderWithIntl(<LoginPage />)
    expect(screen.getByRole('checkbox', { name: 'Keep me signed in on this device' })).toBeInTheDocument()
    expect(screen.queryByText('This device stays signed in.')).not.toBeInTheDocument()
  })

  it('hands over one session when the form is submitted again while the first attempt runs', async () => {
    bridge.present = true
    const { container } = renderWithIntl(<LoginPage />)
    await screen.findByText('This device stays signed in.')
    fireEvent.change(screen.getByLabelText(/email/i), { target: { value: 'user@example.com' } })
    fireEvent.change(screen.getByLabelText(/^password$/i), { target: { value: 'secret' } })
    const form = container.querySelector('form')!
    await act(async () => { fireEvent.submit(form) })
    await waitFor(() => expect(screen.getByRole('button', { name: /log|sign/i })).toBeDisabled())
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
    await act(async () => { window.dispatchEvent(new Event('focus')) })
    await waitFor(() => expect(authState.login).toHaveBeenCalledWith('user@example.com', '', undefined, true, adopted))
    expect(authState.login).toHaveBeenCalledTimes(1)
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
