import { screen, within } from '@testing-library/react'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import messages from '../../../messages/en.json'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// A note record replay already held as 'target-missing', whose notebook the banner reports gone,
// offers no Retry: a Retry would only hold it again. Discard stays. Any other held note record keeps
// Retry, also with its notebook gone: replay then holds it as note text that reopens after a reload.

const syncState = { pendingQueueCount: 0, failedQueueCount: 0, isOnline: true, replayOfflineQueue: vi.fn(), simulateSyncCycle: vi.fn() }
const etebaseState = {
  account: {},
  accountFingerprint: 'account-gone-notebook',
  collections: { notes: [] as { uid: string; accessLevel?: number }[] },
  domainLoadState: { notes: 'loaded' },
}
const queue = vi.hoisted(() => ({ records: [] as unknown[] }))
const deletedNotebooks = vi.hoisted(() => new Set<string>())

vi.mock('@/app/stores/use-sync-store', () => ({
  useSyncStore: (selector: (state: typeof syncState) => unknown) => selector(syncState),
}))
vi.mock('@/app/stores/use-etebase-store', () => ({
  useEtebaseStore: (selector: (state: typeof etebaseState) => unknown) => selector(etebaseState),
  isNotebookKnownDeleted: (uid: string) => deletedNotebooks.has(uid),
}))
vi.mock('@/app/lib/offline-queue', () => ({
  MAX_QUEUE_SIZE: 100,
  clearFailed: vi.fn(),
  retryFailed: vi.fn(),
  getStaleEntries: vi.fn().mockResolvedValue([]),
  getAll: vi.fn(async () => queue.records),
  onCountChange: vi.fn(() => () => {}),
  isLegacyEntry: () => false,
  casStub: vi.fn(),
  dismissLegacy: vi.fn(),
}))

import { PendingSyncBanner } from '../PendingSyncBanner'

const { heldBaseChanged, heldRetryExhausted, heldTargetMissing } = messages.SharedSync

function heldRecord(collectionType: 'notes' | 'contacts', held: string, collectionUid: string) {
  return {
    id: `${collectionType}-${held}-${collectionUid}`,
    type: 'sealed-update',
    collectionType,
    collectionUid,
    itemUid: `${collectionType}-item-${held}-${collectionUid}`,
    sealed: { iv: [1], ct: [1] },
    rev: 1,
    held,
    createdAt: 1,
    retryCount: 0,
    status: 'pending',
    accountFingerprint: 'account-gone-notebook',
  }
}

/** The button labels of the one banner row that says `text`. */
function rowButtons(text: string) {
  const row = screen.getByText(text).closest('div')!.parentElement!
  return within(row).getAllByRole('button').map((button) => button.textContent)
}

describe('PendingSyncBanner, held note text whose notebook is gone', () => {
  beforeEach(() => {
    deletedNotebooks.clear()
    etebaseState.collections.notes = [{ uid: 'listed', accessLevel: 2 }]
  })

  it('offers only Discard on a note row held as target-missing whose notebook the list no longer shows', async () => {
    queue.records = [heldRecord('notes', 'target-missing', 'gone')]
    renderWithIntl(<PendingSyncBanner />)

    expect(await screen.findByText(heldTargetMissing)).toBeInTheDocument()
    expect(rowButtons(heldTargetMissing)).toEqual(['Discard'])
  })

  it('keeps Retry on a note row whose retries ran out, whose notebook the list no longer shows', async () => {
    queue.records = [heldRecord('notes', 'retry-exhausted', 'gone')]
    renderWithIntl(<PendingSyncBanner />)

    // The row says the notebook is gone, and a Retry lets replay hold the text as note text.
    expect(await screen.findByText(heldTargetMissing)).toBeInTheDocument()
    expect(rowButtons(heldTargetMissing)).toEqual(['Retry', 'Discard'])
  })

  it('keeps Retry on a note row held as base-changed whose notebook is known deleted', async () => {
    deletedNotebooks.add('listed')
    queue.records = [heldRecord('notes', 'base-changed', 'listed')]
    renderWithIntl(<PendingSyncBanner />)

    expect(await screen.findByText(heldBaseChanged)).toBeInTheDocument()
    expect(rowButtons(heldBaseChanged)).toEqual(['Retry', 'Discard'])
  })

  it('offers only Discard on a note row held as target-missing whose notebook is known deleted, while the list still shows it', async () => {
    deletedNotebooks.add('listed')
    queue.records = [heldRecord('notes', 'target-missing', 'listed')]
    renderWithIntl(<PendingSyncBanner />)

    expect(await screen.findByText(heldTargetMissing)).toBeInTheDocument()
    expect(rowButtons(heldTargetMissing)).toEqual(['Discard'])
  })

  it('keeps Retry on a held note row whose notebook is listed, also when its note was deleted', async () => {
    queue.records = [heldRecord('notes', 'target-missing', 'listed')]
    renderWithIntl(<PendingSyncBanner />)

    expect(await screen.findByText(heldTargetMissing)).toBeInTheDocument()
    expect(rowButtons(heldTargetMissing)).toEqual(['Retry', 'Discard'])
  })

  it('keeps Retry on a held contact row, whose address book the notes list never shows', async () => {
    queue.records = [heldRecord('contacts', 'retry-exhausted', 'gone')]
    renderWithIntl(<PendingSyncBanner />)

    expect(await screen.findByText(heldRetryExhausted)).toBeInTheDocument()
    expect(rowButtons(heldRetryExhausted)).toEqual(['Retry', 'Discard'])
  })
})
