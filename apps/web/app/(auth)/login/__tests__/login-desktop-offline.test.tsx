import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, fireEvent, screen } from '@testing-library/react'
import { create } from 'zustand'
import messages from '@/messages/en.json'
import LoginPage from '../page'

const useStore = vi.hoisted(() => ({ current: null as unknown }))
const logout = vi.fn(async () => {})
// As in the store: loading until the server answers, which a hanging one does not.
const checkDesktopAccount = vi.fn(() => {
  store.setState({ isLoading: true })
  return new Promise<boolean>(() => {})
})
const initial = {
  isLoading: false,
  error: null,
  signupUnfinished: false,
  desktopAuthIssue: 'offline',
  isAuthenticated: false,
  restoreSession: async () => {},
  checkDesktopAccount,
  logout,
  clearError: () => {},
}
const store = create(() => initial)
useStore.current = store

vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: vi.fn() }), useSearchParams: () => new URLSearchParams() }))
vi.mock('@/app/stores/use-auth-store', () => ({
  AUTH_REFRESH_RETRY_MESSAGE: 'restore-retry',
  get useAuthStore() { return useStore.current },
}))
vi.mock('@/app/lib/desktop-bundle', async importOriginal => ({
  ...await importOriginal<typeof import('@/app/lib/desktop-bundle')>(),
  isDesktopBundle: true,
}))

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  store.setState(initial)
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

it('lets the user log out of the offline screen while an automatic check is still waiting', () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true)
  renderWithIntl(<LoginPage />)
  act(() => { vi.advanceTimersByTime(15_000) })
  expect(checkDesktopAccount).toHaveBeenCalledOnce()
  expect(screen.getByRole('button', { name: messages.DesktopLogin.checkAgain })).toBeDisabled()

  const logOut = screen.getByRole('button', { name: messages.DesktopLogin.logOut })
  fireEvent.click(logOut)
  expect(confirm).toHaveBeenCalledWith(messages.DesktopLogin.logOutOffline)
  expect(logout).not.toHaveBeenCalled()
  fireEvent.click(logOut)
  expect(logout).toHaveBeenCalledOnce()
})

it('checks when the connection returns and stops retrying after leaving the screen', () => {
  const view = renderWithIntl(<LoginPage />)
  fireEvent(window, new Event('online'))
  expect(checkDesktopAccount).toHaveBeenCalledOnce()
  view.unmount()
  fireEvent(window, new Event('online'))
  act(() => { vi.advanceTimersByTime(15_000) })
  expect(checkDesktopAccount).toHaveBeenCalledOnce()
})
