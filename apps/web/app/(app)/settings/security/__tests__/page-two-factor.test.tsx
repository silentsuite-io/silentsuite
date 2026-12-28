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
  return {
    authStore, etebaseStore, platform: { isIOSStore: false },
    startMfaEnrollment: vi.fn(), confirmMfaEnrollment: vi.fn(),
    fetchMfaStatus: vi.fn(), changePassword: vi.fn(),
  }
})

const ownServer = vi.hoisted(() => ({ active: false }))
const android = vi.hoisted(() => ({ request: vi.fn(async () => ({})), close: vi.fn() }))
vi.mock('@/app/lib/android-settings-channel', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/app/lib/android-settings-channel')>(),
  connectAndroidSettings: () => (ownServer.active ? android : null),
}))
vi.mock('@/app/lib/android-server-transport', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/app/lib/android-server-transport')>(),
  isAndroidOwnServer: () => ownServer.active,
}))
vi.mock('@/app/lib/ios-store', () => mocks.platform)
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('@/app/stores/use-auth-store', () => ({ useAuthStore: mocks.authStore }))
vi.mock('@/app/stores/use-etebase-store', () => ({ useEtebaseStore: mocks.etebaseStore }))
vi.mock('@/app/lib/self-hosted', () => ({ isSelfHosted: false, isCustomServer: () => false }))
vi.mock('@/app/lib/config', () => ({ BILLING_API_URL: 'https://api.silentsuite.io', ETEBASE_SERVER_URL: 'https://server.silentsuite.io' }))
vi.mock('@/app/lib/secure-storage', () => ({ secureSet: vi.fn(async () => {}), secureRemoveIfEqual: vi.fn(async () => {}) }))
vi.mock('@/app/lib/mfa', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/app/lib/mfa')>(),
  fetchMfaStatus: mocks.fetchMfaStatus,
  startMfaEnrollment: mocks.startMfaEnrollment,
  confirmMfaEnrollment: mocks.confirmMfaEnrollment,
}))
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

