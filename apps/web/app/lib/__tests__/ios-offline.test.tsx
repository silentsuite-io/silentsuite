import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import ExperimentalSettingsPage from '@/app/(app)/settings/experimental/page'
import * as core from '@silentsuite/core'
import { AuthProvider } from '../../providers/auth-provider'
import { endSessionAfterSyncRefusal, NOTE_TEXT_NOT_STORED_MESSAGE, useAuthStore } from '../../stores/use-auth-store'
import * as etebase from '../../stores/use-etebase-store'
import { registerNoteEditor, getMountedNoteEditor, useNoteStore } from '../../stores/use-note-store'
import { useNotebookStore } from '../../stores/use-notebook-store'
import { useToastStore } from '../../stores/use-toast-store'
import { useEtebaseStore } from '../../stores/use-etebase-store'
import { establishLogoutGeneration, getAccountEpoch } from '../account-epoch'
import { ETEBASE_SERVER_URL } from '../config'
import { ensureFingerprint } from '../data-cache'
import { isDesktopSignOutEraseDue, markDesktopAdmission, readDesktopAdmission, setDesktopSignOutEraseDue } from '../desktop-auth'
import { admitOfflineCopy, canOfferOfflineCopy } from '../offline-admission'
import { enqueue, getAll } from '../offline-queue'
import { endSessionOnSyncRefusal } from '../sync-session-refusal'
import { offlineGeneration } from '../offline-generation'
import { REPLICA_KEY, secureGet, secureClear, secureSet } from '../secure-storage'
import { setSessionScope } from '../session-scope'

vi.mock('next/navigation', () => ({ usePathname: () => '/settings/experimental', useRouter: () => ({ refresh: vi.fn() }) }))
const platform = vi.hoisted(() => ({ value: 'ios' }))
vi.mock('../android-bundle', async original => ({ ...await original<typeof import('../android-bundle')>(), get isAndroidBundle() { return platform.value === 'android' } }))
vi.mock('../ios-store', async original => ({ ...await original<typeof import('../ios-store')>(), get isIOSStore() { return platform.value === 'ios' } }))
vi.mock('../desktop-bundle', async original => ({ ...await original<typeof import('../desktop-bundle')>(), get isDesktopBundle() { return platform.value !== 'android' } }))

const server = ETEBASE_SERVER_URL
const identity = { id: 21, username: 'test@synthetic.invalid', loginVersion: 4 }
const owner = JSON.stringify([server, '21'])
const auth = useAuthStore.getState
const marker = { server, accountId: '21', rememberDevice: true, validatedAt: Date.now() }

const postMessage = vi.fn().mockResolvedValue(true)

beforeEach(async () => {
  postMessage.mockClear()
  vi.stubGlobal('webkit', { messageHandlers: { reminders: { postMessage } } })
  localStorage.clear()
  sessionStorage.clear()
  await secureClear()
  establishLogoutGeneration(null)
  await ensureFingerprint('fingerprint')
  const account = { user: { username: identity.username }, serverUrl: server, authToken: 'synthetic' } as any
  vi.spyOn(core, 'restoreSession').mockResolvedValue(account)
  vi.spyOn(core, 'getAccountFingerprint').mockReturnValue('fingerprint')
  vi.stubGlobal('silentSuiteInstallationId', crypto.randomUUID())
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Offline')))
  markDesktopAdmission(marker)
  await secureSet('etebase_session', 'saved', { persist: true, owner, identity })
  useEtebaseStore.setState({ account, accountFingerprint: 'fingerprint', isInitialized: true, restoreBlocked: false })
  useAuthStore.setState({ user: { id: owner, email: identity.username, planId: null, etebasePrincipal: '21', rememberDevice: true }, isAuthenticated: true })
})

