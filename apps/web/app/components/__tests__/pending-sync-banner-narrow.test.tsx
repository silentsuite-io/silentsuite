import { screen } from '@testing-library/react'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import messages from '../../../messages/en.json'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// N397: on a 320x568 phone a held-changes row squeezed its message into a 96 px column beside the buttons and the
// banner grew to 258 px, leaving the note list 4 px tall. Each row that has buttons now wraps its icon and message
// as one item with a minimum line length (as the partial-load banner does, #1533), so the buttons move below the
// message when they do not fit, and the stack of rows is capped with its own scroll. These tests pin the classes;
// the pixels are measured in a browser (N397 probe).

const syncState = { pendingQueueCount: 0, failedQueueCount: 0, isOnline: true, replayOfflineQueue: vi.fn(), simulateSyncCycle: vi.fn() }
const etebaseState = {
  account: {},
  accountFingerprint: 'account-narrow',
  collections: { notes: [] as { uid: string; accessLevel?: number }[] },
  domainLoadState: { notes: 'loaded' },
}
const queue = vi.hoisted(() => ({ records: [] as unknown[], unreadable: false }))

vi.mock('@/app/stores/use-sync-store', () => ({
  useSyncStore: (selector: (state: typeof syncState) => unknown) => selector(syncState),
}))
vi.mock('@/app/stores/use-etebase-store', () => ({
  useEtebaseStore: (selector: (state: typeof etebaseState) => unknown) => selector(etebaseState),
  isNotebookKnownDeleted: () => false,
}))
vi.mock('@/app/lib/offline-queue', () => ({
  MAX_QUEUE_SIZE: 100,
  clearFailed: vi.fn(),
  retryFailed: vi.fn(),
  getStaleEntries: vi.fn().mockResolvedValue([]),
  getAll: vi.fn(async () => {
    if (queue.unreadable) throw new DOMException('closed', 'AbortError')
    return queue.records
  }),
  onCountChange: vi.fn(() => () => {}),
  isLegacyEntry: () => false,
  casStub: vi.fn(),
  dismissLegacy: vi.fn(),
}))

import { useKeptChangesStore } from '@/app/lib/kept-changes'
import { PendingSyncBanner } from '../PendingSyncBanner'

const { heldBaseChanged, heldUnlisted, retry, discard } = messages.SharedSync

function heldRecord(id: string) {
  return {
    id,
    type: 'sealed-update',
    collectionType: 'notes',
    collectionUid: 'writable',
    itemUid: `note-${id}`,
    sealed: { iv: [1], ct: [1] },
    rev: 1,
    held: 'base-changed',
    createdAt: 1,
    retryCount: 0,
    status: 'pending',
    accountFingerprint: 'account-narrow',
  }
}

/**
 * The row a message sits in: its first child is the item that holds the icon and the message, and the buttons are
 * the row's other children, so `flex-wrap` can move them below the item when they do not fit beside it.
 */
function expectNarrowRow(message: HTMLElement, firstButtonName: string | RegExp) {
  const row = message.closest<HTMLElement>('div.rounded-lg')!
  const item = row.firstElementChild as HTMLElement
  const button = screen.getAllByRole('button', { name: firstButtonName }).find((candidate) => row.contains(candidate))!
  // flex-1 alone has a basis of 0, so the message shrank to its longest word beside the buttons. A basis of the icon,
  // the gap and 12rem of message keeps it readable and lets flex-wrap move the buttons to a second line.
  expect(item).toHaveClass('min-w-0', 'flex-[1_1_13.5rem]', 'flex', 'items-center', 'gap-2')
  expect(item).toContainElement(message)
  expect(item.querySelector('svg')).not.toBeNull()
  expect(item.className).not.toContain('flex-1 ')
  expect(item).not.toContainElement(button)
  expect(row).toContainElement(button)
  expect(row).toHaveClass('flex-wrap')
}

describe('PendingSyncBanner on a narrow screen (N397)', () => {
  beforeEach(() => {
    syncState.pendingQueueCount = 0
    syncState.failedQueueCount = 0
    etebaseState.collections.notes = [{ uid: 'writable', accessLevel: 2 }]
    queue.records = []
    queue.unreadable = false
    useKeptChangesStore.setState({ unreadable: null, changed: null })
  })

  it('T1: a held row wraps its icon and message as one item, with the buttons outside it', async () => {
    queue.records = [heldRecord('held-1')]
    renderWithIntl(<PendingSyncBanner />)

    const message = await screen.findByText(heldBaseChanged)
    expectNarrowRow(message.parentElement!, retry)
  })

  it('T2: the pending or failed row wraps its icon and message the same way', () => {
    syncState.failedQueueCount = 2
    renderWithIntl(<PendingSyncBanner />)

    expectNarrowRow(screen.getByText('2 failed').parentElement!, retry)
  })

  it('T2: the row for a list that cannot be read wraps its icon and message the same way', async () => {
    queue.unreadable = true
    renderWithIntl(<PendingSyncBanner />)

    expectNarrowRow(await screen.findByText(heldUnlisted), retry)
  })

  it('T2: the row for kept changes that cannot be read wraps its icon and message the same way', () => {
    useKeptChangesStore.setState({ unreadable: { accountFingerprint: 'account-narrow', ids: ['kept-1', 'kept-2'], summary: { count: 2, keptUntil: 1 } } })
    renderWithIntl(<PendingSyncBanner />)

    expectNarrowRow(screen.getByText(/can't be read on this device/i), discard)
  })

  it('T2: the row for kept changes whose item changed wraps its icon and message the same way', () => {
    useKeptChangesStore.setState({ changed: { accountFingerprint: 'account-narrow', ids: ['kept-3'], summary: { count: 1, keptUntil: 1 } } })
    renderWithIntl(<PendingSyncBanner />)

    expectNarrowRow(screen.getByText(/item changed or was deleted on the server since/i), discard)
  })

  it('T3: the stack of rows is at most a third of the visible height and scrolls on its own', async () => {
    queue.records = [heldRecord('held-1'), heldRecord('held-2'), heldRecord('held-3')]
    renderWithIntl(<PendingSyncBanner />)

    const messages3 = await screen.findAllByText(heldBaseChanged)
    expect(messages3).toHaveLength(3)
    const stack = messages3[0]!.closest('div.rounded-lg')!.parentElement as HTMLElement
    // vh first, then dvh where supported, so a browser toolbar that hides does not leave the cap too large.
    expect(stack).toHaveClass('max-h-[33vh]', 'supports-[height:1dvh]:max-h-[33dvh]', 'overflow-y-auto', 'overscroll-contain')
    // One scroller for every row, so the banner never grows past the cap.
    for (const message of messages3) expect(message.closest('div.rounded-lg')!.parentElement).toBe(stack)
  })
})
