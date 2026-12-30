import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cloudBackupTargetDigest, decodeMfaResponse, encodeMfaRequest } from '@silentsuite/core'
import { CloudBackupSetting } from '../cloud-backup-setting'
import { CloudBackupNotice } from '@/app/components/cloud-backup-notice'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'

const env = vi.hoisted(() => ({ android: false, desktop: false, path: '/calendar', sign: vi.fn() }))
vi.mock('@/app/lib/android-bundle', async (original) => ({
  ...await original<typeof import('@/app/lib/android-bundle')>(), get isAndroidBundle() { return env.android },
}))
vi.mock('@/app/lib/desktop-bundle', async (original) => ({
  ...await original<typeof import('@/app/lib/desktop-bundle')>(), get isDesktopBundle() { return env.desktop },
}))
vi.mock('next/navigation', () => ({ usePathname: () => env.path, useRouter: () => ({}) }))
vi.mock('@silentsuite/core', async (original) => ({
  ...await original<typeof import('@silentsuite/core')>(), signCloudBackupConnect: env.sign,
}))

const BASE = 'https://server.test/api/v1/cloud-backup/'
const MARKER = 'silentsuite-cloud-backup:account-a'
const SECRET = 'synthetic app password'
const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString()
const active = {
  kind: 'webdav', host: 'cloud.example.test', intervalDays: 1, keep: 14, state: 'active', error: '', damaged: 0, canDelete: true,
  lastSuccessAt: ago(2), lastAttemptAt: ago(2), lastSize: 3_200_000, nextRunAt: ago(-22), fileCount: 3,
}
type Config = Omit<typeof active, 'lastSuccessAt' | 'nextRunAt'> & { lastSuccessAt: string | null; nextRunAt: string | null }

/** A stand-in for the server: `answer` replaces the reply to one method and path. */
let server: { allowed: boolean; config: Config | null; mfa: boolean; missing: boolean; google: object | null; answer: Record<string, [number, object]> }
let sent: { method: string; path: string; body: any }[]

function reply(status: number, body: object) {
  return new Response(encodeMfaRequest(body as Record<string, string>) as BodyInit, { status, headers: { 'Content-Type': 'application/msgpack' } })
}

beforeEach(() => {
  Object.assign(env, { android: false, desktop: false, path: '/calendar' })
  env.sign.mockReset().mockResolvedValue({ response: Uint8Array.of(1), signature: Uint8Array.of(2) })
  server = { allowed: true, config: null, mfa: false, missing: false, google: null, answer: {} }
  sent = []
  localStorage.clear()
  sessionStorage.clear()
  useEtebaseStore.setState({
    account: { authToken: 'token', serverUrl: 'https://server.test' } as never,
    accountFingerprint: 'account-a', isInitialized: true, restoreBlocked: false,
  })
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith('/mfa/status/')) return reply(200, { enabled: server.mfa, methods: ['totp'], recoveryCodesRemaining: 3, enrollmentAvailable: true })
    const method = init.method!
    const path = url.slice(BASE.length)
    expect(url.startsWith(BASE)).toBe(true)
    if (method !== 'GET') sent.push({ method, path, body: init.body && decodeMfaResponse(init.body as unknown as Uint8Array) })
    const answer = server.answer[`${method} ${path}`]
    if (answer) return reply(...answer)
    if (server.missing) return reply(404, { code: 'unavailable' })
    if (method === 'PUT') server.config = { ...active, state: 'checking', lastSuccessAt: null }
    if (method === 'DELETE') server.config = null
    if (method === 'PATCH') Object.assign(server.config!, sent.at(-1)!.body)
    return method === 'GET' ? reply(200, { allowed: server.allowed, allowPrivate: false, kinds: server.google ? ['webdav', 'gdrive'] : ['webdav'], google: server.google, config: server.config }) : new Response(null, { status: 204 })
  }))
})
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

const toggle = () => screen.findByRole('switch', { name: 'Automatic backups' })
const type = (name: string, value: string) => fireEvent.change(screen.getByLabelText(name), { target: { value } })
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }))

async function openForm() {
  renderWithIntl(<CloudBackupSetting />)
  fireEvent.click(await toggle())
}