afterEach(async () => {
  platform.value = 'ios'
  useEtebaseStore.setState({ updateItem: useEtebaseStore.getInitialState().updateItem })
  await auth().logout()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function coldStart() {
  setSessionScope(null)
  useAuthStore.setState({ user: null, isAuthenticated: false })
  return auth().restoreSession()
}

it('shows the offline copy switch off by default on the iPhone Experimental settings page', async () => {
  const view = renderWithIntl(<ExperimentalSettingsPage />)
  const toggle = await screen.findByRole('switch', { name: 'Keep an offline copy on this device' })
  expect(toggle).toBeVisible()
  expect(toggle).not.toBeChecked()
  view.unmount()
})

it('covers fetch TypeError (offline, blocked redirect or CORS) and verifies access before enabling edits on reconnect', async () => {
  expect(await canOfferOfflineCopy()).toBe(true)
  const copy = (await admitOfflineCopy(true))!
  const sealed = await copy.seal('record', new Uint8Array([33]))
  setSessionScope(null)
  useAuthStore.setState({ user: null, isAuthenticated: false })
  const view = render(<AuthProvider>Ready</AuthProvider>)
  await screen.findByText('Ready')
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(auth().isAuthenticated).toBe(true)
  expect(auth().canWrite()).toBe(false)
  expect(readDesktopAdmission()).toEqual(marker)
  const resumed = (await admitOfflineCopy())!
  expect([...(await resumed.open('record', sealed))]).toEqual([33])
  vi.mocked(fetch).mockResolvedValueOnce(Response.json(identity))
    .mockResolvedValueOnce(Response.json({ statusProof: 'proof' }))
    .mockResolvedValueOnce(Response.json({ contractVersion: 2, signup: 'complete', status: 'active', hostedAccess: 'entitled', readOnly: false, notice: null }))
  fireEvent(window, new Event('online'))
  await waitFor(() => expect(auth().canWrite()).toBe(true))
  view.unmount()
})

it('retires a sync 401 even during a pending refresh, preserving queued work and refusing a later offline launch', async () => {
  expect(await admitOfflineCopy(true)).toBeTruthy()
  await coldStart()
  expect(auth().isAuthenticated).toBe(true)
  const epoch = getAccountEpoch()
  const queued = await enqueue({ type: 'delete', collectionType: 'tasks', collectionUid: 'tasks', itemUid: 'task' },
    { accountEpoch: epoch, accountFingerprint: 'fingerprint' })
  expect(endSessionAfterSyncRefusal(epoch - 1)).toBe(false)
  expect(offlineGeneration()).toBeTruthy()
  expect(postMessage).not.toHaveBeenCalledWith('clear')

  let finish!: (value: Response) => void
  vi.mocked(fetch).mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const refresh = auth().checkDesktopAccount()
  await vi.waitFor(() => expect(finish).toBeDefined())
  expect(await endSessionOnSyncRefusal({ name: 'UnauthorizedError' })).toBe(true)
  finish(Response.json(identity))
  await refresh
  await vi.waitFor(() => expect(getAccountEpoch()).toBeGreaterThan(epoch))
  expect(auth().isAuthenticated).toBe(false)
  expect(readDesktopAdmission()).toBeNull()
  await expectWipe()
  expect(await getAll({ accountEpoch: getAccountEpoch(), accountFingerprint: 'fingerprint' })).toContainEqual(expect.objectContaining({ id: queued }))
  await coldStart()
  expect(auth().isAuthenticated).toBe(false)
})

it.each(['stored', 'write failed', 'new typing'])('protects unsaved notes when an iPhone save gets a 401 (%s)', async mode => {
  expect(await admitOfflineCopy(true)).toBeTruthy()
  vi.mocked(fetch).mockResolvedValueOnce(Response.json(identity))
    .mockResolvedValueOnce(Response.json({ statusProof: 'proof' }))
    .mockResolvedValueOnce(Response.json({ contractVersion: 2, signup: 'complete', status: 'active', hostedAccess: 'entitled', readOnly: false, notice: null }))
  await coldStart()
  expect(auth().canWrite()).toBe(true)
  const { account, accountFingerprint } = useEtebaseStore.getState()
  const epoch = getAccountEpoch()
  useToastStore.setState({ toasts: [] })
  useNotebookStore.setState({ lists: [{ id: 'book', name: 'Notes', accessLevel: 1, visible: true, color: '#000000' }] })
  const base = { title: 'Title', content: 'saved', revision: 'r1' }
  const drafts = [{ title: 'Title', content: 'refused typing' }, { title: 'Title', content: 'another editor' }]
  useNoteStore.setState({ notes: drafts.map((_, i) => ({
    ...base, id: 'note-' + i, uid: 'note-' + i, notebookId: 'book', created_at: new Date(), updated_at: new Date(),
  })) })
  drafts.forEach((_, i) => registerNoteEditor('note-' + i, {
    periodGen: () => 0, isClean: () => false, chainIdle: () => true, base: () => base,
    flushAndWait: async () => {}, draft: () => drafts[i]!,
  }))
  const write = etebase.writeHeldNoteRecord
  if (mode === 'write failed') vi.spyOn(etebase, 'writeHeldNoteRecord').mockResolvedValue(null)
  if (mode === 'new typing') vi.spyOn(etebase, 'writeHeldNoteRecord').mockImplementationOnce(async (...args) => {
    const record = await write(...args)
    drafts[0] = { title: 'Title', content: 'newer typing' }
    return record
  })
  const save = vi.fn().mockRejectedValueOnce({ name: 'UnauthorizedError' })
  useEtebaseStore.setState({ updateItem: save })
  expect(await useNoteStore.getState().updateNote('note-0', drafts[0]!, { base })).toBe(false)
  expect(save).toHaveBeenCalledOnce()
  if (mode === 'stored') {
    await vi.waitFor(() => expect(useEtebaseStore.getState().account).toBeNull())
    expect(auth().desktopAuthIssue).toBe('notesKept')
    expect(auth().isAuthenticated).toBe(false)
    useEtebaseStore.setState({ account, accountFingerprint })
    expect(await etebase.openHeldNoteRecords()).toEqual(expect.arrayContaining(drafts.map(draft => expect.objectContaining({ draft }))))
  } else {
    await vi.waitFor(() => expect(useToastStore.getState().toasts).toContainEqual(expect.objectContaining({ message: NOTE_TEXT_NOT_STORED_MESSAGE })))
    expect(auth().isAuthenticated).toBe(true)
    expect(auth().canWrite()).toBe(false)
    expect(getAccountEpoch()).toBe(epoch)
    expect(getMountedNoteEditor('note-0')?.draft?.()).toEqual(drafts[0])
    expect(getMountedNoteEditor('note-1')?.draft?.()).toEqual(drafts[1])
  }
  expect(readDesktopAdmission()).toBeNull()
  await expectWipe()
})

it('renews a self-hosted iPhone validation only after whoami confirms the same account', async () => {
  const custom = 'https://sync.example.test'
  markDesktopAdmission({ ...marker, server: custom })
  await secureSet('etebase_session', 'saved', { persist: true, owner: JSON.stringify([custom, '21']), identity })
  vi.mocked(core.restoreSession).mockResolvedValue({ serverUrl: custom, authToken: 'synthetic', user: { username: identity.username } } as never)
  vi.mocked(fetch).mockResolvedValueOnce(Response.json(identity))
  await coldStart()
  const first = readDesktopAdmission()!.validatedAt
  expect(auth().desktopCheckAt).toBeGreaterThan(first)
  const now = vi.spyOn(Date, 'now').mockReturnValue(first + 7 * 3600000)
  await auth().fetchSubscription()
  expect(readDesktopAdmission()?.validatedAt).toBe(first)
  now.mockReturnValue(first + 8 * 3600000)
  vi.mocked(fetch).mockResolvedValueOnce(Response.json(identity))
  await auth().fetchSubscription()
  expect(readDesktopAdmission()?.validatedAt).toBe(Date.now())
  expect(fetch).toHaveBeenCalledTimes(3)
})

it('ends an expired session on sign-out with its renewal grant after the token is refused', async () => {
  expect(await admitOfflineCopy(true)).toBeTruthy()
  const account = { user: { username: identity.username }, serverUrl: server, authToken: 'synthetic', refreshToken: 'grant-synthetic-0123456789' } as any
  vi.mocked(core.restoreSession).mockResolvedValue(account)
  await coldStart()
  expect(auth().isAuthenticated).toBe(true)
  const sent: string[] = []
  vi.mocked(fetch).mockImplementation(async (input, init) => {
    if (!String(input).endsWith('/api/v1/authentication/logout/')) throw new TypeError('Offline')
    const authorization = new Headers(init?.headers).get('Authorization') ?? ''
    sent.push(authorization)
    return new Response(null, { status: authorization.startsWith('Token ') ? 401 : 204 })
  })
  await auth().logout()
  expect(sent).toEqual(['Token synthetic', 'Refresh grant-synthetic-0123456789'])
  expect(auth().isAuthenticated).toBe(false)
})

it.each(['ios', 'desktop'])('finishes an unfinished sign-out from real storage at the next start (%s)', async value => {
  platform.value = value
  await auth().logout()
  expect(isDesktopSignOutEraseDue()).toBe(false)
  // As if the app had been closed before that erase reached the saved session.
  await secureSet('etebase_session', 'saved', { persist: true, owner, identity })
  setDesktopSignOutEraseDue(true)
  await coldStart()
  expect(auth().isAuthenticated).toBe(false)
  expect(fetch).not.toHaveBeenCalledWith(expect.stringContaining('whoami'), expect.anything())
  expect(await secureGet('etebase_session', { storedOnly: true })).toBeNull()
  expect(isDesktopSignOutEraseDue()).toBe(false)
})

it('does not open a cached session after logout cancels a pending whoami', async () => {
  expect(await admitOfflineCopy(true)).toBeTruthy()
  let abort!: () => void
  vi.mocked(fetch).mockImplementationOnce(() => new Promise((_, reject) => {
    abort = () => reject(new DOMException('Cancelled', 'AbortError'))
  }))
  const restoring = coldStart()
  await vi.waitFor(() => expect(abort).toBeDefined())
  const logout = auth().logout()
  abort()
  await Promise.all([restoring, logout])
  expect(auth().isAuthenticated).toBe(false)
  expect(readDesktopAdmission()).toBeNull()
})

it.each(['different installation', 'missing installation', 'expired', 'future validation', 'refused', 'invalid response', 'no opt-in', 'wrong fingerprint'])('rejects offline launch with %s', async mode => {
  if (mode !== 'no opt-in') expect(await admitOfflineCopy(true)).toBeTruthy()
  if (mode === 'different installation') vi.stubGlobal('silentSuiteInstallationId', crypto.randomUUID())
  if (mode === 'missing installation') vi.stubGlobal('silentSuiteInstallationId', undefined)
  if (mode === 'future validation') markDesktopAdmission({ ...marker, validatedAt: Date.now() + 86400000 })
  if (mode === 'expired') markDesktopAdmission({ ...marker, validatedAt: Date.now() - 8 * 86400000 })
  if (mode === 'refused') vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 401 }))
  if (mode === 'invalid response') vi.mocked(fetch).mockResolvedValueOnce(Response.json({}))
  if (mode === 'wrong fingerprint') vi.mocked(core.getAccountFingerprint).mockReturnValue('other')
  await coldStart()
  expect(auth().isAuthenticated).toBe(false)
  if (mode === 'refused') expect(readDesktopAdmission()).toBeNull()
  if (mode.includes('installation') || mode === 'refused') await expectWipe()
})

