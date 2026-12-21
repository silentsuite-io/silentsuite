import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import en from '@/messages/en.json'

const platform = vi.hoisted(() => ({ isAndroidBundle: false }))
vi.mock('@/app/lib/android-bundle', () => platform)

const mocks = vi.hoisted(() => ({
  disableMfa: vi.fn(),
  startMfaEnrollment: vi.fn(),
  confirmMfaEnrollment: vi.fn(),
  regenerateRecoveryCodes: vi.fn(),
  fetchMfaStatus: vi.fn(),
}))
vi.mock('@/app/lib/mfa', async (importOriginal) => ({ ...await importOriginal<typeof import('@/app/lib/mfa')>(), ...mocks }))
vi.mock('@/app/stores/use-etebase-store', () => {
  const state = { account: { serverUrl: 'https://server.test', authToken: 'tok' } }
  return { useEtebaseStore: Object.assign((selector: (s: typeof state) => unknown) => selector(state), { getState: () => state }) }
})

import { SecurityKeysExperiment } from '../security-keys-section'
import { TwoFactorSection, useMfaStatus } from '../two-factor-section'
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

function LiveCard() {
  const mfa = useMfaStatus()
  return <TwoFactorSection {...mfa} />
}

function renderLive() {
  render(<NextIntlClientProvider locale="en" messages={en}><LiveCard /></NextIntlClientProvider>)
}

const ON: MfaStatus = { enabled: true, methods: ['totp', 'recovery'], recoveryCodesRemaining: 7, enrollmentAvailable: false }
const OFF: MfaStatus = { enabled: false, methods: [], recoveryCodesRemaining: 0, enrollmentAvailable: true }

beforeEach(() => {
  for (const fn of Object.values(mocks)) fn.mockReset()
  platform.isAndroidBundle = false
  localStorage.clear()
})