describe('whether the card shows', () => {
  it('is hidden when the server has no backups', async () => {
    server.missing = true
    const { container } = renderWithIntl(<CloudBackupSetting />)
    await waitFor(() => expect(fetch).toHaveBeenCalled())
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
    expect(container).toBeEmptyDOMElement()
  })

  it('is off by default and shows only its name, switch and restore tool', async () => {
    const { container } = renderWithIntl(<CloudBackupSetting />)
    expect(await toggle()).not.toBeChecked()
    expect(container).toHaveTextContent(/^Automatic backupsDownload restore tool$/)
  })

  it('shows the upgrade link instead of the form when the plan has no backups', async () => {
    server.allowed = false
    renderWithIntl(<CloudBackupSetting />)
    expect(await screen.findByText(/part of Premium/)).toBeVisible()
    expect(screen.getByRole('link', { name: 'Compare plans' })).toHaveAttribute('href', '/settings/subscription')
    expect(screen.queryByRole('switch')).toBeNull()
  })

  it('can still be switched off after the plan lost backups', async () => {
    Object.assign(server, { allowed: false, config: { ...active, state: 'error', error: 'plan', nextRunAt: null } })
    renderWithIntl(<CloudBackupSetting />)
    expect(await toggle()).toBeChecked()
    expect(screen.queryByRole('button')).toBeNull()
  })
})

describe('connecting', () => {
  it('signs exactly the target it posts and keeps the login out of browser storage', async () => {
    await openForm()
    expect(screen.getByRole('option', { name: '7 days', selected: true })).toBeVisible()
    expect(screen.getByText(/keeps access to your cloud account.*delete the app password/)).toBeVisible()
    type('Server address or folder link', ' https://cloud.example.test ')
    type('User name', 'alice')
    type('App password', SECRET)
    press('Connect')
    expect(await screen.findByText('Checking the connection…')).toBeVisible()

    const target = { kind: 'webdav', url: 'https://cloud.example.test', username: 'alice', password: SECRET, nextcloud: true } as const
    expect(sent).toEqual([{ method: 'PUT', path: '', body: {
      response: Uint8Array.of(1), signature: Uint8Array.of(2), target, intervalDays: 1, keep: 7,
    } }])
    expect(env.sign).toHaveBeenCalledWith(expect.anything(), await cloudBackupTargetDigest(target), undefined)
    expect(localStorage.getItem(MARKER)).toBe('')
    const stored = JSON.stringify([{ ...localStorage }, { ...sessionStorage }])
    for (const value of [SECRET, 'alice', 'cloud.example.test']) expect(stored).not.toContain(value)
    expect(document.body.innerHTML).not.toContain(SECRET)
  })

  it.each(['https://cloud.example.test/s/AbC123', 'https://cloud.example.test/nc/index.php/s/AbC-123/'])('needs no user name for the folder link %s', async (url) => {
    await openForm()
    type('User name', 'typed before the link')
    type('Server address or folder link', url)
    expect(screen.queryByLabelText('User name')).toBeNull()
    expect(screen.getByText(/keeps access to this folder.*delete the link/)).toBeVisible()
    type('Password', SECRET)
    press('Connect')
    await waitFor(() => expect(sent).toHaveLength(1))
    expect(sent[0]!.body.target).toMatchObject({ url, username: '', nextcloud: true })
  })

  it.each(['/remote.php/dav/files/me/s/Archive/', '/remote.php/dav/files/s/Archive', '/public.php/dav/files/token/s/Archive'])(
    'keeps the user name for the explicit DAV path %s', async (path) => {
      await openForm()
      const url = 'https://cloud.example.test' + path
      type('Server address or folder link', url)
      type('User name', 's')
      type('App password', SECRET)
      press('Connect')
      await waitFor(() => expect(sent).toHaveLength(1))
      expect(sent[0]!.body.target).toMatchObject({ url, username: 's', nextcloud: true })
    },
  )

  it('takes the full folder address of another WebDAV server', async () => {
    await openForm()
    fireEvent.change(screen.getByLabelText('Cloud'), { target: { value: 'webdav' } })
    type('Full folder address', 'https://dav.example.test/backups')
    type('User name', 'alice')
    type('Password', SECRET)
    expect(screen.getByText(/keeps access to your WebDAV account.*change the password there/)).toBeVisible()
    expect(screen.queryByText(/app password/)).toBeNull()
    server.answer['PUT '] = [400, { code: 'invalid' }]
    press('Connect')
    expect(await screen.findByRole('alert')).toHaveTextContent('Check the address and user name.')
    expect(sent[0]!.body.target).toMatchObject({ url: 'https://dav.example.test/backups', nextcloud: false })
  })

  it('asks for HTTPS where the browser has no Web Crypto', async () => {
    vi.stubGlobal('crypto', {})
    await openForm()
    expect(screen.getByRole('alert')).toHaveTextContent('over HTTPS')
    expect(screen.queryByLabelText('Cloud')).toBeNull()
  })

  it('asks for the 2FA code first and signs with it', async () => {
    server.mfa = true
    await openForm()
    type('Server address or folder link', 'https://cloud.example.test/s/AbC123')
    type('Password', SECRET)
    const code = await screen.findByLabelText('2FA code')
    press('Connect')
    expect(await screen.findByRole('alert')).toHaveTextContent('6-digit code')
    expect(env.sign).not.toHaveBeenCalled()
    fireEvent.change(code, { target: { value: '123456' } })
    press('Connect')
    await waitFor(() => expect(sent).toHaveLength(1))
    expect(env.sign.mock.calls[0]![2]).toEqual({ method: 'totp', code: '123456' })
  })

  it.each<[number, string, RegExp]>([
    [400, 'invalid', /^Check the address\.$/],
    [429, 'rate_limited', /Too many attempts/],
    [400, 'wrong_target', /didn’t work/],
    [401, 'mfa_required', /6-digit code/],
    [403, 'plan', /part of Premium/],
  ])('stays open and says why after %s %s', async (status, code, text) => {
    server.answer['PUT '] = [status, { code }]
    await openForm()
    type('Server address or folder link', 'https://cloud.example.test/s/AbC123')
    type('Password', SECRET)
    press('Connect')
    expect(await screen.findByRole('alert')).toHaveTextContent(text)
    expect(screen.getByLabelText('Password')).toHaveValue(SECRET)
    expect(localStorage.getItem(MARKER)).toBeNull()
    expect(!!screen.queryByLabelText('2FA code')).toBe(code === 'mfa_required')
  })
})