it('retires offline access when the server reports a different login on reconnect', async () => {
  expect(await admitOfflineCopy(true)).toBeTruthy()
  await coldStart()
  expect(auth().isAuthenticated).toBe(true)
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ ...identity, loginVersion: 5 }))
  await auth().fetchSubscription()
  expect(auth().isAuthenticated).toBe(false)
  expect(readDesktopAdmission()).toBeNull()
  await expectWipe()
})

it('locks an open offline session when the remembered validation expires', async () => {
  expect(await admitOfflineCopy(true)).toBeTruthy()
  await coldStart()
  expect(auth().isAuthenticated).toBe(true)
  vi.spyOn(Date, 'now').mockReturnValue(marker.validatedAt + 8 * 86400000)
  await auth().fetchSubscription()
  expect(auth().isAuthenticated).toBe(false)
  expect(readDesktopAdmission()).toBeNull()
})

async function expectWipe() {
  expect(offlineGeneration()).toBeNull()
  expect(await secureGet(REPLICA_KEY)).toBeNull()
  expect(postMessage).toHaveBeenCalledWith('clear')
}

it.each(['desktop', 'android'])('does not admit a browser copy in the %s bundle', async bundle => {
  platform.value = bundle
  expect(await canOfferOfflineCopy()).toBe(false)
  expect(await admitOfflineCopy(true)).toBeNull()
  expect(offlineGeneration()).toBeNull()
})