describe('TwoFactorSection', () => {
  it.each([null, 'on'])('offers setup without changing the old preference (%s)', (value) => {
    const key = 'silentsuite-experimental-2fa-v1'
    if (value) localStorage.setItem(key, value)
    renderCard(OFF)
    expect(screen.queryByRole('switch')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Turn on' })).toBeEnabled()
    expect(localStorage.getItem(key)).toBe(value)
    expect(mocks.startMfaEnrollment).not.toHaveBeenCalled()
  })

  it.each([false, true])('hides unavailable enrollment (Android %s)', (android) => {
    platform.isAndroidBundle = android
    renderCard({ ...OFF, enrollmentAvailable: false })
    expect(screen.queryByRole('region')).not.toBeInTheDocument()
    expect(screen.queryByText(en.TwoFactor.androidHint)).not.toBeInTheDocument()
  })

  it('directs Android users to Security on the web', () => {
    platform.isAndroidBundle = true
    renderCard(OFF)
    expect(screen.getByText(/Settings → Security/)).toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

  it('keeps enrolled Android accounts read-only', () => {
    platform.isAndroidBundle = true
    renderCard(ON)
    expect(screen.getByText('Recovery codes left: 7')).toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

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

  describe('when the answer to a change is lost', () => {
    const LOST = { ok: false, error: { kind: 'unavailable' } }
    const ENROLLMENT = { secret: 'JBSWY3DPEHPK3PXP', provisioningUri: 'otpauth://totp/x?secret=JBSWY3DPEHPK3PXP', enrollmentToken: 'e1' }

    async function confirmStepUp(button: 'Turn off' | 'New recovery codes') {
      fireEvent.click(await screen.findByRole('button', { name: button }))
      fireEvent.change(screen.getByLabelText(/6-digit code/), { target: { value: '123456' } })
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Confirm' })) })
    }

    async function confirmSetup() {
      mocks.startMfaEnrollment.mockResolvedValue({ ok: true, enrollment: ENROLLMENT })
      mocks.confirmMfaEnrollment.mockResolvedValueOnce(LOST)
      fireEvent.click(await screen.findByRole('button', { name: 'Turn on' }))
      fireEvent.change(await screen.findByLabelText(/6-digit code/), { target: { value: '123456' } })
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Continue' })) })
    }

    function expectNeitherOnNorCount() {
      expect(screen.queryByText('On')).not.toBeInTheDocument()
      expect(screen.queryByText(/Recovery codes left/)).not.toBeInTheDocument()
    }

    it('hides the old count after Done until the new status arrives', async () => {
      const reread = deferred<MfaStatus | null>()
      mocks.fetchMfaStatus.mockResolvedValueOnce(ON).mockReturnValueOnce(reread.promise)
      mocks.regenerateRecoveryCodes.mockResolvedValueOnce({ ok: true, codes: ['AAAA-BBBB'] })
      renderLive()
      await confirmStepUp('New recovery codes')
      fireEvent.click(screen.getByLabelText(/saved my recovery codes/))
      fireEvent.click(screen.getByRole('button', { name: 'Done' }))
      expect(screen.getByRole('status')).toHaveTextContent('Checking two-factor status')
      expectNeitherOnNorCount()
      await act(async () => { reread.resolve({ ...ON, recoveryCodesRemaining: 10 }) })
      expect(screen.getByText('Recovery codes left: 10')).toBeInTheDocument()
    })

    it('Turn off committed: shows Off from the server, not On and the old count', async () => {
      const reread = deferred<MfaStatus | null>()
      mocks.fetchMfaStatus.mockResolvedValueOnce(ON).mockReturnValueOnce(reread.promise)
      mocks.disableMfa.mockResolvedValueOnce(LOST)
      renderLive()
      expect(await screen.findByText('Recovery codes left: 7')).toBeInTheDocument()
      await confirmStepUp('Turn off')
      expect(screen.getByRole('status')).toHaveTextContent('Checking two-factor status')
      expectNeitherOnNorCount()
      await act(async () => { reread.resolve(OFF) })
      expect(screen.getByRole('button', { name: 'Turn on' })).toBeInTheDocument()
      expectNeitherOnNorCount()
    })

    it('Turn off, status unreachable: a neutral state with Try again, never On', async () => {
      mocks.fetchMfaStatus.mockResolvedValueOnce(ON).mockResolvedValueOnce(null).mockResolvedValueOnce(OFF)
      mocks.disableMfa.mockResolvedValueOnce(LOST)
      renderLive()
      await confirmStepUp('Turn off')
      expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't check two-factor status.")
      expectNeitherOnNorCount()
      expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument()
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })) })
      expect(screen.getByRole('button', { name: 'Turn on' })).toBeEnabled()
    })

    it('New codes committed: warns that the old codes may be replaced and offers new ones', async () => {
      mocks.fetchMfaStatus.mockResolvedValueOnce(ON).mockResolvedValue({ ...ON, recoveryCodesRemaining: 10 })
      mocks.regenerateRecoveryCodes.mockResolvedValueOnce(LOST)
      renderLive()
      await confirmStepUp('New recovery codes')
      expect(await screen.findByRole('alert')).toHaveTextContent('New recovery codes may have replaced your old ones.')
      expect(screen.queryByText(/Recovery codes left/)).not.toBeInTheDocument()
      expect(screen.getByText('On')).toBeInTheDocument()
      mocks.regenerateRecoveryCodes.mockResolvedValueOnce({ ok: true, codes: ['AAAA-BBBB'] })
      await confirmStepUp('New recovery codes')
      expect(screen.getByText('AAAA-BBBB')).toBeInTheDocument()
    })

    it('New codes, status unreachable: no count, Try again, then the warning', async () => {
      mocks.fetchMfaStatus.mockResolvedValueOnce(ON).mockResolvedValueOnce(null).mockResolvedValueOnce({ ...ON, recoveryCodesRemaining: 10 })
      mocks.regenerateRecoveryCodes.mockResolvedValueOnce(LOST)
      renderLive()
      await confirmStepUp('New recovery codes')
      expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't check two-factor status.")
      expectNeitherOnNorCount()
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })) })
      expect(screen.getByRole('alert')).toHaveTextContent('New recovery codes may have replaced your old ones.')
    })

    it('setup confirmed: drops the stale setup, shows On and says the codes were not shown', async () => {
      mocks.fetchMfaStatus.mockResolvedValueOnce(OFF).mockResolvedValueOnce({ ...ON, recoveryCodesRemaining: 10 })
      renderLive()
      await confirmSetup()
      expect(await screen.findByText('On')).toBeInTheDocument()
      expect(screen.queryByText('JBSW Y3DP EHPK 3PXP')).not.toBeInTheDocument()
      expect(screen.getByRole('alert')).toHaveTextContent('Recovery codes may have been created without being shown.')
      expect(screen.getByRole('button', { name: 'New recovery codes' })).toBeInTheDocument()
    })

    it('setup confirm, status unreachable: no stale setup and no On', async () => {
      mocks.fetchMfaStatus.mockResolvedValueOnce(OFF).mockResolvedValueOnce(null)
      renderLive()
      await confirmSetup()
      expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't check two-factor status.")
      expect(screen.queryByText('JBSW Y3DP EHPK 3PXP')).not.toBeInTheDocument()
      expectNeitherOnNorCount()
      expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument()
    })
  })
})

