import type { AcceptedSyncPage, restoreSession } from '@silentsuite/core'
import { offlineGeneration } from './offline-generation'
import { admitOfflineCopy, type OfflineAccess } from './offline-admission'
import { discardOfflineSnapshot, prepareOfflineSnapshot, readOfflineSnapshot, type AcceptedCollection } from './offline-copy'
import { useExperimentalStore } from '../stores/use-experimental-store'

type Account = Awaited<ReturnType<typeof restoreSession>>
type Revision = string | null
type Chain = { revision: Revision; pending: Promise<void>; stopped: boolean }

export async function resumeOfflineCopy(account: Account, active: () => boolean) {
  const access = await admitOfflineCopy()
  if (!access || !active()) return
  return new OfflineResume(account, { ...access, current: () => active() && access.current() })
}

/** Each chain starts at a verified disk revision. Freeze the SDK bytes
 * synchronously but never hold up a poll for storage or skip a failed link. */
export class OfflineResume {
  private chains = new Map<string, Chain>()
  private epochs = new Map<string, number>()
  // Remember membership even if a pending edit prevented local publication.
  readonly members = new Map<string, Set<string>>()
  readonly covered = new Set<string>()

  constructor(private account: Account, private access: OfflineAccess) {}

  current = () => this.access.current()

  coverageEpoch(domain: string) {
    return this.epochs.get(domain) ?? 0
  }

  private retire(domain: string) {
    // A second replay can retire a refill while membership is still absent.
    // Invalidate every earlier read before waiting for the disk erase.
    this.epochs.set(domain, this.coverageEpoch(domain) + 1)
    this.covered.delete(domain)
    this.members.delete(domain)
  }

  allowed(domain: string) {
    if (!this.current()) return false
    if (domain !== 'etebase.md.note') return true
    const settings = useExperimentalStore.getState()
    return settings.hydrated && settings.notesAccounts.includes(this.access.profile)
  }

  async read(domain: string) {
    // A transient IDB or pin read must not immediately force a full listing.
    for (let attempt = 0; attempt < 2 && this.allowed(domain); attempt++) {
      try {
        const { revision, snapshot } = await readOfflineSnapshot(this.access, this.account, domain)
        if (!this.allowed(domain)) return
        if (!snapshot && revision && !attempt) continue
        if (snapshot) this.members.set(domain, new Set(snapshot.collections.map(c => c.collection.uid)))
        this.chains.set(domain, { revision, pending: Promise.resolve(), stopped: false })
        return snapshot
      } catch { /* Leave an unreadable store alone and use normal discovery. */ }
    }
  }

  prepare(domain: string, pages: readonly AcceptedCollection[], expected?: string[]) {
    const chain = this.chains.get(domain)
    if (!chain || chain.stopped || !this.allowed(domain)) return
    try {
      const write = prepareOfflineSnapshot(this.access, this.account, domain, expected
        ? { kind: 'full', applied: true, pages, expectedCollectionUids: expected }
        : { kind: 'delta', applied: true, pages })
      return () => {
        chain.pending = chain.pending.then(async () => {
          if (chain.stopped || !this.allowed(domain)) return
          chain.revision = await write(chain.revision)
        }).catch(() => { chain.stopped = true })
      }
    } catch { chain.stopped = true }
  }

  accepted(domain: string, pages: AcceptedSyncPage[], expected?: string[]) {
    if (!this.allowed(domain)) return
    if (expected) {
      this.members.set(domain, new Set(expected))
      this.covered.add(domain)
    }
    this.prepare(domain, expected ? pages.map(p => ({ ...p, previous: null })) : pages, expected)?.()
  }

  // The server accepted a queued change. Before dropping its overlay, retire
  // any older base, including a fill racing us in another tab. An expired
  // admission may still erase its own generation, never read or refill it.
  async replayed(domain: string, current: () => boolean) {
    const { generation } = this.access
    if (offlineGeneration() !== generation) return
    this.retire(domain)
    const chain = this.chains.get(domain)
    const fence = crypto.randomUUID()
    const erase = async () => {
      const access = { ...this.access, current: () => current() && offlineGeneration() === generation }
      await discardOfflineSnapshot(access, domain, fence)
      if (chain) chain.revision = fence
    }
    if (!chain) return erase()
    const purged = chain.pending.then(erase)
    chain.pending = purged.catch(() => { chain.stopped = true })
    await purged
  }

  async invalidate(domain: string) {
    this.retire(domain)
    const chain = this.chains.get(domain)
    // Even a tab that couldn't read the head can learn about a revocation.
    if (!chain) return discardOfflineSnapshot(this.access, domain).catch(() => {})
    chain.pending = chain.pending.then(async () => {
      await discardOfflineSnapshot(this.access, domain)
      chain.revision = null
    }).catch(() => { chain.stopped = true })
    await chain.pending
  }
}
