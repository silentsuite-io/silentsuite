import type { AcceptedSyncPage, restoreSession } from '@silentsuite/core'
import { isAndroidBundle } from './android-bundle'
import { androidDomainVisible } from './android-presentation'
import { offlineGeneration } from './offline-generation'
import { admitOfflineCopy, type OfflineAccess } from './offline-admission'
import { discardOfflineSnapshot, prepareOfflineSnapshot, readOfflineSnapshot, type AcceptedCollection } from './offline-copy'

type Account = Awaited<ReturnType<typeof restoreSession>>
type Revision = string | null
type Chain = { revision: Revision; pending: Promise<void>; stopped: boolean }

export async function resumeOfflineCopy(account: Account, active: () => boolean, enable = false, verifyOnly = false) {
  const access = await admitOfflineCopy(enable, verifyOnly)
  if (!access || !active()) return
  return new OfflineResume(account, { ...access, current: () => active() && access.current() }, access.disable)
}

/** Each chain starts at a verified disk revision. Freeze the SDK bytes
 * synchronously but never hold up a poll for storage or skip a failed link. */
export class OfflineResume {
  private chains = new Map<string, Chain>()
  private epochs = new Map<string, number>()
  // Remember membership even if a pending edit prevented local publication.
  readonly members = new Map<string, Set<string>>()
  readonly covered = new Set<string>()

  constructor(private account: Account, private access: OfflineAccess, readonly disable?: () => Promise<boolean>) {}

  get generation() { return this.access.generation }
  /** Collections the server returns unreadable now. Every write or erase of a type keeps their saved copy. */
  unavailable: () => ReadonlySet<string> = () => new Set()
  onSaved?: (domain: string, time: number | null) => void
  /** A write of this session resolved: the copy now holds `revision` for `domain`. */
  onCommitted?: (domain: string, revision: Revision) => void
  /** A write of this session failed (for example, storage full); later writes of `domain` stop. */
  onFailed?: (domain: string, error: unknown) => void

  async settled() {
    await Promise.all([...this.chains.values()].map(chain => chain.pending))
  }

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
    this.onSaved?.(domain, null)
  }

  allowed(domain: string) {
    if (!this.current()) return false
    if (isAndroidBundle) {
      switch (domain) {
        case 'etebase.vevent': return androidDomainVisible('calendar')
        case 'etebase.vtodo': return androidDomainVisible('tasks')
        case 'etebase.vcard': return androidDomainVisible('contacts')
        case 'etebase.md.note': return androidDomainVisible('notes')
        default: return false
      }
    }
    // Browsers keep notes like the other three types.
    return true
  }

  async read(domain: string, forDisplay = false) {
    // A transient IDB or pin read must not immediately force a full listing.
    for (let attempt = 0; attempt < 2 && this.allowed(domain); attempt++) {
      try {
        const { revision, snapshot } = await readOfflineSnapshot(this.access, this.account, domain, forDisplay)
        if (!this.allowed(domain)) return
        if (!snapshot && revision && !attempt) continue
        if (snapshot) this.members.set(domain, new Set(snapshot.collections.map(c => c.collection.uid)))
        this.chains.set(domain, { revision, pending: Promise.resolve(), stopped: false })
        if (snapshot && !snapshot.partial) this.onSaved?.(domain, snapshot.syncedAt)
        return snapshot
      } catch { /* Leave an unreadable store alone and use normal discovery. */ }
    }
  }

  prepare(domain: string, pages: readonly AcceptedCollection[], expected?: string[]) {
    if (!this.allowed(domain)) return
    // Notes can first become eligible later in the session. A complete
    // listing may fill an empty slot, never replace an unverified head.
    if (expected && !this.chains.has(domain)) {
      this.chains.set(domain, { revision: null, pending: Promise.resolve(), stopped: false })
    }
    const chain = this.chains.get(domain)
    if (!chain || chain.stopped) return
    const epoch = this.coverageEpoch(domain)
    const capturedAt = Date.now()
    const failed = (error?: unknown) => {
      chain.stopped = true
      this.onSaved?.(domain, null)
      this.onFailed?.(domain, error)
    }
    try {
      const write = prepareOfflineSnapshot(this.access, this.account, domain, expected
        ? { kind: 'full', applied: true, pages, expectedCollectionUids: expected }
        : { kind: 'delta', applied: true, pages }, this.unavailable())
      return () => {
        chain.pending = chain.pending.then(async () => {
          if (chain.stopped || !this.allowed(domain) || epoch !== this.coverageEpoch(domain)) return
          chain.revision = await write(chain.revision)
          this.onCommitted?.(domain, chain.revision)
          if (epoch === this.coverageEpoch(domain)) this.onSaved?.(domain, capturedAt)
        }).catch(failed)
      }
    } catch (error) { failed(error) }
  }

  accepted(domain: string, pages: AcceptedSyncPage[], expected?: string[]) {
    // A poll already in progress when the switch changed can finish before
    // the initial full listing. It has no baseline to advance.
    if (!this.allowed(domain) || (!expected && !this.members.has(domain))) return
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
      await discardOfflineSnapshot(access, domain, fence, this.unavailable())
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
    if (!chain) return discardOfflineSnapshot(this.access, domain, undefined, this.unavailable()).then(() => {}, () => {})
    chain.pending = chain.pending.then(async () => {
      chain.revision = await discardOfflineSnapshot(this.access, domain, undefined, this.unavailable())
    }).catch(() => { chain.stopped = true })
    await chain.pending
  }
}
