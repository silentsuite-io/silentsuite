import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, within } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import messages from '@/messages/en.json'
import { useKeptChangesStore } from '@/app/lib/kept-changes'
import LoginPage from '../page'

const authState = {
  login: vi.fn(async () => {}),
  clearError: vi.fn(),
  isLoading: false,
  error: null as string | null,
  isAuthenticated: false,
}

vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: vi.fn() }), useSearchParams: () => new URLSearchParams() }))
vi.mock('@/app/stores/use-auth-store', () => ({
  AUTH_REFRESH_RETRY_MESSAGE: 'restore-retry',
  useAuthStore: Object.assign((selector?: (s: typeof authState) => unknown) =>
    selector ? selector(authState) : authState, { getState: () => authState }),
}))
// The notice reads IndexedDB when it mounts; the summary here is set directly.
vi.mock('@/app/lib/kept-changes', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/app/lib/kept-changes')>(),
  refreshKeptChanges: vi.fn(async () => {}),
}))

afterEach(() => {
  cleanup()
  useKeptChangesStore.setState({ summary: null, unreadable: null, notKept: null })
})

describe('sign-in page with a change kept (#1267)', () => {
  it('shows the notice in the form and leaves the focus in the email field', async () => {
    useKeptChangesStore.setState({ summary: { count: 1, keptUntil: Date.UTC(2027, 0, 6, 12), ids: ['kept-1'] } })
    render(
      <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
        <LoginPage />
      </NextIntlClientProvider>,
    )

    // The notice goes in about a second after the page; until then an unseen copy keeps its place.
    const notice = await within(screen.getByTestId('kept-changes-live')).findByTestId('kept-changes-notice', {}, { timeout: 3000 })
    expect(screen.queryByTestId('kept-changes-place')).toBeNull()
    const email = screen.getByLabelText('Email address')
    expect(email).toHaveFocus()
    expect(email.closest('form')).toContainElement(notice)
  })
})
