import type { ListedGrant } from './grants-v2'
import { publishCalendarGrant } from './publish-v2'
import { ControlError, type Grant } from './control'
import type { SourceKind } from './kinds'
import { enforceApproval, hasLiveWork, nextWork, processWork, refreshSnapshot, refusedGrants, type PublisherContext } from './publisher'

const POLL_INTERVAL_MS = 1_500
const RENEW_AFTER_MS = 45_000
const SCHEDULER_RENEW_BEFORE_MS = 30 * 86_400_000
const REFRESH_RETRY_MS = 15_000
const START_INTERVAL_MS = 250
const STARTS_PER_BATCH = 2
const MAX_SNAPSHOT_READS = 2
// A passive session wakes after calendar writes and settles within this time even if a share cannot be renewed.
const PASSIVE_WAKE_MS = 60_000

export interface PublisherStatus {
  availability: 'ready' | 'unavailable' | 'disabled'
  grants?: Grant[]
  /** Shares this publisher refused because their approval did not cover the server's state, with the time it checked. */
  refused?: Record<string, number>
  /** Kinds the server can share; absent when it shares single calendars only. */
  kinds?: readonly SourceKind[]
  agentPairing?: boolean
  availabilityOnly?: boolean
  grantsV2?: boolean
  manageGrantsV2?: boolean
  calendarGrants?: ListedGrant[]
  busyProblems?: string[]
}

// What the owner's approval covers; a share is checked again when this changes.
const approvalKey = (g: Grant) => JSON.stringify([g.mode, g.accessLevel, ...g.sources.map(({ uid, kind }) => `${kind}:${uid}`)])

export interface Poller {
  stop: () => void
  /** Republish the shares covering these sources now, bypassing the retry delay. */
  wake: (sourceUids?: readonly string[]) => void
}

/**
 * Poll intents independently of slower snapshot builds, with one active state read per grant.
 * `passive` sessions (no per-browser opt-in) keep only scheduler shares current: they run at
 * start and after `wake`, and stop polling once every share is fresh with no copies pending.
 */
