import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSyncedPreferences, serializePreferences, type SyncedPreferenceValues } from '@silentsuite/core'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { DISPLAY_VERSION, MS_PER_DAY } from '@/app/lib/constants'
import { FEEDBACK_PROMPT_START_DELAY_MS } from '@/app/lib/feedback-prompt'
import { useFreeSelection } from '@/app/lib/hosted-plan'
import { getAccountEpoch } from '@/app/lib/account-epoch'
import { resetSessionPopupForTests } from '@/app/lib/session-popup'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'
import { usePreferencesSyncStore } from '@/app/stores/use-preferences-sync-store'
import { FEEDBACK_PROMPT_CHECK_MS, FeedbackPrompt } from '../feedback-prompt'
import { NowFreeDialog } from '../now-free-dialog'
import { ReleaseNotesDialog } from '../release-notes-dialog'

vi.mock('@/release-notes/current.json', () => ({
  default: { en: { changes: ['A web change.'], experimental: [] } },
}))
const nav = vi.hoisted(() => ({ pathname: '/calendar', push: vi.fn() }))
vi.mock('next/navigation', () => ({ usePathname: () => nav.pathname, useRouter: () => ({ push: nav.push }) }))
vi.mock('@/app/lib/secure-storage', async (original) => ({
  ...await original<typeof import('@/app/lib/secure-storage')>(),
  secureGet: vi.fn(async () => 'saved-session'),
}))
const proof = vi.hoisted(() => vi.fn())
vi.mock('@/app/lib/etebase-auth', () => ({ issueBillingLinkProof: proof }))
const bundle = vi.hoisted(() => ({ android: false, desktop: false }))
vi.mock('@/app/lib/android-bundle', async (original) => ({
  ...await original<typeof import('@/app/lib/android-bundle')>(),
  get isAndroidBundle() { return bundle.android },
}))
vi.mock('@/app/lib/desktop-bundle', async (original) => ({
  ...await original<typeof import('@/app/lib/desktop-bundle')>(),
  get isDesktopBundle() { return bundle.desktop },
}))

const TITLE = 'SilentSuite is now free'
const TEXT = 'Keep using SilentSuite on the Free plan. No card and no time limit. Free includes one calendar, one task list, one address book, one notebook with up to 10 notes, one collection shared with you and limited storage. Your extra collections and notes stay readable. Other collections shared with you pause. Your encrypted shares and external shares also pause. You can still sync desktop apps through Bridge.'
const TRIAL = ' Your trial stays active until it ends.'
const NOW = 1_800_000_000_000

const user = { id: 'now-free-user', email: 'user@example.com', planId: 'free', isAdmin: false }
const ended = { status: 'trialing', trialPath: '7day', trial: { active: false }, freeOffer: true }
const running = { ...ended, trial: { active: true } }
const pushNow = vi.fn(async () => true)

type Answer = { status?: number; body?: unknown } | Error
let subscription: Record<string, unknown> | Error
let move: () => Promise<Answer>

const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
  const answer: Answer = String(url).endsWith('/subscription/continue-free') ? await move()
    : subscription instanceof Error ? subscription : { body: subscription }
  if (answer instanceof Error) throw answer
  const { status = 200, body } = answer
  return { ok: status < 400, status, json: async () => body }
})
const calls = (path: string) => fetchMock.mock.calls.filter(([url]) => String(url).endsWith(path))

/** Reads the account's subscription through the store, as the app does on every page load. */
async function readSubscription(body: Record<string, unknown> | Error) {
  subscription = body
  await act(() => useAuthStore.getState().fetchSubscription())
}

async function loadPreferences(values: Partial<SyncedPreferenceValues> = {}) {
  const content = serializePreferences(createSyncedPreferences({ lastSeenReleaseNotes: DISPLAY_VERSION, ...values }))
  await act(() => usePreferencesSyncStore.getState().loadFromRemote([{ uid: 'preferences', content }]))
}

const dialog = () => screen.queryByRole('dialog')

beforeEach(() => {
  bundle.android = false
  bundle.desktop = false
  nav.pathname = '/calendar'
  nav.push.mockClear()
  proof.mockReset().mockResolvedValue('link-proof')
  fetchMock.mockClear()
  vi.stubGlobal('fetch', fetchMock)
  useFreeSelection.setState(useFreeSelection.getInitialState())
  localStorage.clear()
  resetSessionPopupForTests()
  pushNow.mockClear()
  useAuthStore.setState({ user, isAuthenticated: true, subscriptionStatus: null, hostedPlan: null, freeOffer: null })
  usePreferencesSyncStore.getState().destroy()
  usePreferencesStore.getState().resetSyncedPreferences()
  usePreferencesSyncStore.setState({ pushNow })
  useEtebaseStore.setState({ account: {} })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

async function open(body: Record<string, unknown> = ended) {
  const view = renderWithIntl(<NowFreeDialog />)
  await readSubscription(body)
  await loadPreferences()
  return view
}
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }))

