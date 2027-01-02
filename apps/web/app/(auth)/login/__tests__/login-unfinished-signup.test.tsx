import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import messages from '@/messages/en.json'
import LoginPage from '../page'

const UNFINISHED = "Your signup isn't finished, so there's no active account for this email yet. Continue signup to choose how to pay."
const bundles = vi.hoisted(() => ({ android: false, desktop: false }))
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
vi.mock('@/app/lib/android-bundle', () => ({
  get isAndroidBundle() { return bundles.android },
  androidBoundAccount: () => null,
  androidLoginEmail: (account: string) => account,
  isLoginAllowedForAndroidAccount: () => true,
}))
vi.mock('@/app/lib/desktop-bundle', async importOriginal => ({
  ...await importOriginal<typeof import('@/app/lib/desktop-bundle')>(),
  get isDesktopBundle() { return bundles.desktop },
}))

beforeEach(() => {
  bundles.android = false
  bundles.desktop = false
  authState.error = null
  authState.signupUnfinished = false
  authState.desktopAuthIssue = null
  authState.checkDesktopAccount.mockClear()
})

it('keeps the first blur quiet and validates an empty login on submit', async () => {
  renderWithIntl(<LoginPage />)
  const email = screen.getByLabelText(messages.Login.email)
  fireEvent.blur(email)
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.getByRole('link', { name: 'Forgot password?' })).toHaveAttribute(
    'href', 'https://docs.silentsuite.io/user-guide/faq#can-i-reset-my-password',
  )
  fireEvent.submit(email.closest('form')!)
  expect(await screen.findByText(messages.Login.invalidEmail)).toBeVisible()
})

describe('login for an unfinished paid signup', () => {
  it('shows a plain /signup "Continue signup" link with no email in it', () => {
    authState.error = UNFINISHED
    authState.signupUnfinished = true
    renderWithIntl(<LoginPage />)
    expect(screen.getByRole('alert')).toHaveTextContent(UNFINISHED)
    expect(screen.getByRole('link', { name: 'Continue signup' })).toHaveAttribute('href', '/signup')
  })

  it('hides the link in the Android bundle, where signup links are hidden', () => {
    bundles.android = true
    authState.error = UNFINISHED
    authState.signupUnfinished = true
    renderWithIntl(<LoginPage />)
    expect(screen.getByRole('alert')).toHaveTextContent(UNFINISHED)
    expect(screen.queryByRole('link', { name: 'Continue signup' })).not.toBeInTheDocument()
  })

  it.each([
    'This account needs a manual check before it can open. Email support@silentsuite.io.',
    'Account not fully set up. Please complete signup first.',
  ])('shows no signup link for "%s"', (error) => {
    authState.error = error
    renderWithIntl(<LoginPage />)
    expect(screen.getByRole('alert')).toHaveTextContent(error)
    expect(screen.queryByRole('link', { name: 'Continue signup' })).not.toBeInTheDocument()
  })

  it('offers the desktop browser handoff and a subscription recheck', () => {
    bundles.desktop = true
    authState.desktopAuthIssue = 'unfinished'
    render(
      <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
        <LoginPage />
      </NextIntlClientProvider>,
    )
    expect(screen.getByRole('alert')).toHaveTextContent("Your account isn't finished")
    expect(screen.getByRole('link', { name: 'Finish in browser' }))
      .toHaveAttribute('href', 'https://app.silentsuite.io/signup/')
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    expect(authState.checkDesktopAccount).toHaveBeenCalledOnce()
  })
})
