import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, render, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { NextIntlClientProvider } from 'next-intl'
import { getMessagesForLocale } from '@/i18n/messages'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { getAccountEpoch, bumpAccountEpoch } from '@/app/lib/account-epoch'
import { recordSyncOutcome } from '@/app/lib/sync-activity'
import { PullToRefresh } from '../PullToRefresh'
import { SyncIndicator as Indicator } from '../SyncIndicator'
import { HoverText } from '../hover-text'
import type { SyncStatus } from '@silentsuite/core'

const native = vi.hoisted(() => ({ android: false }))
vi.mock('@/app/lib/android-bundle', async (original) => ({
  ...await original<typeof import('@/app/lib/android-bundle')>(),
  get isAndroidBundle() { return native.android },
}))
// Mock the sync store
const mockSyncState = {
  syncStatus: 'synced' as SyncStatus,
  lastSyncedAt: null as Date | null,
  error: null as string | null,
  pendingQueueCount: 0,
  heldQueueCount: 0,
  partialLoad: false,
  isOnline: true,
  simulateSyncCycle: vi.fn(),
}
const mockPreferenceState = { integrity: 'valid' as 'valid' | 'failed' }

vi.mock('@/app/stores/use-sync-store', () => ({
  useSyncStore: (selector: (s: typeof mockSyncState) => unknown) => selector(mockSyncState),
}))
vi.mock('@/app/stores/use-preferences-sync-store', () => ({
  usePreferencesSyncStore: (selector: (s: typeof mockPreferenceState) => unknown) => selector(mockPreferenceState),
}))

vi.mock('@/app/lib/format-time-ago', () => ({
  formatTimeAgo: () => 'just now',
}))

// The page's one hover text shows what the indicator says.
const SyncIndicator = () => <><HoverText /><Indicator /></>
const hoverText = () => screen.queryByTestId('hover-text')?.textContent ?? null
function point(type: 'pointerover' | 'pointerdown', target: Element, pointerType = 'mouse') {
  const event = new MouseEvent(type, { bubbles: true })
  Object.defineProperty(event, 'pointerType', { value: pointerType })
  act(() => { target.dispatchEvent(event) })
}
async function hover(target: Element) {
  point('pointerover', target)
  await waitFor(() => expect(hoverText()).not.toBeNull(), { timeout: 2000 })
}