describe('Google Drive', () => {
  const CODE = 'synthetic/code'
  let popup: { closed: boolean; close: () => void; location: { replace: ReturnType<typeof vi.fn> } }
  const google = () => ({ clientId: 'client-a', redirectUri: `${location.origin}/google-drive-callback` })

  beforeEach(() => {
    popup = { closed: false, close: vi.fn(() => { popup.closed = true }), location: { replace: vi.fn() } }
    vi.spyOn(window, 'open').mockReturnValue(popup as never)
    server.google = google()
  })
  afterEach(() => vi.restoreAllMocks())

  const choose = async () => {
    await openForm()
    fireEvent.change(screen.getByLabelText('Cloud'), { target: { value: 'gdrive' } })
  }
  /** Presses the button and returns the address Google's window was sent to. */
  const toGoogle = async () => {
    press('Continue to Google')
    await waitFor(() => expect(popup.location.replace).toHaveBeenCalled())
    return new URL(popup.location.replace.mock.lastCall![0] as string)
  }
  const answer = (data: object, from: object = {}) => act(async () => {
    window.dispatchEvent(new MessageEvent('message', {
      origin: location.origin, source: popup as never, data: { type: 'silentsuite-backup-google', code: null, error: null, ...data }, ...from,
    }))
  })
  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })

  it.each<[string, () => void]>([
    ['the server has no Google client', () => { server.google = null }],
    ['the answer would go to another address', () => { server.google = { ...google(), redirectUri: 'https://app.example.test/google-drive-callback' } }],
    ['in the Android bundle', () => { env.android = true }],
    ['in the desktop and iOS bundles', () => { env.desktop = true }],
  ])('is not offered when %s', async (_case, change) => {
    change()
    await openForm()
    expect(within(screen.getByLabelText('Cloud')).getAllByRole('option').map((option) => option.textContent)).toEqual(['Nextcloud', 'Other WebDAV server'])
    expect(document.body).not.toHaveTextContent('Google')
  })

  it('says what our server may do, asks Google, then signs exactly what it sends', async () => {
    await choose()
    expect(screen.getByText(/only create, read and delete its own encrypted backups in your Google Drive, and keeps this access until you switch this off/)).toBeVisible()
    expect(screen.queryByRole('textbox')).toBeNull()
    const url = await toGoogle()
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth')
    const { state, code_challenge: challenge, ...rest } = Object.fromEntries(url.searchParams)
    expect(rest).toEqual({
      client_id: 'client-a', redirect_uri: google().redirectUri, response_type: 'code', response_mode: 'fragment',
      scope: 'https://www.googleapis.com/auth/drive.file', access_type: 'offline', prompt: 'consent',
      include_granted_scopes: 'false', code_challenge_method: 'S256',
    })
    expect(state).toMatch(/^[\w-]{43}$/)
    expect(sent).toEqual([])

    const logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((name) => vi.spyOn(console, name))
    await answer({ state, code: CODE })
    expect(await screen.findByText('Checking the connection…')).toBeVisible()
    const target = sent[0]!.body.target
    expect(sent).toHaveLength(1)
    expect(target).toEqual({ kind: 'gdrive', code: CODE, codeVerifier: expect.stringMatching(/^[\w-]{43}$/) })
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(target.codeVerifier)))
    expect(Buffer.from(digest).toString('base64url')).toBe(challenge)
    expect(env.sign).toHaveBeenCalledWith(expect.anything(), await cloudBackupTargetDigest(target), undefined)
    expect(popup.closed).toBe(true)

    const kept = JSON.stringify([{ ...localStorage }, { ...sessionStorage }, logs.map((log) => log.mock.calls)]) + document.body.innerHTML + location.href
    for (const value of [CODE, target.codeVerifier, state!]) expect(kept).not.toContain(value)
  })

  it.each([['a wrong', { state: 'other' }], ['a missing', { state: null }]])('sends nothing after %s state', async (_case, data) => {
    await choose()
    await toGoogle()
    await answer({ code: CODE, ...data })
    expect(await screen.findByRole('alert')).toHaveTextContent('That didn’t work. Try again.')
    expect(sent).toEqual([])
    expect(env.sign).not.toHaveBeenCalled()
  })

  it('ignores messages from another origin or window', async () => {
    await choose()
    const state = (await toGoogle()).searchParams.get('state')
    await answer({ state, code: CODE }, { origin: 'https://evil.example.test' })
    await answer({ state, code: CODE }, { source: window })
    await settle()
    expect(sent).toEqual([])
    expect(screen.getByRole('button', { name: 'Connecting…' })).toBeDisabled()
  })

  it('says so when the window is blocked, closed or access is denied', async () => {
    await choose()
    vi.mocked(window.open).mockReturnValueOnce(null)
    press('Continue to Google')
    expect(await screen.findByRole('alert')).toHaveTextContent('Your browser blocked the Google window.')

    await toGoogle()
    popup.closed = true
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('closed too early'), { timeout: 3000 })

    popup.closed = false
    popup.location.replace.mockClear()
    const state = (await toGoogle()).searchParams.get('state')
    await answer({ state, error: 'access_denied' })
    expect(await screen.findByRole('alert')).toHaveTextContent('Google Drive access wasn’t allowed.')
    expect(sent).toEqual([])
  })

  it('closes the Google window with the form and then takes no answer', async () => {
    await choose()
    const state = (await toGoogle()).searchParams.get('state')
    fireEvent.click(await toggle())
    expect(popup.closed).toBe(true)
    await answer({ state, code: CODE })
    await settle()
    expect(sent).toEqual([])
  })

  it('asks for the 2FA code after Google, and again when it is refused', async () => {
    server.mfa = true
    await choose()
    await settle()
    expect(screen.queryByLabelText('2FA code')).toBeNull()
    await answer({ state: (await toGoogle()).searchParams.get('state'), code: CODE })
    const field = await screen.findByLabelText('2FA code')
    expect(sent).toEqual([])
    server.answer['PUT '] = [401, { code: 'mfa_invalid_code' }]
    fireEvent.change(field, { target: { value: '111111' } })
    press('Connect')
    expect(await screen.findByRole('alert')).toBeVisible()
    delete server.answer['PUT ']
    fireEvent.change(screen.getByLabelText('2FA code'), { target: { value: '123456' } })
    press('Connect')
    await waitFor(() => expect(sent).toHaveLength(2))
    expect(window.open).toHaveBeenCalledTimes(1)
    expect(env.sign.mock.lastCall![2]).toEqual({ method: 'totp', code: '123456' })
    expect(sent[1]!.body.target).toEqual(sent[0]!.body.target)
  })

  it('asks Google again after any other refusal', async () => {
    server.answer['PUT '] = [400, { code: 'invalid' }]
    await choose()
    await answer({ state: (await toGoogle()).searchParams.get('state'), code: CODE })
    expect(await screen.findByRole('alert')).toHaveTextContent('That didn’t work. Try again.')
    expect(screen.getByRole('button', { name: 'Continue to Google' })).toBeEnabled()
  })

  it('shows only “Google Drive” and reconnects to it', async () => {
    server.config = { ...active, kind: 'gdrive', host: 'someone@example.test', state: 'error', error: 'expired', nextRunAt: null }
    renderWithIntl(<CloudBackupSetting />)
    expect(await screen.findByText('Google Drive')).toBeVisible()
    expect(document.body).not.toHaveTextContent('someone@example.test')
    expect(screen.getByRole('alert')).toHaveTextContent('took too long. Connect again.')
    press('Reconnect')
    expect(screen.getByLabelText('Cloud')).toHaveValue('gdrive')
  })

  it.each(['android', 'desktop'] as const)('sends the user to the browser to reconnect from the %s bundle', async (bundle) => {
    env[bundle] = true
    server.config = { ...active, kind: 'gdrive', host: 'Google Drive', state: 'error', error: 'unauthorized', nextRunAt: null }
    renderWithIntl(<CloudBackupSetting />)
    expect(await screen.findByText('To reconnect, open SilentSuite in your browser.')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Reconnect' })).toBeNull()
  })
})

