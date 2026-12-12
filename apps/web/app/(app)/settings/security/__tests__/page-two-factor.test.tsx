import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, screen } from '@testing-library/react'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import type { MfaStatus } from '@/app/lib/mfa'

const mocks = vi.hoisted(() => {
  const user = { id: 'user-1', email: 'internal-qa@example.test', rememberDevice: false }
  const authStore = Object.assign(
    (selector?: (state: any) => unknown) => (selector ? selector({ user }) : { user }),
    { getState: () => ({ user }) },
  )
  const etebaseState = {
    accountFingerprint: 'fp',
    account: { serverUrl: 'https://server.silentsuite.io', authToken: 'tok', user: { username: 'internal-qa@example.test' } },
  }
  const etebaseStore = Object.assign(
    (selector: (state: typeof etebaseState) => unknown) => selector(etebaseState),
    { getState: () => etebaseState },
  )
  return { authStore, etebaseStore, fetchMfaStatus: vi.fn(), changePassword: vi.fn() }
})

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('@/app/stores/use-auth-store', () => ({ useAuthStore: mocks.authStore }))
vi.mock('@/app/stores/use-etebase-store', () => ({ useEtebaseStore: mocks.etebaseStore }))
vi.mock('@/app/lib/self-hosted', () => ({ isSelfHosted: false, isCustomServer: () => false }))
vi.mock('@/app/lib/config', () => ({ BILLING_API_URL: 'https://api.silentsuite.io', ETEBASE_SERVER_URL: 'https://server.silentsuite.io' }))
vi.mock('@/app/lib/secure-storage', () => ({ secureSet: vi.fn(async () => {}), secureRemoveIfEqual: vi.fn(async () => {}) }))
vi.mock('@/app/lib/mfa', async (importOriginal) => ({ ...await importOriginal<typeof import('@/app/lib/mfa')>(), fetchMfaStatus: mocks.fetchMfaStatus }))
vi.mock('@silentsuite/core', () => ({
  // With 2FA on, the password check stops at mfa_required: the password is right.
  logIn: vi.fn(async () => { throw new Error('mfa_required') }),
  isMfaRequiredError: () => true,
  logout: vi.fn(),
  changePassword: mocks.changePassword,
  saveSession: vi.fn(async () => 'session'),
}))

import SecurityPage from '../page'

const status = (left: number): MfaStatus => ({ enabled: true, methods: ['totp', 'recovery'], recoveryCodesRemaining: left, enrollmentAvailable: false })

async function changePasswordWithRecoveryCode() {
  fireEvent.click(screen.getByRole('button', { name: 'Use a recovery code' }))
  fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'OldPassw0rd' } })
  fireEvent.change(screen.getByLabelText('New password'), { target: { value: 'NewPassw0rd' } })
  fireEvent.change(screen.getByLabelText('Confirm new password'), { target: { value: 'NewPassw0rd' } })
  fireEvent.change(screen.getByLabelText('2FA code'), { target: { value: 'AAAA-BBBB-CCCC-DDDD' } })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Update password' })) })
}

describe('SecurityPage with 2FA on', () => {
  beforeEach(() => {
    mocks.fetchMfaStatus.mockReset()
    mocks.changePassword.mockReset().mockResolvedValue(undefined)
    localStorage.clear()
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })))
  })

  it('refreshes the card after a password change uses a recovery code: 3 -> 2 shows the low-codes warning', async () => {
    mocks.fetchMfaStatus.mockResolvedValueOnce(status(3)).mockResolvedValueOnce(status(2))
    renderWithIntl(<SecurityPage />)
    expect(await screen.findByText('Recovery codes left: 3')).toBeInTheDocument()
    expect(screen.queryByText(/Only \d recovery codes left/)).not.toBeInTheDocument()
    await changePasswordWithRecoveryCode()
    expect(mocks.changePassword).toHaveBeenCalledWith(expect.anything(), 'NewPassw0rd', { method: 'recovery', code: 'AAAA-BBBB-CCCC-DDDD' })
    expect(await screen.findByText('Recovery codes left: 2')).toBeInTheDocument()
    expect(screen.getByText('Only 2 recovery codes left. Create new ones.')).toBeInTheDocument()
  })

  it('1 -> 0: the count refreshes and the code field goes back to the app code', async () => {
    mocks.fetchMfaStatus.mockResolvedValueOnce(status(1)).mockResolvedValueOnce(status(0))
    renderWithIntl(<SecurityPage />)
    expect(await screen.findByText('Recovery codes left: 1')).toBeInTheDocument()
    await changePasswordWithRecoveryCode()
    expect(await screen.findByText('Recovery codes left: 0')).toBeInTheDocument()
    expect(screen.getByLabelText('2FA code')).toHaveAttribute('placeholder', '000000')
    expect(screen.queryByRole('button', { name: 'Use a recovery code' })).not.toBeInTheDocument()
  })

  it('with the status unknown, keeps the methods the server listed across retries', async () => {
    const mfaError = (code: string, methods?: string[]) => Object.assign(new Error(code), { status: 401, content: { code, methods } })
    mocks.fetchMfaStatus.mockResolvedValue(null)
    mocks.changePassword
      .mockRejectedValueOnce(mfaError('mfa_required', ['totp']))
      .mockRejectedValueOnce(mfaError('mfa_invalid_code'))
    renderWithIntl(<SecurityPage />)
    fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'OldPassw0rd' } })
    fireEvent.change(screen.getByLabelText('New password'), { target: { value: 'NewPassw0rd' } })
    fireEvent.change(screen.getByLabelText('Confirm new password'), { target: { value: 'NewPassw0rd' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Update password' })) })
    fireEvent.change(await screen.findByLabelText('2FA code'), { target: { value: '123456' } })
    expect(screen.queryByRole('button', { name: 'Use a recovery code' })).not.toBeInTheDocument()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Update password' })) })
    expect(await screen.findByText("That code didn't work. Try again.")).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Use a recovery code' })).not.toBeInTheDocument()
  })
})