describe('SyncIndicator', () => {
  beforeEach(() => {
    native.android = false
    mockSyncState.syncStatus = 'synced'
    mockSyncState.lastSyncedAt = null
    mockSyncState.error = null
    mockSyncState.pendingQueueCount = 0
    mockSyncState.heldQueueCount = 0
    mockSyncState.partialLoad = false
    mockSyncState.simulateSyncCycle.mockClear()
    mockPreferenceState.integrity = 'valid'
    sessionStorage.clear()
  })

  it('renders synced status with emerald color', () => {
    mockSyncState.syncStatus = 'synced'
    renderWithIntl(<SyncIndicator />)
    const dot = screen.getByRole('status')
    expect(dot).toHaveAttribute('aria-label', 'Sync status: synced')
    expect(dot.className).toContain('bg-success-500')
  })

  it('offers a report after two failed attempts and hides the link offline, after recovery and for a new account', () => {
    const epoch = bumpAccountEpoch()
    useAuthStore.setState({ isAuthenticated: true })
    recordSyncOutcome(epoch, 'sync_init_failed')
    const { rerender } = renderWithIntl(<SyncIndicator />)
    expect(screen.queryByRole('link', { name: 'Report this problem' })).toBeNull()
    act(() => recordSyncOutcome(epoch, 'sync_failed'))
    expect(screen.getByRole('link', { name: 'Report this problem' })).toHaveAttribute('href', '/settings/report?reason=sync')
    mockSyncState.isOnline = false
    rerender(<SyncIndicator />)
    expect(screen.queryByRole('link', { name: 'Report this problem' })).toBeNull()
    mockSyncState.isOnline = true
    mockSyncState.syncStatus = 'offline'
    rerender(<SyncIndicator />)
    expect(screen.queryByRole('link', { name: 'Report this problem' })).toBeNull()
    mockSyncState.syncStatus = 'synced'
    act(() => recordSyncOutcome(epoch, 'success'))
    expect(screen.queryByRole('link', { name: 'Report this problem' })).toBeNull()
    bumpAccountEpoch()
    act(() => recordSyncOutcome(epoch, 'sync_failed'))
    expect(screen.queryByRole('link', { name: 'Report this problem' })).toBeNull()
    useAuthStore.setState({ isAuthenticated: false })
  })

  it('renders syncing status with amber color', () => {
    mockSyncState.syncStatus = 'syncing'
    renderWithIntl(<SyncIndicator />)
    const dot = screen.getByRole('status')
    expect(dot).toHaveAttribute('aria-label', 'Sync status: syncing')
    expect(dot.className).toContain('bg-amber-400')
  })

  it('renders a synced warning affordance when partial load is active', () => {
    mockSyncState.syncStatus = 'synced'
    mockSyncState.partialLoad = true
    renderWithIntl(<SyncIndicator />)
    const dot = screen.getByRole('status')
    expect(dot).toHaveAttribute('aria-label', 'Sync status: synced with warning')
    expect(dot.className).toContain('bg-amber-400')
  })

  it('never shows synced green while kept changes wait for the user', () => {
    mockSyncState.syncStatus = 'synced'
    mockSyncState.heldQueueCount = 2
    renderWithIntl(<SyncIndicator />)
    const dot = screen.getByRole('status')
    expect(dot).toHaveAttribute('aria-label', 'Sync status: changes need your attention')
    expect(dot.className).not.toContain('bg-emerald-500')
    expect(dot.className).toContain('bg-amber-400')
    expect(screen.getByText('2 need attention')).toHaveClass('hidden', '[@container(min-width:46rem)]:inline')
    expect(document.body.textContent).not.toMatch(/not on the server/i)
  })

  it('keeps the error state ahead of kept changes', () => {
    mockSyncState.syncStatus = 'error'
    mockSyncState.heldQueueCount = 2
    renderWithIntl(<SyncIndicator />)
    expect(screen.getByRole('status')).toHaveAttribute('aria-label', 'Sync status: error')
    expect(screen.getByRole('status').className).toContain('bg-red-500')
  })

  it('shows the age of an admitted offline copy while disconnected', async () => {
    mockSyncState.syncStatus = 'offline'
    mockSyncState.lastSyncedAt = new Date()
    useEtebaseStore.setState({ offlineReplayBlocked: true })
    try {
      renderWithIntl(<SyncIndicator />)
      await hover(screen.getByRole('status'))
      expect(screen.getByText('Offline. Changes saved locally. · Synced just now')).toBeInTheDocument()
    } finally { act(() => useEtebaseStore.setState({ offlineReplayBlocked: undefined })) }
  })

  it('renders offline status with gray color', () => {
    mockSyncState.syncStatus = 'offline'
    renderWithIntl(<SyncIndicator />)
    const dot = screen.getByRole('status')
    expect(dot).toHaveAttribute('aria-label', 'Sync status: offline')
    expect(dot.className).toContain('bg-gray-400')
  })

  it('renders error status with red color', () => {
    mockSyncState.syncStatus = 'error'
    renderWithIntl(<SyncIndicator />)
    const dot = screen.getByRole('status')
    expect(dot).toHaveAttribute('aria-label', 'Sync status: error')
    expect(dot.className).toContain('bg-red-500')
  })

  it('does not render diagnostics copy in the app chrome', () => {
    mockSyncState.syncStatus = 'error'
    sessionStorage.setItem('silentsuite.restore-diagnostics.v1', JSON.stringify({
      version: 1,
      source: 'restore',
      generatedAtMs: 1,
      etebaseHost: 'server.silentsuite.io',
      billingHost: 'api.silentsuite.io',
      failedPhase: 'restoreSession',
      entries: [{ phase: 'restoreSession', status: 'failed', errorName: 'Error' }],
    }))

    renderWithIntl(<SyncIndicator />)

    expect(screen.queryByRole('button', { name: 'Copy sync restore diagnostics' })).toBeNull()
    expect(screen.queryByText('Copy diagnostics')).toBeNull()
  })

  it('clicking sync button triggers simulateSyncCycle when available', () => {
    mockSyncState.syncStatus = 'synced'
    renderWithIntl(<SyncIndicator />)
    const button = screen.getByRole('button', { name: 'Sync now' })
    fireEvent.click(button)
    expect(mockSyncState.simulateSyncCycle).toHaveBeenCalledTimes(1)
  })

  it('requests the app and all enabled Android types once per header tap or pull', async () => {
    native.android = true
    const port = Object.assign(new EventTarget(), { postMessage: vi.fn((raw: string) => {
      const { version, id } = JSON.parse(raw)
      port.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ version, id, ok: true, result: null }) }))
    }) })
    vi.stubGlobal('silentSuiteAndroidSettings', port)
    try {
      renderWithIntl(<><SyncIndicator /><main id="main-content"><PullToRefresh><div>List</div></PullToRefresh></main></>)
      const list = screen.getByText('List')
      expect(port.postMessage).toHaveBeenCalledTimes(1)
      expect(JSON.parse(port.postMessage.mock.calls[0]![0]).operation).toBe('readNavigation')
      port.postMessage.mockClear()
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Sync now' })) })
      const arrows = screen.getByRole('button', { name: 'Sync now' }).querySelector('svg')!
      expect(arrows).toHaveClass('android-sync-turn')
      expect(port.postMessage).toHaveBeenCalledTimes(1)
      expect(mockSyncState.simulateSyncCycle).toHaveBeenCalledTimes(1)
      fireEvent.touchStart(list, { touches: [{ clientX: 10, clientY: 10 }] })
      fireEvent.touchMove(list, { touches: [{ clientX: 10, clientY: 180 }] })
      await act(async () => { fireEvent.touchEnd(list) })
      expect(mockSyncState.simulateSyncCycle).toHaveBeenCalledTimes(2)
      expect(port.postMessage).toHaveBeenCalledTimes(2)
      for (const [raw] of port.postMessage.mock.calls) {
        expect(JSON.parse(raw)).toMatchObject({ operation: 'syncAll', args: {} })
      }
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it.each([
    [true, 0, 'Sync status: synced with warning'],
    [false, 1, 'Sync status: changes need your attention'],
  ] as const)('keeps the Android warning unchanged through a poll (partial=%s, held=%s)', (partial, held, label) => {
    native.android = true
    mockSyncState.partialLoad = partial
    mockSyncState.heldQueueCount = held
    const view = renderWithIntl(<SyncIndicator />)
    const live = screen.getByRole('status')
    expect(live).toHaveTextContent(label)
    const text = live.firstChild
    for (const status of ['syncing', 'synced'] as const) {
      mockSyncState.syncStatus = status
      view.rerender(<SyncIndicator />)
      expect(live).toHaveTextContent(label)
      expect(live.firstChild).toBe(text)
    }
  })

  it('announces Android sync warnings in the existing live region and clears them on recovery', () => {
    native.android = true
    const view = renderWithIntl(<SyncIndicator />)
    const live = screen.getByRole('status')
    expect(live).toBeEmptyDOMElement()
    mockSyncState.partialLoad = true
    view.rerender(<SyncIndicator />)
    expect(live).toHaveTextContent('Sync status: synced with warning')
    mockSyncState.heldQueueCount = 1
    view.rerender(<SyncIndicator />)
    expect(live).toHaveTextContent('Sync status: changes need your attention')
    mockSyncState.syncStatus = 'error'
    view.rerender(<SyncIndicator />)
    expect(live).toHaveTextContent('Sync status: error')
    mockSyncState.syncStatus = 'synced'
    mockSyncState.heldQueueCount = 0
    mockSyncState.partialLoad = false
    view.rerender(<SyncIndicator />)
    expect(live).toBeEmptyDOMElement()
  })

  it('pulses the Android dot once for device and app sync, and says it once', async () => {
    native.android = true
    let label = 'SETTLING'
    const port = Object.assign(new EventTarget(), { postMessage(raw: string) {
      const { version, id } = JSON.parse(raw)
      const result = { calendar: { mode: 'webOnly' }, tasks: { mode: 'both', label: 'SYNCED' }, contacts: { mode: 'androidOnly', label } }
      port.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ version, id, ok: true, result }) }))
    } })
    vi.stubGlobal('silentSuiteAndroidSettings', port)
    try {
      mockSyncState.syncStatus = 'synced'
      const view = renderWithIntl(<SyncIndicator />)
      expect(await screen.findByRole('img', { name: 'Sync status: syncing' })).toHaveClass('motion-safe:animate-pulse', 'ring-4')
      expect(screen.getByRole('status')).toHaveTextContent('Finishing sync…')
      view.unmount()
      mockSyncState.syncStatus = 'error'
      const failing = renderWithIntl(<SyncIndicator />)
      await act(async () => { window.dispatchEvent(new Event('systemsyncchange')) })
      expect(screen.getByRole('img', { name: 'Sync status: error' })).not.toHaveClass('ring-4')
      expect(screen.getByRole('status')).toHaveTextContent('Sync status: error')
      failing.unmount()
      mockSyncState.syncStatus = 'synced'
      const restored = renderWithIntl(<SyncIndicator />)
      expect(await screen.findByRole('img', { name: 'Sync status: syncing' })).toBeVisible()
      // A restored session replaces the epoch the header was mounted under.
      bumpAccountEpoch()
      label = 'SYNCED'
      await act(async () => { window.dispatchEvent(new Event('systemsyncchange')) })
      expect(screen.getByRole('img', { name: 'Sync status: synced' })).not.toHaveClass('ring-4')
      expect(screen.getByRole('status')).toBeEmptyDOMElement()
      restored.unmount()
      mockSyncState.syncStatus = 'syncing'
      renderWithIntl(<SyncIndicator />)
      expect(await screen.findByRole('img', { name: 'Sync status: syncing' })).toHaveClass('ring-4')
      expect(document.querySelector('.animate-spin')).toBeNull()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('ignores nested scrolling, horizontal swipes, short pulls and cancellation', () => {
    native.android = true
    renderWithIntl(<><SyncIndicator /><main id="main-content"><div><span>List</span></div></main></>)
    const list = screen.getByText('List')
    function pull(x: number, y: number, cancel = false) {
      fireEvent.touchStart(list, { touches: [{ clientX: 0, clientY: 0 }] })
      fireEvent.touchMove(list, { touches: [{ clientX: x, clientY: y }] })
      if (cancel) fireEvent.touchCancel(list)
      fireEvent.touchEnd(list)
    }
    list.parentElement!.scrollTop = 40
    pull(0, 180)
    list.parentElement!.scrollTop = 0
    pull(220, 180)
    pull(0, 80)
    pull(0, 180, true)
    document.body.classList.add('is-drag-moving')
    try { pull(0, 180) } finally { document.body.classList.remove('is-drag-moving') }
    expect(mockSyncState.simulateSyncCycle).not.toHaveBeenCalled()
  })

  it('shows a privacy-safe preference warning with the keyboard-accessible retry action', () => {
    mockPreferenceState.integrity = 'failed'
    renderWithIntl(<SyncIndicator />)

    const warning = screen.getByRole('status', { name: 'Account preferences could not be verified' })
    expect(warning).toBeInTheDocument()
    expect(warning).not.toHaveClass('hidden')
    expect(screen.getByText('!', { selector: '[aria-hidden="true"]' })).toBeInTheDocument()
    const retry = screen.getByRole('button', { name: 'Sync now' })
    retry.focus()
    expect(retry).toHaveFocus()
    expect(document.body.textContent).not.toMatch(/item|account-a|24h/i)
  })

  it('translates the sync store error codes in the tooltip and passes other text through', async () => {
    mockSyncState.syncStatus = 'error'
    mockSyncState.error = 'Sync failed'
    const view = render(<SyncIndicator />, {
      wrapper: ({ children }) => (
        <NextIntlClientProvider locale="de" messages={getMessagesForLocale('de')}>{children}</NextIntlClientProvider>
      ),
    })
    await hover(screen.getByRole('status'))
    expect(screen.getByText('Synchronisierung fehlgeschlagen')).toBeInTheDocument()
    view.unmount()

    mockSyncState.error = 'Unrecognised detail'
    const english = renderWithIntl(<SyncIndicator />)
    await hover(screen.getByRole('status'))
    expect(screen.getByText('Unrecognised detail')).toBeInTheDocument()
    english.unmount()

    // An inherited object property name is ordinary text, not a translation key.
    mockSyncState.error = 'constructor'
    renderWithIntl(<SyncIndicator />)
    await hover(screen.getByRole('status'))
    expect(screen.getByText('constructor')).toBeInTheDocument()
  })

  it('names the button and the status in one text', async () => {
    renderWithIntl(<SyncIndicator />)
    await hover(screen.getByRole('button', { name: 'Sync now' }))
    expect(hoverText()).toBe('Sync now\nSynced')
  })

  it('takes the keyboard text away when a sync turns the focused button off', async () => {
    const view = renderWithIntl(<SyncIndicator />)
    const button = screen.getByRole('button', { name: 'Sync now' })
    const focus = async () => {
      act(() => button.blur())
      fireEvent.keyDown(document.body, { key: 'Tab' })
      act(() => button.focus())
      await waitFor(() => expect(hoverText()).toBe('Sync now\nSynced'))
    }
    await focus()
    fireEvent.keyDown(button, { key: 'Enter' })
    expect(hoverText()).toBeNull()

    // An automatic sync. Chromium moves the focus to the page then, without a blur.
    await focus()
    mockSyncState.syncStatus = 'syncing'
    view.rerender(<SyncIndicator />)
    expect(button).toBeDisabled()
    await waitFor(() => expect(hoverText()).toBeNull())
  })

  it('says only the status to a tap, which has no other place on a phone', async () => {
    renderWithIntl(<SyncIndicator />)
    const button = screen.getByRole('button', { name: 'Sync now' })
    point('pointerdown', button, 'touch')
    fireEvent.mouseEnter(button)
    await waitFor(() => expect(hoverText()).toBe('Synced'))
    point('pointerdown', document.body, 'touch')
    expect(hoverText()).toBeNull()
  })
})