it.each(['whoami 403', 'proof 401', 'proof 403', 'billing 403', 'billing 404', 'invalid billing', 'login version'])('revokes the copy and clears native reminders after %s', async mode => {
  expect(await admitOfflineCopy(true)).toBeTruthy()
  const request = vi.mocked(fetch)
  if (mode === 'whoami 403') request.mockResolvedValueOnce(new Response(null, { status: 403 }))
  else if (mode === 'login version') request.mockResolvedValueOnce(Response.json({ ...identity, loginVersion: 5 }))
  else {
    request.mockResolvedValueOnce(Response.json(identity))
    if (mode.includes('billing')) request.mockResolvedValueOnce(Response.json({ statusProof: 'proof' }))
    if (mode === 'invalid billing') request.mockResolvedValueOnce(Response.json({}))
    else request.mockResolvedValueOnce(new Response(null, { status: Number(mode.split(' ')[1]) }))
  }
  await coldStart()
  expect(auth().isAuthenticated).toBe(false)
  expect(readDesktopAdmission()).toBeNull()
  await expectWipe()
})

it.each([429, 500, 503])('does not use offline admission after an HTTP %d response', async status => {
  expect(await admitOfflineCopy(true)).toBeTruthy()
  vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status }))
  await coldStart()
  expect(auth().isAuthenticated).toBe(false)
  expect(offlineGeneration()).toBeTruthy()
})