describe('SecurityPage two-factor authentication', () => {
  beforeEach(() => {
    mocks.platform.isIOSStore = false
    mocks.etebaseStore.getState().accountFingerprint = 'fp'
    mocks.startMfaEnrollment.mockReset()
    mocks.confirmMfaEnrollment.mockReset()
    mocks.fetchMfaStatus.mockReset()
    mocks.changePassword.mockReset().mockResolvedValue(undefined)
    localStorage.clear()
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })))
  })

  it('leaves the password change to Android where it holds the session of the user\'s own server', async () => {
    ownServer.active = true
    mocks.fetchMfaStatus.mockResolvedValue({ status: 'unavailable' })
    try {
      renderWithIntl(<SecurityPage />)
      expect(screen.queryByRole('button', { name: 'Update password' })).not.toBeInTheDocument()
      expect(screen.queryByLabelText('Current password')).not.toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Change password' }))
      expect(android.request).toHaveBeenCalledWith({ operation: 'openPasswordChange', args: {} })
      android.request.mockRejectedValueOnce(new Error('unavailable'))
      fireEvent.click(screen.getByRole('button', { name: 'Change password' }))
      expect(await screen.findByRole('alert')).toHaveTextContent('Something went wrong')
      expect(android.close).toHaveBeenCalledTimes(2)
    } finally {
      ownServer.active = false
    }
  })

  it('skips the status request on iOS', () => {
    mocks.platform.isIOSStore = true
    renderWithIntl(<SecurityPage />)
    expect(mocks.fetchMfaStatus).not.toHaveBeenCalled()
  })

  it.each(['setup', 'codes', 'management'])('clears %s before the next account loads', async (view) => {
    const off = { ...status(0), enabled: false, methods: [], enrollmentAvailable: true }
    mocks.fetchMfaStatus.mockResolvedValueOnce(view === 'management' ? status(3) : off)
    mocks.startMfaEnrollment.mockResolvedValueOnce({ ok: true, enrollment: {
      secret: 'JBSWY3DPEHPK3PXP', provisioningUri: 'otpauth://totp/test', enrollmentToken: 'test',
    } })
    mocks.confirmMfaEnrollment.mockResolvedValueOnce({ ok: true, codes: ['AAAA-BBBB'] })
    const { rerender, container } = renderWithIntl(<SecurityPage />)
    if (view !== 'management') {
      fireEvent.click(await screen.findByRole('button', { name: 'Turn on' }))
      const field = await screen.findByLabelText(/6-digit code/)
      expect(screen.getByText('JBSW Y3DP EHPK 3PXP')).toBeVisible()
      expect(container.querySelector('section[aria-label="Two-factor authentication"] svg')).toBeInTheDocument()
      if (view === 'codes') {
        mocks.fetchMfaStatus.mockResolvedValueOnce(status(3)).mockResolvedValueOnce(null)
        fireEvent.change(field, { target: { value: '123456' } })
        fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
        expect(await screen.findByText('AAAA-BBBB')).toBeVisible()
        await screen.findByRole('button', { name: 'Use a recovery code' })
        await changePasswordWithRecoveryCode()
        expect(mocks.fetchMfaStatus).toHaveBeenCalledTimes(3)
        expect(screen.getByText('AAAA-BBBB')).toBeVisible()
      }
    } else {
      expect(await screen.findByText('Recovery codes left: 3')).toBeVisible()
    }
    mocks.fetchMfaStatus.mockReturnValueOnce(new Promise(() => {}))
    mocks.etebaseStore.getState().accountFingerprint = 'account-b'
    rerender(<SecurityPage />)
    expect(screen.queryByText('AAAA-BBBB')).not.toBeInTheDocument()
    expect(screen.queryByText('JBSW Y3DP EHPK 3PXP')).not.toBeInTheDocument()
    expect(container.querySelector('section[aria-label="Two-factor authentication"] svg')).not.toBeInTheDocument()
    expect(screen.queryByLabelText(/6-digit code/)).not.toBeInTheDocument()
    expect(screen.queryByText('On')).not.toBeInTheDocument()
    expect(screen.queryByText(/Recovery codes left/)).not.toBeInTheDocument()
    expect(screen.queryByLabelText('2FA code')).not.toBeInTheDocument()
  })

  it('shares one status request and refreshes the count after recovery', async () => {
    mocks.fetchMfaStatus.mockResolvedValueOnce(status(3)).mockResolvedValueOnce(status(2))
    renderWithIntl(<SecurityPage />)
    await screen.findByRole('button', { name: 'Use a recovery code' })
    expect(screen.getByRole('button', { name: 'Turn off' })).toBeEnabled()
    expect(mocks.fetchMfaStatus).toHaveBeenCalledTimes(1)
    await changePasswordWithRecoveryCode()
    expect(mocks.changePassword).toHaveBeenCalledWith(expect.anything(), 'NewPassw0rd', { method: 'recovery', code: 'AAAA-BBBB-CCCC-DDDD' })
    expect(mocks.fetchMfaStatus).toHaveBeenCalledTimes(2)
    expect(screen.getByText('Recovery codes left: 2')).toBeVisible()
  })

  it('1 -> 0: the code field goes back to the app code', async () => {
    mocks.fetchMfaStatus.mockResolvedValueOnce(status(1)).mockResolvedValueOnce(status(0))
    renderWithIntl(<SecurityPage />)
    await screen.findByRole('button', { name: 'Use a recovery code' })
    await changePasswordWithRecoveryCode()
    expect(screen.getByLabelText('2FA code')).toHaveAttribute('placeholder', '000000')
    expect(screen.queryByRole('button', { name: 'Use a recovery code' })).not.toBeInTheDocument()
  })

  it('with the status unknown, keeps the methods the server listed across retries', async () => {
    const mfaError = (code: string, methods?: string[]) => Object.assign(new Error(code), { status: 401, content: { code, methods } })
    mocks.fetchMfaStatus.mockResolvedValue(null)
    mocks.changePassword
      .mockRejectedValueOnce(mfaError('mfa_required', ['totp']))
      .mockRejectedValueOnce(mfaError('mfa_invalid_code'))
    await act(async () => { renderWithIntl(<SecurityPage />) })
    expect(screen.queryByText('Two-factor authentication')).not.toBeInTheDocument()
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