describe('free plan offer', () => {
  it.each([['ended', ended, TEXT], ['running', running, TEXT + TRIAL]])('explains the limits when the trial is %s', async (_state, body, text) => {
    renderWithIntl(<NowFreeDialog />)
    await readSubscription(body)
    expect(dialog()).toBeNull()
    await loadPreferences()
    expect(screen.getByRole('dialog', { name: TITLE })).toHaveAccessibleDescription(text)
    expect(calls('/continue-free')).toHaveLength(0)
  })

  it.each([
    ['no offer', { ...ended, freeOffer: undefined }],
    ['offer false', { ...ended, freeOffer: false }],
    ['offer of another type', { ...ended, freeOffer: 'true' }],
    ['paying Premium', { status: 'active', hostedPlan: 'premium', trialPath: '30day', trial: { active: false } }],
    ['30-day card trial', { status: 'trialing', hostedPlan: 'premium', trialPath: '30day', trial: { active: true } }],
    ['unreachable Billing', new TypeError('offline')],
  ])('shows nothing for: %s', async (_label, body) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    renderWithIntl(<NowFreeDialog />)
    await readSubscription(body)
    await loadPreferences()
    expect(dialog()).toBeNull()
  })

  it.each(['android', 'desktop', 'the subscription page'])('shows nothing on: %s', async (where) => {
    if (where === 'android' || where === 'desktop') {
      await readSubscription(ended)
      bundle[where] = true
      renderWithIntl(<NowFreeDialog />)
      await loadPreferences()
    } else {
      nav.pathname = '/settings/subscription'
      await open()
    }
    expect(dialog()).toBeNull()
  })

  it.each(['Not now', 'Close', 'Escape', 'backdrop'])('is saved as seen, without moving, when dismissed with %s', async (action) => {
    const { container } = await open()
    if (action === 'Escape') fireEvent.keyDown(document, { key: 'Escape' })
    else if (action === 'backdrop') fireEvent.click(container.querySelector('.backdrop-blur-sm')!)
    else press(action)

    expect(dialog()).toBeNull()
    expect(pushNow).toHaveBeenCalledTimes(1)
    expect(usePreferencesStore.getState().toSyncedPreferences().fields.nowFreeNoticeSeen.value).toBe(true)
    expect(calls('/continue-free')).toHaveLength(0)
  })

  it('stays closed on another device', async () => {
    renderWithIntl(<NowFreeDialog />)
    await loadPreferences({ nowFreeNoticeSeen: true })
    await readSubscription(ended)
    expect(dialog()).toBeNull()
  })
})

