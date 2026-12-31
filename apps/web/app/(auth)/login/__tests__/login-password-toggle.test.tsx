import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import messages from '../../../../messages/en.json'
import LoginPage from '../page'

const login = vi.fn(async () => {})
const replace = vi.fn()

vi.mock('next-intl', () => ({
  useLocale: () => 'en',
  useTranslations: (namespace: string) => (key: string) => {
    const table = (messages as Record<string, Record<string, string>>)[namespace] ?? {}
    return table[key] ?? key
  },
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace }),
  useSearchParams: () => new URLSearchParams(),
}))

vi.mock('@/app/stores/use-auth-store', () => ({
  AUTH_REFRESH_RETRY_MESSAGE: 'retry',
  useAuthStore: Object.assign(
    () => ({
      login,
      unlockEtebaseSession: vi.fn(),
      restoreSession: vi.fn(),
      fetchSubscription: vi.fn(),
      isLoading: false,
      error: null,
      clearError: vi.fn(),
      isAuthenticated: false,
      signupUnfinished: false,
      desktopAuthIssue: null,
    }),
    { getState: () => ({ error: null, isAuthenticated: false, signInCancelled: false, desktopAuthIssue: null }) },
  ),
}))

vi.mock('@/app/components/KeptChangesNotice', () => ({ KeptChangesNotice: () => null }))

describe('LoginPage password visibility toggle', () => {
  beforeEach(() => {
    login.mockClear()
    replace.mockClear()
  })

  it('hides the password by default, toggles visibility with accessible attributes, and never submits the form', () => {
    render(<LoginPage />)

    const input = screen.getByLabelText('Password') as HTMLInputElement
    const toggle = screen.getByRole('button', { name: 'Show password' })

    expect(input.type).toBe('password')
    expect(input.getAttribute('autocomplete')).toBe('current-password')
    expect(toggle.getAttribute('type')).toBe('button')
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    expect(toggle.getAttribute('aria-controls')).toBe('password')
    expect(toggle.className).toContain('w-12')
    expect(toggle.className).toContain('focus-visible:ring-2')

    fireEvent.change(screen.getByLabelText('Email address'), { target: { value: 'test@example.invalid' } })
    fireEvent.change(input, { target: { value: 'ExamplePass123!' } })

    fireEvent.click(toggle)
    expect(input.type).toBe('text')
    expect(input.value).toBe('ExamplePass123!')
    expect(toggle.getAttribute('aria-label')).toBe('Hide password')
    expect(toggle.getAttribute('aria-pressed')).toBe('true')
    expect(login).not.toHaveBeenCalled()

    fireEvent.click(toggle)
    expect(input.type).toBe('password')
    expect(input.value).toBe('ExamplePass123!')
    expect(toggle.getAttribute('aria-label')).toBe('Show password')
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    expect(login).not.toHaveBeenCalled()
  })
})
