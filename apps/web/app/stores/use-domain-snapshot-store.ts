import { create } from 'zustand'
import { getAccountEpoch } from '@/app/lib/account-epoch'

/** Domains whose server snapshot is written into a UI store that exports read. */
export type SnapshotDomain = 'calendar' | 'tasks' | 'contacts' | 'notes'

interface DomainSnapshotState {
  /** Account epoch in which each domain's loaded server snapshot last reached its UI store. */
  appliedEpoch: Partial<Record<SnapshotDomain, number>>
  serverEpoch: Partial<Record<SnapshotDomain, number>>
  markApplied: (domain: SnapshotDomain, accountEpoch: number, local?: boolean) => void
}

/**
 * Records that a domain's loaded server snapshot has been written into its UI
 * store (tasks, contacts, notes or calendar). `domainLoadState` turns 'loaded' when the
 * server read finishes, before the decrypted items reach those stores, so code
 * that serializes the store arrays needs both. Cache hydration never marks a
 * domain. Marks are tied to the account epoch, so an account switch voids them.
 */
export const useDomainSnapshotStore = create<DomainSnapshotState>((set) => ({
  appliedEpoch: {},
  serverEpoch: {},
  markApplied: (domain, accountEpoch, local = false) =>
    set((state) => ({
      appliedEpoch: { ...state.appliedEpoch, [domain]: accountEpoch },
      serverEpoch: { ...state.serverEpoch, [domain]: local ? undefined : accountEpoch },
    })),
}))

// Store subscriptions run synchronously, before markApplied. Hydration isn't a local edit.
export const hydratedReminderRows = new WeakSet<object>()

/** Whether the domain's loaded server snapshot reached its UI store for the current account. */
export function isSnapshotApplied(
  appliedEpoch: Partial<Record<SnapshotDomain, number>>,
  domain: SnapshotDomain,
): boolean {
  return appliedEpoch[domain] === getAccountEpoch()
}