describe('connected', () => {
  it('shows the cloud, the last backup and the restore tool', async () => {
    server.config = active
    renderWithIntl(<CloudBackupSetting />)
    expect(await toggle()).toBeChecked()
    expect(screen.getByText('cloud.example.test')).toBeVisible()
    expect(screen.getByText('Last backup 2 hr ago · 3.2 MB')).toBeVisible()
    const tool = screen.getByRole('link', { name: 'Download restore tool' })
    expect(tool).toHaveAttribute('href', '/silentsuite-restore.html')
    expect(tool).toHaveAttribute('download')
    expect(screen.queryByRole('button', { name: 'Reconnect' })).toBeNull()
  })

  it.each([['android', active], ['desktop', active], ['android', null], ['desktop', null]] as const)('has no restore tool link in the %s bundle, which does not carry the file', async (bundle, config) => {
    env[bundle] = true
    server.config = config
    renderWithIntl(<CloudBackupSetting />)
    await toggle()
    expect(screen.queryByRole('link')).toBeNull()
  })

  it('changes the schedule and starts a backup', async () => {
    server.config = { ...active }
    renderWithIntl(<CloudBackupSetting />)
    await toggle()
    fireEvent.change(screen.getByLabelText('Back up'), { target: { value: '7' } })
    await waitFor(() => expect(sent).toEqual([{ method: 'PATCH', path: '', body: { intervalDays: 7, keep: 14 } }]))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Back up now' })).toBeEnabled())
    expect(screen.getByLabelText('Back up')).toHaveValue('7')
    server.answer['POST run/'] = [429, { code: 'rate_limited' }]
    press('Back up now')
    expect(await screen.findByRole('alert')).toHaveTextContent('Too many attempts')
  })

  it('follows a check until it is done', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    server.config = { ...active, state: 'checking', lastSuccessAt: null }
    renderWithIntl(<CloudBackupSetting />)
    expect(await screen.findByText('Checking the connection…')).toBeVisible()
    server.config = { ...active, lastSuccessAt: null, nextRunAt: ago(0) }
    await act(() => vi.advanceTimersByTimeAsync(5000))
    expect(await screen.findByText('Backing up…')).toBeVisible()
    server.config = active
    await act(() => vi.advanceTimersByTimeAsync(5000))
    expect(await screen.findByText(/Last backup/)).toBeVisible()
  })

  it.each([
    ['unauthorized', 'refused the login'], ['not_found', 'wasn’t found'], ['forbidden', 'doesn’t allow'], ['redirect', 'leads to another'],
    ['invalid', 'Check the address.'], ['tls', 'certificate'], ['private_address', 'isn’t public'], ['full', 'is full'], ['too_large', 'too large'],
    ['unreachable', 'can’t be reached'], ['timeout', 'took too long'], ['internal', 'keep trying'], ['a_later_code', 'didn’t work'],
  ])('explains %s and offers to reconnect', async (error, text) => {
    server.config = { ...active, state: 'error', error, nextRunAt: null }
    renderWithIntl(<CloudBackupSetting />)
    expect(await screen.findByRole('alert')).toHaveTextContent(text)
    expect(screen.getByText('Last complete backup 2 hr ago · 3.2 MB')).toBeVisible()
    press('Reconnect')
    expect(screen.getByLabelText('App password')).toHaveValue('')
    press('Cancel')
    expect(screen.getByText('cloud.example.test')).toBeVisible()
  })

  it('says so when a check never ends', async () => {
    server.config = { ...active, state: 'checking', lastSuccessAt: null, nextRunAt: ago(0.5) }
    renderWithIntl(<CloudBackupSetting />)
    expect(await screen.findByRole('alert')).toHaveTextContent('longer than it should')
    expect(screen.queryByText('Checking the connection…')).toBeNull()
  })

  it('offers to resume once the plan is back', async () => {
    server.config = { ...active, state: 'error', error: 'plan', nextRunAt: null }
    renderWithIntl(<CloudBackupSetting />)
    expect(await screen.findByRole('alert')).toHaveTextContent('Backups are paused')
    expect(screen.getByRole('button', { name: 'Back up now' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: 'Reconnect' })).toBeNull()
  })

  it('says that parts were missing without offering to reconnect', async () => {
    server.config = { ...active, state: 'error', error: 'damaged', damaged: 2 }
    renderWithIntl(<CloudBackupSetting />)
    expect(await screen.findByRole('alert')).toHaveTextContent('Parts of some items could not be backed up.')
    expect(screen.getByText('Last complete backup 2 hr ago · 3.2 MB')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Reconnect' })).toBeNull()
  })

  it('says so when the folder does not let old copies go', async () => {
    server.config = { ...active, canDelete: false }
    renderWithIntl(<CloudBackupSetting />)
    expect(await screen.findByText(/Old copies can’t be deleted/)).toBeVisible()
    expect(screen.queryByLabelText('Keep')).toBeNull()
  })

  it('asks before switching off, then deletes the connection', async () => {
    localStorage.setItem(MARKER, '')
    server.config = active
    renderWithIntl(<CloudBackupSetting />)
    fireEvent.click(await toggle())
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }))
    expect(sent).toEqual([])
    fireEvent.click(await toggle())
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Switch off' }))
    await waitFor(async () => expect(await toggle()).not.toBeChecked())
    expect(sent).toEqual([{ method: 'DELETE', path: '', body: undefined }])
    expect(localStorage.getItem(MARKER)).toBeNull()
  })
})