const sign = vi.hoisted(() => vi.fn())
vi.mock('@silentsuite/core', () => ({
  signMfaAction: sign,
  encodeMfaRequest: JSON.stringify, encodeLoginEmailChangeRequest: JSON.stringify, decodeMfaResponse: (body: Uint8Array) => JSON.parse(new TextDecoder().decode(body)),
}))
vi.mock('@/app/lib/session-renewal', () => ({
  fetchWithSessionRenewal: (account: { authToken: string }, send: (token: string) => unknown) => send(account.authToken),
}))

describe('security keys', () => {
  const create = vi.fn()
  const key = { keyId: 7, name: '<backup>', createdAt: '2026-01-01', lastUsedAt: null, usable: true }
  const status = (count = 1) => new Response(JSON.stringify({
    canRegister: count < 5, keys: Array.from({ length: count }, (_, keyId) => ({ ...key, keyId: keyId + 7 })),
  }))
  const fetch = vi.fn()
  beforeEach(() => {
    vi.stubGlobal('isSecureContext', true)
    vi.stubGlobal('PublicKeyCredential', class {})
    vi.stubGlobal('navigator', { credentials: { create: create.mockReset(), get: vi.fn() } })
    fetch.mockReset()
    const nativeFetch = globalThis.fetch
    vi.stubGlobal('fetch', (url: string, init?: RequestInit) => url.startsWith('data:') ? nativeFetch(url, init) : fetch(url, init))
    localStorage.setItem('silentsuite-experimental-security-keys-v1', 'on')
    sign.mockReset().mockResolvedValue({ response: 'proof', signature: 'signed' })
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('warns before removing the last key, signs the target only after confirmation and refreshes', async () => {
    fetch.mockResolvedValueOnce(status()).mockResolvedValueOnce(new Response(null, { status: 204 })).mockResolvedValueOnce(status(0))
    const reload = renderCard(ON)
    fireEvent.click(await screen.findByText('Remove'))
    expect(screen.getByText(/signs out all other devices/)).toBeInTheDocument()
    fireEvent.click(screen.getByText('Cancel'))
    expect(fetch).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByText('Remove'))
    fireEvent.change(screen.getByLabelText(/6-digit code/), { target: { value: '123456' } })
    fireEvent.click(screen.getByText('Confirm'))
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(3))
    expect(sign).toHaveBeenCalledWith(expect.anything(), 'mfaWebauthnRemove', { method: 'totp', code: '123456' }, 7)
    expect(fetch.mock.calls[1][0]).toMatch(/webauthn\/remove\/$/)
    expect(screen.queryByText('<backup>')).toBeNull()
    expect(reload).toHaveBeenCalled()
  })

  it('requires a separate touch after signed begin and refreshes the recovery count even on cancellation', async () => {
    fetch.mockResolvedValueOnce(status(0)).mockResolvedValueOnce(new Response(JSON.stringify({ publicKey: {
      challenge: 'AQ', rp: { id: location.hostname }, user: { id: 'Ag' }, pubKeyCredParams: [],
    } })))
    const reload = renderCard(ON)
    fireEvent.click(await screen.findByText('Add security key'))
    fireEvent.change(screen.getByLabelText('Key name'), { target: { value: 'Travel' } })
    fireEvent.click(screen.getByText('Use a recovery code'))
    fireEvent.change(screen.getByLabelText(/Enter one of your recovery/), { target: { value: 'BACKUP' } })
    fireEvent.click(screen.getByText('Continue'))
    const touch = await screen.findByText('Touch your security key')
    expect(create).not.toHaveBeenCalled()
    expect(sign).toHaveBeenCalledWith(expect.anything(), 'mfaWebauthnRegister', { method: 'recovery', code: 'BACKUP' })
    expect(reload).toHaveBeenCalled()
    fireEvent.click(touch)
    fireEvent.click(screen.getByText('Cancel'))
    expect(create.mock.calls[0][0].signal.aborted).toBe(true)
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('allows removal but no more additions at five keys', async () => {
    fetch.mockResolvedValueOnce(status(5))
    renderCard(ON)
    expect(await screen.findAllByText('Remove')).toHaveLength(5)
    expect(screen.queryByText('Add security key')).toBeNull()
  })

  it('starts off even with the legacy switch and stores only the independent browser preference', async () => {
    localStorage.clear()
    localStorage.setItem('silentsuite-experimental-2fa-v1', 'on')
    fetch.mockResolvedValueOnce(status(0))
    render(<NextIntlClientProvider locale="en" messages={en}><SecurityKeysExperiment /></NextIntlClientProvider>)
    const toggle = await screen.findByRole('switch', { name: 'Security keys' })
    expect(toggle).not.toBeChecked()
    fireEvent.click(toggle)
    expect(localStorage.getItem('silentsuite-experimental-security-keys-v1')).toBe('on')
    expect(localStorage.getItem('silentsuite-experimental-2fa-v1')).toBe('on')
    expect(fetch).toHaveBeenCalledTimes(1)
    fireEvent.click(toggle)
    expect(toggle).not.toBeChecked()
  })

  it.each([204, 503])('finishes with a trimmed name and filtered transports, then rechecks status (%i)', async code => {
    fetch.mockResolvedValueOnce(status(0)).mockResolvedValueOnce(new Response(JSON.stringify({ publicKey: {
      challenge: 'AQ', rp: { id: location.hostname }, user: { id: 'Ag' }, pubKeyCredParams: [],
    } }))).mockResolvedValueOnce(new Response(null, { status: code })).mockResolvedValueOnce(status(code === 204 ? 1 : 0))
    const bytes = Uint8Array.of(251, 255).buffer
    create.mockResolvedValueOnce({ type: 'public-key', rawId: bytes, id: '-_8', response: {
      clientDataJSON: bytes, attestationObject: bytes, getTransports: () => ['usb', 'unknown'],
    } })
    renderCard(ON)
    fireEvent.click(await screen.findByText('Add security key'))
    fireEvent.change(screen.getByLabelText('Key name'), { target: { value: ' Travel ' } })
    fireEvent.change(screen.getByLabelText(/6-digit code/), { target: { value: '123456' } })
    fireEvent.click(screen.getByText('Continue'))
    fireEvent.click(await screen.findByText('Touch your security key'))
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(4))
    expect(create.mock.calls[0][0].publicKey.authenticatorSelection.authenticatorAttachment).toBe('cross-platform')
    expect(fetch.mock.calls[2][0]).toMatch(/register\/finish\/$/)
    expect(JSON.parse(fetch.mock.calls[2][1].body)).toMatchObject({
      name: 'Travel', credential: { rawId: '-_8', response: { attestationObject: '-_8', transports: ['usb'] } },
    })
    expect(fetch.mock.calls[3][0]).toMatch(/webauthn\/status\/$/)
    if (code === 503) expect(await screen.findByRole('alert')).toHaveTextContent(/check the list/i)
  })

  it('explains a name over forty characters before consuming a code', async () => {
    fetch.mockResolvedValueOnce(status(0))
    renderCard(ON)
    fireEvent.click(await screen.findByText('Add security key'))
    fireEvent.change(screen.getByLabelText('Key name'), { target: { value: 'x'.repeat(41) } })
    fireEvent.change(screen.getByLabelText(/6-digit code/), { target: { value: '123456' } })
    expect(screen.getByText('Continue')).toBeDisabled()
    expect(screen.getByRole('alert')).toHaveTextContent('40')
    expect(sign).not.toHaveBeenCalled()
  })

  it('does not send a proof that finished after logout', async () => {
    const proof = deferred<unknown>()
    sign.mockReturnValueOnce(proof.promise)
    fetch.mockResolvedValueOnce(status())
    renderCard(ON)
    fireEvent.click(await screen.findByText('Remove'))
    fireEvent.change(screen.getByLabelText(/6-digit code/), { target: { value: '123456' } })
    fireEvent.click(screen.getByText('Confirm'))
    await waitFor(() => expect(sign).toHaveBeenCalled())
    localStorage.setItem('silentsuite-logout-generation', 'other-tab')
    await act(async () => {
      window.dispatchEvent(new StorageEvent('storage', { key: 'silentsuite-logout-generation' }))
      proof.resolve({ response: 'proof', signature: 'signed' })
    })
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(screen.queryByText('Confirm')).toBeNull()
  })
})