export function startPolling(
  context: PublisherContext, signal: AbortSignal, update: (status: PublisherStatus) => void, passive = false,
): Poller {
  const { control, assertCurrent } = context
  // Local to this owner session. Never send event names to the control service.
  const problems = new Map<string, string[]>()
  context = { ...context, projection: {
    projectBusy: context.projection.projectBusy,
    reportProblems(id, labels) {
      if (labels.length) problems.set(id, labels)
      else problems.delete(id)
    },
  } }
  function busyProblems() {
    const ids = [...(grants ?? []), ...(calendarGrants ?? [])].map(g => g.id)
    return [...new Set(ids.flatMap(id => problems.get(id) ?? []))]
  }
  const inspecting = new Set<string>()
  const queued = new Map<string, Grant>()
  let group = 0
  const refreshing = new Set<string>()
  const latestAttempt = new Map<string, number>()
  const latestCopy = new Map<string, { attempt: string; at: number }>()
  const forceRefresh = new Set<string>()
  // The approval key each share was last checked at, and when a check last started.
  const checked = new Map<string, string>()
  const latestCheck = new Map<string, number>()
  let kinds: readonly SourceKind[] | undefined
  let agentPairing: boolean | undefined
  let availabilityOnly: boolean | undefined
  let grantsV2 = false
  let manageGrantsV2 = false
  let calendarGrants: ListedGrant[] | undefined
  let nextCalendarRead = 0
  let publishingCalendars = false
  async function calendars() {
    if (publishingCalendars || Date.now() < nextCalendarRead) return
    publishingCalendars = true
    try {
      const listed = await control.calendars.list()
      assertCurrent()
      calendarGrants = listed
      if (!grantsV2) return
      for (const grant of listed) {
        if (stopped || signal.aborted) return
        if ('sources' in grant && (grant.pending || grant.phase === 'stale')) {
          // A blocked calendar must never interrupt the lease renewal of unrelated shares.
          await publishCalendarGrant(context, grant).catch(() => undefined)
        }
      }
    } catch {
      calendarGrants = undefined
    } finally {
      nextCalendarRead = Date.now() + 10_000
      publishingCalendars = false
    }
  }
  let listing = false
  let enabled = passive
  let stopped = false
  let awakeUntil = Date.now() + PASSIVE_WAKE_MS
  let grants: Grant[] | undefined

  function needsSnapshot(g: Grant, now: number) {
    const scheduler = g.mode === 'scheduler'
    const published = Date.parse(g.lastPublishedAt ?? '')
    const currentCopy = g.phase === 'fresh' || g.phase === 'conflict'
    // The source token can stay current while the booking window runs out.
    const due = forceRefresh.has(g.id) || !currentCopy
      || (scheduler && Date.parse(g.coverageEnd ?? '') <= now + SCHEDULER_RENEW_BEFORE_MS)
      || (!scheduler && (!Number.isFinite(published) || published > now || now - published >= RENEW_AFTER_MS))
    return due && !refreshing.has(g.id) && now - (latestAttempt.get(g.id) ?? -Infinity) >= REFRESH_RETRY_MS
  }

  // Stagger starts only. A slow read or commit must never occupy a slot needed
  // by another share. Keep each probe's place even if its previous read is busy.
  function startBatch() {
    let remaining = passive ? queued.size : STARTS_PER_BATCH
    for (const [id, grant] of queued) {
      if (stopped || signal.aborted || remaining-- === 0) return
      queued.delete(id)
      if (!inspecting.has(id)) void inspect(grant)
    }
  }

  async function inspect(g: Grant) {
    inspecting.add(g.id)
    try {
      let state = await control.state(g.id)
      assertCurrent()
      if (state.grant.sourceUid !== g.sourceUid || state.grant.mode !== g.mode || state.grant.zone !== g.zone) return
      if (!state.grant.sourceToken) return
      const now = Date.now()
      const key = approvalKey(state.grant)
      if (checked.get(g.id) !== key && now - (latestCheck.get(g.id) ?? -Infinity) >= REFRESH_RETRY_MS) {
        // A fresh share may never be renewed, so check its approval once here: an unapproved share is
        // reported unavailable, and the server stops serving it. Publication checks it again each time.
        latestCheck.set(g.id, now)
        await enforceApproval(context, state.grant)
        assertCurrent()
        checked.set(g.id, key)
      }
      const scheduler = state.grant.mode === 'scheduler'
      if (hasLiveWork(state, now)) {
        if (!await processWork(context, state)) return
        assertCurrent()
        // A commit invalidates the lease. Start rebuilding without waiting for another browser timer.
        latestAttempt.delete(g.id)
        state = await control.state(g.id)
        assertCurrent()
        if (state.grant.mode !== 'full' || !state.grant.sourceToken || hasLiveWork(state, Date.now())) return
      }
      const work = scheduler ? nextWork(state, now) : undefined
      const attempt = work && `${work.id}:${work.version}`
      const prior = latestCopy.get(g.id)
      if (work && (!prior || prior.attempt !== attempt || now - prior.at >= REFRESH_RETRY_MS)) {
        // One copy per poll; the same item that did not commit is retried after the refresh delay.
        latestCopy.set(g.id, { attempt: attempt!, at: now })
        await processWork(context, state)
        assertCurrent()
        // A moved or cancelled booking frees time only after a full republish.
        if (work.kind !== 'create') forceRefresh.add(g.id)
        return
      }
      if (!needsSnapshot(state.grant, now) || refreshing.size >= MAX_SNAPSHOT_READS) return
      latestAttempt.set(g.id, now)
      forceRefresh.delete(g.id)
      refreshing.add(g.id)
      void refreshSnapshot(context, state).catch(() => undefined).finally(() => refreshing.delete(g.id))
    } catch {
      // A revoked grant, stale generation or interrupted request is reconciled by the next list.
    } finally {
      inspecting.delete(g.id)
    }
  }

  function settled(current: Grant[]) {
    return queued.size === 0 && refreshing.size === 0 && inspecting.size === 0 && forceRefresh.size === 0
      && current.every((g) => g.pendingCopies === 0 && (g.phase === 'fresh' || g.phase === 'conflict') && checked.get(g.id) === approvalKey(g))
  }

  async function tick() {
    if (stopped || signal.aborted || listing || (passive && Date.now() > awakeUntil)) return
    listing = true
    try {
      assertCurrent()
      if (!enabled) {
        const capability = await control.capability()
        kinds = capability.kinds
        agentPairing = capability.agentPairing
        availabilityOnly = capability.availabilityOnly
        grantsV2 = !!capability.grantsV2
        manageGrantsV2 = !!capability.manageGrantsV2
        enabled = true
      }
      const listed = await control.list()
      assertCurrent()
      grants = listed
      if (grantsV2 || manageGrantsV2) void calendars()
      update({ availability: 'ready', grants, refused: refusedGrants(control), kinds, agentPairing, availabilityOnly, grantsV2, manageGrantsV2, calendarGrants, busyProblems: busyProblems() })
      const current = new Set(grants.map((grant) => grant.id))
      for (const known of [latestAttempt, checked, latestCheck]) for (const id of known.keys()) if (!current.has(id)) known.delete(id)
      const kept = passive ? grants.filter((grant) => grant.mode === 'scheduler') : grants
      // An account without scheduling shares never needs a passive session again.
      if (passive && kept.length === 0) return stop()
      if (passive && settled(kept)) {
        awakeUntil = 0
        return
      }
      // Only writable full shares hide pending intents from the list. Alternate halves so
      // each gets a check every three seconds, within the ten-second recipient deadline.
      let writable = 0
      for (const id of queued.keys()) if (!current.has(id)) queued.delete(id)
      for (const grant of kept) {
        const live = grant.mode === 'full' && grant.accessLevel === 'read_write'
        const probe = live && writable++ % 2 === group
        if (!grant.sourceToken) { queued.delete(grant.id); continue }
        if (probe || queued.has(grant.id) || needsSnapshot(grant, Date.now())
          || (!live && (grant.pendingCopies || checked.get(grant.id) !== approvalKey(grant)))) queued.set(grant.id, grant)
      }
      group = 1 - group
      startBatch()
    } catch (error) {
      if (signal.aborted || stopped) return
      if (error instanceof ControlError && error.status === 404) {
        update({ availability: 'disabled' })
        stop()
      } else {
        // Keep known refusals with the cached grants, so a refused share never reads as published.
        update({ availability: 'unavailable', grants, refused: refusedGrants(control), kinds, agentPairing, availabilityOnly, grantsV2, manageGrantsV2, calendarGrants, busyProblems: busyProblems() })
      }
    } finally {
      listing = false
    }
  }

  function stop() {
    stopped = true
    stopTimer()
  }

  function wake(sourceUids?: readonly string[]) {
    if (stopped) return
    for (const grant of grants ?? []) {
      if (!sourceUids || grant.sources.some(({ uid }) => sourceUids.includes(uid))) {
        latestAttempt.delete(grant.id)
        latestCopy.delete(grant.id)
      }
    }
    awakeUntil = Date.now() + PASSIVE_WAKE_MS
    void tick()
  }

  // A delayed worker message may span several intervals. Poll once on resume.
  let nextPoll = performance.now() + POLL_INTERVAL_MS
  const stopTimer = startTimer(() => {
    const now = performance.now()
    if (passive || now >= nextPoll) {
      nextPoll = now + POLL_INTERVAL_MS
      void tick()
    } else {
      startBatch()
    }
  }, passive)
  void tick()
  return { stop, wake }
}

// Hidden pages can go a minute between timer callbacks. Keep the clock in a dedicated
// worker for active publishers. All account access and network requests stay on the page.
function startTimer(tick: () => void, passive: boolean) {
  let worker: Worker | undefined
  const interval = passive ? POLL_INTERVAL_MS : START_INTERVAL_MS
  let timer = setInterval(tick, interval)
  function fallback() {
    worker?.terminate()
    worker = undefined
    clearInterval(timer)
    timer = setInterval(tick, interval)
  }
  if (!passive && typeof Worker !== 'undefined') {
    try {
      worker = new Worker(new URL('./poll.worker.ts', import.meta.url))
      worker.onmessage = tick
      worker.onerror = fallback
      worker.postMessage(interval)
      clearInterval(timer)
    } catch { fallback() }
  }
  return () => {
    if (worker) {
      worker.onerror = null
      worker.terminate()
    }
    clearInterval(timer)
  }
}
