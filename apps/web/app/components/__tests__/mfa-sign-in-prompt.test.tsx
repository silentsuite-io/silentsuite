import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import en from '@/messages/en.json'

vi.mock('@silentsuite/core', () => ({
  encodeMfaRequest: (body: Record<string, string>) => new TextEncoder().encode(JSON.stringify(body)),
  decodeMfaResponse: (bytes: Uint8Array) => JSON.parse(new TextDecoder().decode(bytes)),
}))

import { MfaSignInPrompt } from '../mfa-sign-in-prompt'
import { completeMfaLogin, useMfaPromptStore } from '@/app/lib/mfa'

const LOGIN = { token: 'session-token', user: { username: 'internal-qa@example.test' } }

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}
const reply = (status: number, body: unknown) => new Response(new TextEncoder().encode(JSON.stringify(body)), { status })

const fetchMock = vi.fn()
beforeEach(() => { fetchMock.mockReset(); vi.stubGlobal('fetch', fetchMock) })
afterEach(() => { vi.unstubAllGlobals(); useMfaPromptStore.setState({ challenge: null }) })

function renderPrompt() {
  render(<NextIntlClientProvider locale="en" messages={en}><MfaSignInPrompt /></NextIntlClientProvider>)
}

describe('MfaSignInPrompt', () => {
  it('keeps Back disabled while a code is checked, and re-enables it after a wrong code', async () => {
    const verify = deferred<Response>()
    fetchMock.mockReturnValueOnce(verify.promise)
    renderPrompt()
    let outcome: unknown
    const login = completeMfaLogin('https://server.test', { mfaToken: 'pending', methods: ['totp', 'recovery'] })
      .then((value) => { outcome = value }, (err) => { outcome = err })

    fireEvent.change(await screen.findByLabelText(/6-digit code/), { target: { value: '123456' } })
    fireEvent.click(screen.getByRole('button', { name: 'Verify' }))
    expect(screen.getByRole('button', { name: 'Back' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Verify' })).toBeDisabled()

    await act(async () => { verify.resolve(reply(401, { code: 'mfa_invalid_code' })) })
    expect(await screen.findByText("That code didn't work. Try again.")).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Back' })).toBeEnabled()

    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    await login
    expect(outcome).toMatchObject({ name: 'MfaLoginCancelled' })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('a slow success finishes the sign-in; Back could not be pressed meanwhile', async () => {
    const verify = deferred<Response>()
    fetchMock.mockReturnValueOnce(verify.promise)
    renderPrompt()
    const login = completeMfaLogin('https://server.test', { mfaToken: 'pending', methods: ['totp'] })
    fireEvent.change(await screen.findByLabelText(/6-digit code/), { target: { value: '654321' } })
    fireEvent.click(screen.getByRole('button', { name: 'Verify' }))
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    await act(async () => { verify.resolve(reply(200, LOGIN)) })
    await expect(login).resolves.toEqual(LOGIN)
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })
})

describe('security key sign-in', () => {
  const get = vi.fn()
  const options = { publicKey: { challenge: '-_8', rpId: location.hostname, allowCredentials: [{ id: 'AQ', type: 'public-key' }] } }
  const bytes = Uint8Array.of(1).buffer
  const credential = { type: 'public-key', id: 'AQ', rawId: bytes, authenticatorAttachment: 'cross-platform',
    response: { clientDataJSON: bytes, authenticatorData: bytes, signature: bytes, userHandle: null } }
  const start = () => completeMfaLogin('https://server.test', { mfaToken: 'pending', methods: ['totp', 'recovery'] })
  beforeEach(() => {
    vi.stubGlobal('isSecureContext', true)
    vi.stubGlobal('PublicKeyCredential', class {})
    vi.stubGlobal('navigator', { credentials: { get: get.mockReset(), create: vi.fn() } })
    localStorage.setItem('silentsuite-experimental-security-keys-v1', 'on')
    renderPrompt()
  })
  afterEach(() => localStorage.clear())

  it('only prompts on click, verifies a binary assertion without a code and returns the session', async () => {
    fetchMock.mockResolvedValueOnce(reply(200, options)).mockResolvedValueOnce(reply(200, LOGIN))
    get.mockResolvedValueOnce(credential)
    const login = start()
    const button = await screen.findByText('Use a security key')
    expect(get).not.toHaveBeenCalled()
    fireEvent.click(button)
    await expect(login).resolves.toEqual(LOGIN)
    const { publicKey } = get.mock.calls[0][0]
    expect([...new Uint8Array(publicKey.challenge)]).toEqual([251, 255])
    expect([...new Uint8Array(publicKey.allowCredentials[0].id)]).toEqual([1])
    expect(fetchMock.mock.calls[0][0]).toMatch(/webauthn\/options\/$/)
    expect(JSON.parse(new TextDecoder().decode(fetchMock.mock.calls[1][1].body))).toEqual({
      mfaToken: 'pending', method: 'webauthn', assertion: expect.objectContaining({
        id: 'AQ', rawId: 'AQ', authenticatorAttachment: 'cross-platform',
        response: { clientDataJSON: 'AQ', authenticatorData: 'AQ', signature: 'AQ', userHandle: null },
      }),
    })
  })

  it('aborts on Back and ignores a late credential', async () => {
    const pending = deferred<unknown>()
    get.mockReturnValueOnce(pending.promise)
    fetchMock.mockResolvedValueOnce(reply(200, options))
    const login = start().catch(e => e)
    fireEvent.click(await screen.findByText('Use a security key'))
    fireEvent.click(screen.getByText('Back'))
    expect((await login).name).toBe('MfaLoginCancelled')
    expect(get.mock.calls[0][0].signal.aborted).toBe(true)
    await act(async () => pending.resolve(credential))
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('keeps codes available after a refusal without sending the credential', async () => {
    fetchMock.mockResolvedValueOnce(reply(200, options)).mockResolvedValueOnce(reply(200, LOGIN))
    get.mockRejectedValueOnce(new Error('private'))
    const login = start()
    fireEvent.click(await screen.findByText('Use a security key'))
    expect(await screen.findByRole('alert')).not.toHaveTextContent('private')
    fireEvent.change(screen.getByLabelText(/6-digit code/), { target: { value: '123456' } })
    fireEvent.click(screen.getByText('Verify'))
    await expect(login).resolves.toEqual(LOGIN)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it.each([200, 404])('never stalls or resets typed input for late options (%i)', async status => {
    const pending = deferred<Response>()
    fetchMock.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(reply(200, LOGIN))
    const login = start()
    const field = await screen.findByLabelText(/6-digit code/)
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    fireEvent.change(field, { target: { value: '123456' } })
    await act(async () => pending.resolve(reply(status, options)))
    expect(screen.queryByText('Use a security key')).toBeNull()
    expect(field).toHaveValue('123456')
    fireEvent.click(screen.getByText('Verify'))
    await expect(login).resolves.toEqual(LOGIN)
  })

  it('lets a recovery code finish the pending login after an assertion rejection', async () => {
    fetchMock.mockResolvedValueOnce(reply(200, options)).mockResolvedValueOnce(reply(401, { code: 'mfa_invalid_code' }))
      .mockResolvedValueOnce(reply(200, options)).mockResolvedValueOnce(reply(200, LOGIN))
    get.mockResolvedValueOnce(credential)
    const login = start()
    fireEvent.click(await screen.findByText('Use a security key'))
    expect(await screen.findByRole('alert')).toHaveTextContent(en.TwoFactor.keyFailed)
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3))
    fireEvent.click(screen.getByText('Use a recovery code'))
    fireEvent.change(screen.getByLabelText(/Enter one of your recovery/), { target: { value: 'backup' } })
    fireEvent.click(screen.getByText('Verify'))
    await expect(login).resolves.toEqual(LOGIN)
    expect(JSON.parse(new TextDecoder().decode(fetchMock.mock.calls[3][1].body))).toEqual({
      mfaToken: 'pending', method: 'recovery', code: 'BACKUP',
    })
  })
})