describe('continue on Free', () => {
  const free = { status: 'none', hostedPlan: 'free', trial: { active: false } }

  it('sends one proof-bound request, stays open while it runs, then closes and reads the subscription again', async () => {
    let answer!: (value: Answer) => void
    move = () => new Promise((resolve) => { answer = resolve })
    await open()
    press('Continue on Free')
    const busy = await screen.findByRole('button', { name: 'Switching…' })
    expect(busy).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Not now' })).toBeDisabled()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(dialog()).not.toBeNull()
    await waitFor(() => expect(calls('/continue-free')).toHaveLength(1))
    expect(proof).toHaveBeenCalledWith('saved-session')
    expect(calls('/continue-free')[0]![1]).toEqual({
      method: 'POST', credentials: 'include',
      headers: { 'Content-Type': 'application/json', 'X-Account-Id': user.id },
      body: JSON.stringify({ etebaseLinkProof: 'link-proof' }),
    })

    subscription = free
    await act(async () => { answer({ body: { hostedPlan: 'free' } }) })
    expect(dialog()).toBeNull()
    expect(usePreferencesStore.getState().nowFreeNoticeSeen).toBe(true)
    await waitFor(() => expect(useAuthStore.getState()).toMatchObject({ hostedPlan: 'free', freeOffer: null }))
  })

  it.each([
    ['opens the chooser with two calendars', 'free', ['a', 'b'], true],
    ['stays on the page with one calendar', 'free', ['a'], false],
    ['stays on the page while the trial keeps Premium', 'premium', ['a', 'b'], false],
  ])('%s', async (_label, hostedPlan, owned, opens) => {
    move = async () => ({ body: { hostedPlan } })
    useEtebaseStore.setState({ collections: { ...useEtebaseStore.getInitialState().collections, tasks: owned.map((uid) => ({ uid })) } })
    await open()
    subscription = { ...free, hostedPlan }
    press('Continue on Free')
    await waitFor(() => expect(dialog()).toBeNull())
    expect(nav.push).not.toHaveBeenCalled()
    act(() => useFreeSelection.setState({ epoch: getAccountEpoch(), notes: null, usage: {
      revision: 1, storagePercent: 1, ownedCollections: owned, editableCollections: ['a'], incomingCollections: [],
    } }))
    expect(nav.push.mock.calls).toEqual(opens ? [['/settings/subscription']] : [])
  })

  it.each([
    ['a temporary failure', async () => ({ status: 503 })],
    ['a lost connection', async () => new TypeError('offline')],
    ['an unconfirmed answer', async () => ({ body: {} })],
  ])('keeps the pop-up open after %s and allows another try', async (_label, answer) => {
    move = answer
    await open()
    press('Continue on Free')
    expect(await screen.findByRole('alert')).toHaveTextContent("That didn't work. Please try again.")
    expect(usePreferencesStore.getState().nowFreeNoticeSeen).toBe(false)
    move = async () => ({ body: { hostedPlan: 'free' } })
    press('Continue on Free')
    await waitFor(() => expect(dialog()).toBeNull())
  })

  it('fails without a request when the sync server gives no proof', async () => {
    proof.mockRejectedValue(new Error('no proof'))
    await open()
    press('Continue on Free')
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(calls('/continue-free')).toHaveLength(0)
  })

  it('closes and reads the subscription again when the offer is gone', async () => {
    move = async () => ({ status: 409 })
    await open()
    const reads = calls('/subscription').length
    subscription = { ...ended, freeOffer: undefined }
    press('Continue on Free')
    await waitFor(() => expect(dialog()).toBeNull())
    expect(calls('/subscription')).toHaveLength(reads + 1)
    expect(nav.push).not.toHaveBeenCalled()
  })

  it('says that it failed when Billing refuses but still offers the plan', async () => {
    move = async () => ({ status: 409 })
    await open()
    press('Continue on Free')
    expect(await screen.findByRole('alert')).toHaveTextContent("That didn't work. Please try again.")
    expect(dialog()).not.toBeNull()
    expect(usePreferencesStore.getState().nowFreeNoticeSeen).toBe(false)
  })

  it('ignores an answer that arrives for another account', async () => {
    let answer!: (value: Answer) => void
    move = () => new Promise((resolve) => { answer = resolve })
    await open()
    press('Continue on Free')
    await waitFor(() => expect(calls('/continue-free')).toHaveLength(1))
    act(() => useAuthStore.setState({ user: { ...user, id: 'someone-else' } }))
    await act(async () => { answer({ body: { hostedPlan: 'free' } }) })
    expect(usePreferencesStore.getState().nowFreeNoticeSeen).toBe(false)
  })
})

describe('one popup per page load', () => {
  const shell = <><FeedbackPrompt /><NowFreeDialog /><ReleaseNotesDialog /></>
  const due = { lastSeenReleaseNotes: '0.1.0', feedbackPromptFirstSeenAt: NOW - 20 * MS_PER_DAY }

  it("shows the free offer first; What's new waits for the next page load and no feedback card follows", async () => {
    vi.useFakeTimers({ now: NOW })
    const { unmount } = renderWithIntl(shell)
    await readSubscription(ended)
    await loadPreferences(due)
    expect(screen.getAllByRole('dialog')).toEqual([screen.getByRole('dialog', { name: TITLE })])

    press('Not now')
    await act(() => vi.advanceTimersByTimeAsync(FEEDBACK_PROMPT_START_DELAY_MS + 2 * FEEDBACK_PROMPT_CHECK_MS))
    expect(dialog()).toBeNull()
    expect(usePreferencesStore.getState().lastSeenReleaseNotes).toBe('0.1.0')

    unmount()
    resetSessionPopupForTests()
    renderWithIntl(shell)
    expect(screen.getByRole('dialog', { name: `What's new in ${DISPLAY_VERSION}` })).toBeInTheDocument()
  })

  it("waits for the next page load when What's new is already open", async () => {
    renderWithIntl(shell)
    await loadPreferences(due)
    const notes = screen.getByRole('dialog', { name: `What's new in ${DISPLAY_VERSION}` })
    await readSubscription(ended)
    expect(screen.getAllByRole('dialog')).toEqual([notes])
    fireEvent.click(screen.getByRole('button', { name: 'OK' }))
    expect(dialog()).toBeNull()
  })
})
