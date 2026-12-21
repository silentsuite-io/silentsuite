/**
 * Android Background refresh (Settings > Experimental, off by default): the decisions of one run
 * of the UI-less refresh document. The run itself uses the open app's engine and page consumer;
 * this module supplies the host parts that consumer takes (see `PageConsumerHost`) and decides,
 * per type, whether the stored reminder schedule may be replaced.
 */
import type { PageConsumerHost } from './sync-page-consumer'
import { readQueueProjection } from './offline-queue'

export const REFRESH_TYPES = { calendar: 'etebase.vevent', contacts: 'etebase.vcard', tasks: 'etebase.vtodo' } as const
export type RefreshType = keyof typeof REFRESH_TYPES
export type RefreshCode = 'ok' | 'partial' | 'not_eligible' | 'too_large' | 'membership_changed' | 'session_expired' |
  'key_pin' | 'deadline' | 'inactive' | 'storage_full' | 'network' | 'failed' | 'aborted'
export type TypeState = 'ok' | 'skipped' | 'not_eligible' | 'too_large' | 'membership_changed' | 'failed'
export interface TypeResult { state: TypeState; pages: number; omitted: number }
export interface RefreshResult { code: RefreshCode; wallMs: number; types: Record<RefreshType, TypeResult> }

const typeOf = (collectionType: string) =>
  (Object.keys(REFRESH_TYPES) as RefreshType[]).find(type => REFRESH_TYPES[type] === collectionType)

/** A fixed code for a failure; never its message. */
export function classifyFailure(error: unknown): RefreshCode {
  const name = (error as { name?: unknown } | null)?.name
  switch (name) {
    case 'UnauthorizedError': return 'session_expired'
    case 'CollectionKeyPinError': return 'key_pin'
    case 'QuotaExceededError': return 'storage_full'
    case 'PaymentRequiredError': return 'inactive'
    case 'NetworkError': case 'TemporaryServerError': case 'ServerError': return 'network'
    case 'AbortError': return 'aborted'
    default: return 'failed'
  }
}

/**
 * One run's bookkeeping. Types outside `eligible` stay "not_eligible" and are never written. A type
 * stops at its first failure, membership change or oversized listing and stays stopped for the run.
 */
export function createRefreshRun(eligible: readonly RefreshType[], now: () => number = () => performance.now()) {
  const started = now()
  const types = Object.fromEntries((Object.keys(REFRESH_TYPES) as RefreshType[]).map(type =>
    [type, { state: eligible.includes(type) ? 'skipped' : 'not_eligible', pages: 0, omitted: 0 }])) as Record<RefreshType, TypeResult>
  // Completeness is per listing (B6, B7): every collection the copy held for the type must have
  // finished its listing in this run, and every write those listings scheduled on the copy chain
  // must have resolved. One deferred, failed or capped sibling keeps the whole type incomplete.
  const listed = Object.fromEntries((Object.keys(REFRESH_TYPES) as RefreshType[]).map(type => [type, new Set<string>()])) as Record<RefreshType, Set<string>>
  const writes = { scheduled: new Map<RefreshType, number>(), committed: new Map<RefreshType, number>() }
  const bump = (counts: Map<RefreshType, number>, type: RefreshType) => counts.set(type, (counts.get(type) ?? 0) + 1)
  const complete = (type: RefreshType) => (writes.scheduled.get(type) ?? 0) > 0 &&
    writes.committed.get(type) === writes.scheduled.get(type)
  let failure: RefreshCode | undefined
  // Every failure but a network error ends the run at once (B9). A network error stops only its
  // type: other listings may still complete, and the open app catches up as today (B6).
  let halted = false

  const stop = (collectionType: string, state: TypeState) => {
    const type = typeOf(collectionType)
    if (type && types[type].state !== 'not_eligible' && types[type].state !== 'failed') types[type].state = state
  }

  const host: PageConsumerHost = {
    queue: readQueueProjection,
    failed(collectionType, error) {
      const name = (error as { name?: unknown } | null)?.name
      // A listing past the page cap was abandoned before anything was applied; the app catches up.
      if (name === 'SyncListingTooLargeError') return stop(collectionType, 'too_large')
      // Access can disappear during item listing, after the collection fetch reported it live.
      if (name === 'NotFoundError') return stop(collectionType, 'membership_changed')
      // Recorded only: the open app handles a refused session or a key-pin mismatch as it does today.
      const code = classifyFailure(error)
      failure ??= code
      if (code !== 'network') halted = true
      stop(collectionType, 'failed')
    },
    membershipChanged: collectionType => stop(collectionType, 'membership_changed'),
    omitted(collectionType) {
      const type = typeOf(collectionType)
      if (type) types[type].omitted++
    },
    stopped(collectionType) {
      const type = typeOf(collectionType)
      // A run failure (refused session, key-pin mismatch, storage full, ...) ends the run:
      // nothing more is written for any type (B9).
      return !type || halted || (types[type].state !== 'skipped' && types[type].state !== 'ok')
    },
    listed(collectionType, collections) {
      const type = typeOf(collectionType)
      if (!type) return
      for (const uid of collections) listed[type].add(uid)
      types[type].pages += collections.length
      bump(writes.scheduled, type)
    },
  }

  return {
    host,
    /** A run failure was recorded; the document's `active` includes this, so later writes stop. */
    halted: () => halted,
    /** The offline-copy chain resolved a write of this run (`OfflineResume.onCommitted`). */
    committed(domain: string, revision: string | null) {
      const type = typeOf(domain)
      if (type && revision) bump(writes.committed, type)
    },
    /**
     * After the poll and the copy chain settled. A started type is "ok" only when no failure,
     * cap or membership change stopped it, every collection it started with was listed to the
     * end, and every write of those listings committed; anything else stays "skipped" and the
     * run reports "partial".
     */
    finish(started: readonly { domain: string; collections: readonly string[] }[]) {
      for (const { domain, collections } of started) {
        const type = typeOf(domain)
        if (type && types[type].state === 'skipped' && complete(type) &&
          collections.every(uid => listed[type].has(uid))) types[type].state = 'ok'
      }
    },
    /**
     * Two positive signals for this run and type: nothing was omitted as unreadable, and the copy
     * committed. A finished poll alone is not enough, and only types the host offered a stored
     * schedule for (`offered`) qualify.
     */
    remindersReplaceable(type: RefreshType, offered: string) {
      return (type === 'calendar' || type === 'tasks') && offered !== '' && !failure &&
        types[type].state === 'ok' && types[type].omitted === 0 && complete(type)
    },
    result(code?: RefreshCode): RefreshResult {
      const states = Object.values(types).map(t => t.state)
      const derived: RefreshCode = failure ?? (states.every(s => s === 'not_eligible') ? 'not_eligible'
        : states.includes('membership_changed') ? 'membership_changed'
          : states.includes('too_large') ? 'too_large'
            : states.includes('skipped') ? 'partial' : 'ok')
      return { code: code ?? derived, wallMs: Math.round(now() - started), types: structuredClone(types) }
    },
    /**
     * The code of a run that started no type: what it recorded before stopping (a type whose
     * membership changed, a failure), otherwise "not_eligible". Never "partial": nothing was polled.
     */
    unstarted(): RefreshCode {
      const { code } = this.result()
      return code === 'partial' ? 'not_eligible' : code
    },
  }
}