describe('the notice', () => {
  const notice = () => screen.findByRole('link', { name: 'Automatic backups need your attention' })
  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })

  it('asks the server only in browsers where backups were set up', async () => {
    renderWithIntl(<CloudBackupNotice />)
    await settle()
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each([
    ['an error', { state: 'error', error: 'full' }],
    ['no backup for three intervals', { lastSuccessAt: ago(73) }],
  ])('shows %s until it is dismissed', async (_case, change) => {
    localStorage.setItem(MARKER, '')
    server.config = { ...active, ...change }
    const { unmount } = renderWithIntl(<CloudBackupNotice />)
    expect(await notice()).toHaveAttribute('href', '/settings/experimental')
    press('Dismiss')
    expect(screen.queryByRole('link')).toBeNull()
    unmount()
    renderWithIntl(<CloudBackupNotice />)
    await settle()
    expect(screen.queryByRole('link')).toBeNull()
  })

  it.each([
    ['backups work', '/calendar', {}],
    ['the card is on screen', '/settings/experimental/', { state: 'error', error: 'full' }],
  ])('stays away while %s', async (_case, path, change) => {
    env.path = path
    localStorage.setItem(MARKER, '')
    server.config = { ...active, ...change }
    renderWithIntl(<CloudBackupNotice />)
    await settle()
    expect(screen.queryByRole('link')).toBeNull()
  })
})
