import type { ListedGrant } from './grants-v2'
import { publishCalendarGrant } from './publish-v2'
import { ControlError, type Grant } from './control'
import type { SourceKind } from './kinds'
import { enforceApproval, hasLiveWork, nextWork, processWork, refreshSnapshot, refusedGrants, type PublisherContext } from './publisher'

const POLL_INTERVAL_MS = 1_500
const RENEW_AFTER_MS = 45_000
const SCHEDULER_RENEW_BEFORE_MS = 30 * 86_400_000
const REFRESH_RETRY_MS = 15_000
// With no share to keep current: how often an open sharing page looks, and the longest wait after failures.
const EMPTY_INTERVAL_MS = 10_000
const MAX_RETRY_MS = 15 * 60_000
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
}

// What the owner's approval covers; a share is checked again when this changes.
const approvalKey = (g: Grant) => JSON.stringify([g.mode, g.accessLevel, ...g.sources.map(({ uid, kind }) => `${kind}:${uid}`)])

export interface Poller {
  stop: () => void
  /** Republish the shares covering these sources now, bypassing the retry delay. */
  wake: (sourceUids?: readonly string[]) => void
  /** Check for shares now, also when there were none before. */
  look: () => void
}

/** What tells a publisher with nothing to publish that it should look again, without a request of its own. */
export interface ShareHints {
  /** A sharing page is open and shows the server's status. */
  viewed: () => boolean
  /** The account has saved a share approval, which happens for every share it creates on any device. */
  approved: () => boolean
}

/**
 * Poll intents independently of slower snapshot builds, with one active state read per grant.
 * This runs for every account, and most share nothing: one list request at the start finds that out,
 * then there is no timer until `look`.
 * `passive` sessions (without `hints`) keep only scheduler shares current: they run at
 * start and after `wake`, and stop polling once every share is fresh with no copies pending.
 */