it.each(['whoami', 'status proof'])('opens a verified copy read-only after a %s timeout', async step => {
  expect(await admitOfflineCopy(true)).toBeTruthy()
  if (step === 'status proof') vi.mocked(fetch).mockResolvedValueOnce(Response.json(identity))
  vi.mocked(fetch).mockRejectedValueOnce(new DOMException('Timed out', 'TimeoutError'))
  await coldStart()
  expect(auth().isAuthenticated).toBe(true)
  expect(auth().canWrite()).toBe(false)
  expect(readDesktopAdmission()).toEqual(marker)
})

describe('a 401 with a renewal grant at cold start', () => {
  const grant = 'grant-synthetic-0123456789'
  beforeEach(async () => {
    const account = { user: { username: identity.username }, serverUrl: server, authToken: 'synthetic', refreshToken: grant } as any
    vi.mocked(core.restoreSession).mockResolvedValue(account)
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { locks: { request: (_name: string, _options: unknown, run: () => unknown) => run() } }))
    expect(await admitOfflineCopy(true)).toBeTruthy()
  })
  const refreshAnswer = (answer: () => Response | Promise<Response>) => vi.mocked(fetch).mockImplementation(async input => {
    if (String(input).endsWith('/api/v1/authentication/refresh_session/')) return answer()
    throw new TypeError('Offline')
  })

  it.each([
    ['503', () => new Response(null, { status: 503 })],
    ['429', () => new Response(null, { status: 429 })],
    ['a malformed 200', () => new Response(new Uint8Array([0xc1]), { status: 200 })],
  ])('does not open the copy when the renewal gets %s', async (_name, answer) => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 401 }))
    refreshAnswer(answer)
    await coldStart()
    expect(auth().isAuthenticated).toBe(false)
    expect(offlineGeneration()).toBeTruthy()
  })

  it('opens the copy read-only when the renewal request gets no answer', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 401 }))
    refreshAnswer(() => { throw new TypeError('Offline') })
    await coldStart()
    expect(auth().isAuthenticated).toBe(true)
    expect(auth().canWrite()).toBe(false)
  })

  it('opens the copy read-only with the renewed session when the re-check times out', async () => {
    vi.spyOn(core, 'refreshSession').mockResolvedValue({ token: 'renewed', refreshToken: 'grant-renewed-0123456789' })
    vi.spyOn(core, 'saveSession').mockResolvedValue('saved-renewed')
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockRejectedValueOnce(new DOMException('Timed out', 'TimeoutError'))
    await coldStart()
    expect(await secureGet('etebase_session', { storedOnly: true })).toBe('saved-renewed')
    expect(auth().isAuthenticated).toBe(true)
    expect(auth().canWrite()).toBe(false)
  })
})

it.each(['proof 500', 'billing 503', 'proof 429'])('does not open a cached session on %s', async mode => {
  expect(await admitOfflineCopy(true)).toBeTruthy()
  const request = vi.mocked(fetch).mockResolvedValueOnce(Response.json(identity))
  if (mode === 'billing 503') request.mockResolvedValueOnce(Response.json({ statusProof: 'proof' }))
  request.mockResolvedValueOnce(new Response(null, { status: Number(mode.split(' ')[1]) }))
  await coldStart()
  expect(auth().isAuthenticated).toBe(false)
  expect(offlineGeneration()).toBeTruthy()
})
