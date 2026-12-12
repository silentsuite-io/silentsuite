import { act, fireEvent, render, screen } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import en from '@/messages/en.json'

const mocks = vi.hoisted(() => ({
  disableMfa: vi.fn(),
  startMfaEnrollment: vi.fn(),
  confirmMfaEnrollment: vi.fn(),
}))
vi.mock('@/app/lib/mfa', async (importOriginal) => ({ ...await importOriginal<typeof import('@/app/lib/mfa')>(), ...mocks }))
vi.mock('@/app/stores/use-etebase-store', () => {
  const state = { account: { serverUrl: 'https://server.test', authToken: 'tok' } }
  return { useEtebaseStore: Object.assign((selector: (s: typeof state) => unknown) => selector(state), { getState: () => state }) }
})

import { TwoFactorSection } from '../two-factor-section'
import type { MfaStatus } from '@/app/lib/mfa'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}

function renderCard(status: MfaStatus) {
  const reload = vi.fn()
  render(<NextIntlClientProvider locale="en" messages={en}><TwoFactorSection status={status} reload={reload} /></NextIntlClientProvider>)
  return reload
}

const ON: MfaStatus = { enabled: true, methods: ['totp', 'recovery'], recoveryCodesRemaining: 7, enrollmentAvailable: false }
const OFF: MfaStatus = { enabled: false, methods: [], recoveryCodesRemaining: 0, enrollmentAvailable: true }

beforeEach(() => {
  for (const fn of Object.values(mocks)) fn.mockReset()
  localStorage.clear()
})

describe('TwoFactorSection', () => {
  it('keeps Cancel disabled while Turn off is being confirmed', async () => {
    const answer = deferred<{ ok: true }>()
    mocks.disableMfa.mockReturnValueOnce(answer.promise)
    const reload = renderCard(ON)
    fireEvent.click(screen.getByRole('button', { name: 'Turn off' }))
    fireEvent.change(screen.getByLabelText(/6-digit code/), { target: { value: '123456' } })
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
    await act(async () => { answer.resolve({ ok: true }) })
    expect(reload).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument()
  })

  it('drops an expired setup and offers Turn on again', async () => {
    localStorage.setItem('silentsuite-experimental-2fa-v1', 'on')
    mocks.startMfaEnrollment.mockResolvedValue({ ok: true, enrollment: { secret: 'JBSWY3DPEHPK3PXP', provisioningUri: 'otpauth://totp/x?secret=JBSWY3DPEHPK3PXP', enrollmentToken: 'e1' } })
    mocks.confirmMfaEnrollment.mockResolvedValueOnce({ ok: false, error: { kind: 'enroll-expired' } })
    renderCard(OFF)
    fireEvent.click(await screen.findByRole('button', { name: 'Turn on' }))
    expect(await screen.findByText('JBSW Y3DP EHPK 3PXP')).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText(/6-digit code/), { target: { value: '123456' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Continue' })) })
    expect(screen.getByText('This setup took too long. Start again.')).toBeInTheDocument()
    expect(screen.queryByText('JBSW Y3DP EHPK 3PXP')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Turn on' })).toBeEnabled()
  })
})
