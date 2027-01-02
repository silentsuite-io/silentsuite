import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { afterEach, describe, expect, it, vi } from 'vitest'
import messages from '@/messages/en.json'
import { PendingSyncBanner } from '../PendingSyncBanner'
import { clearFailed } from '@/app/lib/offline-queue'
import { useCalendarStore } from '@/app/stores/use-calendar-store'
import { setSessionScope } from '@/app/lib/session-scope'

const syncState = {
  pendingQueueCount: 2,
  failedQueueCount: 1,
  isOnline: true,
  replayOfflineQueue: vi.fn(),
}

const getAll = vi.hoisted(() => vi.fn())
/** A sealed note edit that replay held. */
const HELD = { id: 'held-1', rev: 1, itemUid: 'note-1', collectionType: 'notes', collectionUid: 'notes-1', sealed: {}, held: 'retry-exhausted' }

const etebaseState = {
  account: {},
  accountFingerprint: 'account-fingerprint',
  collections: { notes: [] },
  domainLoadState: { notes: 'loaded' },
}

vi.mock('@/app/stores/use-sync-store', () => ({
  useSyncStore: (selector: (state: typeof syncState) => unknown) => selector(syncState),
}))

vi.mock('@/app/stores/use-etebase-store', () => ({
  useEtebaseStore: (selector: (state: typeof etebaseState) => unknown) => selector(etebaseState),
  isNotebookKnownDeleted: () => false,
}))

vi.mock('@/app/lib/offline-queue', () => ({
  MAX_QUEUE_SIZE: 2,
  MAX_RETRIES: 3,
  clearFailed: vi.fn(),
  retryFailed: vi.fn(),
  getStaleEntries: vi.fn().mockResolvedValue([{}]),
  // No held or legacy records here; the #744 notices have their own rendered test.
  getAll: getAll.mockResolvedValue([]),
  onCountChange: vi.fn(() => () => {}),
  isLegacyEntry: () => false,
  casStub: vi.fn(),
  dismissLegacy: vi.fn(),
}))

vi.mock('@/app/lib/account-epoch', () => ({
  AccountBoundaryChangedError: class AccountBoundaryChangedError extends Error {},
  getAccountEpoch: () => 1,
}))

describe('PendingSyncBanner', () => {
  it('uses contrasting foregrounds for every light and dark warning state', async () => {
    const { container } = renderWithIntl(<PendingSyncBanner />)

    const mainBanner = container.firstElementChild?.firstElementChild
    expect(mainBanner).not.toHaveAttribute('data-pending-count-only')
    expect(mainBanner).toHaveClass('text-amber-800', 'dark:text-amber-200')
    expect(screen.getByRole('button', { name: /retry/i })).toHaveClass(
      'text-amber-800',
      'dark:text-amber-300',
    )
    expect(screen.getByRole('button', { name: /discard/i })).toHaveClass(
      'text-red-800',
      'dark:text-red-400',
    )

    expect(screen.getByText(/Offline queue is full/i).parentElement).toHaveClass(
      'text-red-800',
      'dark:text-red-200',
    )

    await waitFor(() => {
      expect(screen.getByText(/pending for over 24 hours/i).parentElement).toHaveClass(
        'text-orange-800',
        'dark:text-orange-200',
      )
    })
  })

  it('asks once before it discards all failed changes', async () => {
    vi.mocked(clearFailed).mockClear()
    renderWithIntl(<PendingSyncBanner />)
    const discard = screen.getByRole('button', { name: 'Discard' })
    fireEvent.click(discard)
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Discard changes?' })).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(clearFailed).not.toHaveBeenCalled()

    fireEvent.click(discard)
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Discard' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    await waitFor(() => expect(clearFailed).toHaveBeenCalledOnce())
  })

  it('says the queue is full above the held changes, not below the part of the list in view', async () => {
    getAll.mockResolvedValue([HELD])
    try {
      renderWithIntl(<PendingSyncBanner />)
      const held = await screen.findByText(messages.SharedSync.heldTargetMissing)
      const full = screen.getByText(/Offline queue is full/i)
      expect(full.compareDocumentPosition(held) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    } finally {
      getAll.mockResolvedValue([])
    }
  })

  it('names a failed event edit and why it failed, but not one that only kept failing to send', async () => {
    useCalendarStore.setState({ events: [{ id: 'event-1', title: 'Dentist' }, { id: 'event-2', title: 'Lunch' }] as any })
    const failed = { type: 'update', collectionType: 'calendar', status: 'failed' }
    getAll.mockResolvedValue([
      { ...failed, id: 'failed-1', itemUid: 'event-1', retryCount: 0 },
      { ...failed, id: 'failed-2', itemUid: 'event-2', retryCount: 3 },
    ])
    try {
      renderWithIntl(<PendingSyncBanner />)
      const title = await screen.findByText('Dentist')
      expect(title.parentElement).toHaveTextContent(`Dentist · ${messages.SharedSync.changedElsewhere}`)
      expect(screen.queryByText('Lunch')).toBeNull()
    } finally {
      getAll.mockResolvedValue([])
      useCalendarStore.setState({ events: [] })
    }
  })

  describe('where the waiting changes are kept', () => {
    afterEach(() => act(() => setSessionScope(null)))

    it('asks to keep the tab open when the device is not remembered', () => {
      setSessionScope('tab')
      renderWithIntl(<PendingSyncBanner />)
      expect(screen.getByText(/keep this tab open/)).toBeInTheDocument()
    })

    // Without a space on each side of the dot, the last word of the count and the first of the new words
    // cannot wrap apart, and German and Italian run out of the banner at 200% text.
    it('leaves a place to wrap on both sides of the dot before those words', () => {
      setSessionScope('tab')
      renderWithIntl(<PendingSyncBanner />)
      expect(screen.getByText(/keep this tab open/).parentElement?.textContent).toContain(' · keep this tab open')
    })

    it.each(['device', null] as const)('does not say so when the scope is %s', (scope) => {
      setSessionScope(scope)
      renderWithIntl(<PendingSyncBanner />)
      expect(screen.queryByText(/this tab/)).toBeNull()
    })

    it('says so above held changes when nothing else waits', async () => {
      syncState.pendingQueueCount = 0
      syncState.failedQueueCount = 0
      getAll.mockResolvedValue([HELD])
      try {
        setSessionScope('tab')
        renderWithIntl(<PendingSyncBanner />)
        expect(await screen.findByText('These changes can be lost if you close this tab.')).toBeInTheDocument()
        act(() => setSessionScope('device'))
        expect(screen.queryByText(/this tab/)).toBeNull()
      } finally {
        syncState.pendingQueueCount = 2
        syncState.failedQueueCount = 1
        getAll.mockResolvedValue([])
      }
    })

    it('follows the scope while the banner is open', () => {
      renderWithIntl(<PendingSyncBanner />)
      act(() => setSessionScope('tab'))
      expect(screen.getByText(/keep this tab open/)).toBeInTheDocument()
      act(() => setSessionScope('device'))
      expect(screen.queryByText(/this tab/)).toBeNull()
    })
  })
})