export function startPolling(
  context: PublisherContext, signal: AbortSignal, update: (status: PublisherStatus) => void, hints?: ShareHints,
): Poller {
  const passive = !hints
  const { control, assertCurrent } = context
  const inspecting = new Set<string>()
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
    const asked = looks
    try {
      const listed = await control.calendars.list()
      assertCurrent()
      calendarGrants = listed
      calendarLook = asked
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
      nextCalendarRead = asked === looks ? Date.now() + EMPTY_INTERVAL_MS : 0
      if (hints && !grants?.length) nextList = nextCalendarRead
      publishingCalendars = false
      restIfEmpty()
    }
  }
  let timer: ReturnType<typeof setInterval> | undefined
  let listing = false
  let capable = false
  let stopped = false
  // A list requested before the latest `look` does not answer it.
  let looks = 0
  let grantLook = 0
  let calendarLook = 0
  let nextList = 0
  let retry = REFRESH_RETRY_MS
  let awakeUntil = Date.now() + PASSIVE_WAKE_MS
  let grants: Grant[] | undefined

  async function inspect(g: Grant) {
    inspecting.add(g.id)
    try {
      const state = await control.state(g.id)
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
        if (await processWork(context, state)) latestAttempt.delete(g.id)
        return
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
      const published = Date.parse(state.grant.lastPublishedAt ?? '')
      const currentCopy = state.grant.phase === 'fresh' || state.grant.phase === 'conflict'
      // The source token can stay current while the booking window runs out.
      const coverageEnd = Date.parse(state.grant.coverageEnd ?? '')
      const due = forceRefresh.has(g.id) || !currentCopy
        || (scheduler && coverageEnd <= now + SCHEDULER_RENEW_BEFORE_MS)
        || (!scheduler && (!Number.isFinite(published) || published > now || now - published >= RENEW_AFTER_MS))
      if (!due || refreshing.has(g.id) || refreshing.size >= MAX_SNAPSHOT_READS
        || now - (latestAttempt.get(g.id) ?? -Infinity) < REFRESH_RETRY_MS) return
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
    return refreshing.size === 0 && inspecting.size === 0 && forceRefresh.size === 0
      && current.every((g) => g.pendingCopies === 0 && (g.phase === 'fresh' || g.phase === 'conflict') && checked.get(g.id) === approvalKey(g))
  }

  async function readCapability() {
    if (!hints || capable || !(hints.viewed() || grants?.length || hints.approved())) return
    const capability = await control.capability()
    assertCurrent()
    kinds = capability.kinds
    agentPairing = capability.agentPairing
    availabilityOnly = capability.availabilityOnly
    grantsV2 = !!capability.grantsV2
    manageGrantsV2 = !!capability.manageGrantsV2
    capable = true
  }

  function restIfEmpty() {
    if (!hints || hints.viewed() || grantLook !== looks || grants?.length !== 0) return
    if (grantsV2 && (calendarLook !== looks || calendarGrants?.length !== 0)) return
    clearInterval(timer)
    timer = undefined
  }

  async function tick() {
    if (stopped || signal.aborted || listing || Date.now() < nextList || (passive && Date.now() > awakeUntil)) return
    listing = true
    const asked = looks
    try {
      assertCurrent()
      await readCapability()
      const listed = await control.list()
      assertCurrent()
      grants = listed
      grantLook = asked
      await readCapability()
      retry = REFRESH_RETRY_MS
      if (hints && !listed.length) nextList = asked === looks ? Date.now() + EMPTY_INTERVAL_MS : 0
      if (grantsV2 || manageGrantsV2) void calendars()
      // Without the capabilities a sharing page would offer the wrong form.
      if (capable) update({ availability: 'ready', grants, refused: refusedGrants(control), kinds, agentPairing, availabilityOnly, grantsV2, manageGrantsV2, calendarGrants })
      restIfEmpty()
      const current = new Set(grants.map((grant) => grant.id))
      for (const known of [latestAttempt, checked, latestCheck]) for (const id of known.keys()) if (!current.has(id)) known.delete(id)
      const kept = passive ? grants.filter((grant) => grant.mode === 'scheduler') : grants
      // An account without scheduling shares never needs a passive session again.
      if (passive && kept.length === 0) return stop()
      if (passive && settled(kept)) {
        awakeUntil = 0
        return
      }
      for (const grant of kept) if (grant.sourceToken && !inspecting.has(grant.id)) void inspect(grant)
    } catch (error) {
      if (signal.aborted || stopped) return
      if (error instanceof ControlError && error.status === 404) {
        update({ availability: 'disabled' })
        stop()
      } else {
        // Without a share to keep current, wait longer after each failure.
        if (hints && !grants?.length) {
          nextList = asked === looks ? Date.now() + (hints.viewed() ? EMPTY_INTERVAL_MS : retry) : 0
          retry = Math.min(retry * 2, MAX_RETRY_MS)
        }
        // Keep known refusals with the cached grants, so a refused share never reads as published.
        update({ availability: 'unavailable', grants, refused: refusedGrants(control), kinds, agentPairing, availabilityOnly, grantsV2, manageGrantsV2, calendarGrants })
      }
    } finally {
      listing = false
    }
  }

  function stop() {
    stopped = true
    clearInterval(timer)
  }

  function wake(sourceUids?: readonly string[]) {
    if (stopped || !timer) return
    for (const grant of grants ?? []) {
      if (!sourceUids || grant.sources.some(({ uid }) => sourceUids.includes(uid))) {
        latestAttempt.delete(grant.id)
        latestCopy.delete(grant.id)
      }
    }
    awakeUntil = Date.now() + PASSIVE_WAKE_MS
    void tick()
  }

  function look() {
    if (stopped) return
    looks += 1
    nextList = 0
    nextCalendarRead = 0
    timer ??= setInterval(() => { void tick() }, POLL_INTERVAL_MS)
    void tick()
  }

  look()
  return { stop, wake, look }
}
