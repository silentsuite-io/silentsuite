import { normalizeCalendarColor } from './calendar-colors'
import { verifyApprovalV2 } from './approval'
import type { GrantState, Intent } from './control'
import { approvalV2, sameScope, type CalendarGrant, type CalendarState } from './grants-v2'
import { scan, type PublisherContext } from './publisher'
import { coverageBounds, IntentError, makeSnapshot, prepareIntent } from './transactions'
import { serializeNativeItem } from './wire'

// Only the native subset can enter the SDK transaction and projection helpers. No v1 route is used.
function nativeState({ grant: g, full }: CalendarState): GrantState {
  const sources = g.tokens.filter((s) => s.origin === 'native').map(({ uid, token }) => ({ uid, token, kind: 'events' as const }))
  return {
    grant: {
      id: g.id, label: g.label, generation: g.generation, mode: g.mode, accessLevel: g.accessLevel, zone: g.zone,
      sources, sourceToken: g.sourceToken, sourceUid: sources[0]?.uid ?? '', phase: 'stale', pendingCopies: 0,
      lastPublishedAt: null, coverageStart: null, coverageEnd: null, publishFailure: null,
    },
    full: full.map((row) => ({ ...row, sourceKind: 'events' })), busy: [], work: [],
  }
}

export async function publishCalendarGrant(context: PublisherContext, listed: CalendarGrant) {
  const { owner, control: { calendars }, assertCurrent } = context
  if (!owner || !listed.active || !listed.sourceToken || !['stale', 'fresh'].includes(listed.phase)) return
  const state = await calendars.state(listed.id)
  const { grant: g } = state
  if (!g.active || !sameScope(g, listed) || g.phase !== listed.phase || listed.generation !== g.generation
    || g.sourceToken !== listed.sourceToken || g.proposedSources) return
  const colorsApproved = await verifyApprovalV2(g.id, approvalV2(owner, g), context)
  assertCurrent()
  const native = nativeState(state)
  const { sources } = native.grant
  const work = state.work.find((row) => !row.conflict)
  if (work) {
    if (g.accessLevel !== 'read_write' || (g.mode === 'scheduler' &&
      (g.destination?.origin !== 'native' || g.destination.uid !== work.sourceUid))) return
    const index = sources.findIndex((source) => source.uid === work.sourceUid)
    if (index < 0) return
    const scanned = await scan(context, sources, g.mode === 'full', work.kind === 'create' ? work.sourceUid : undefined)
    const { items, rows } = scanned[index]!
    const intent: Intent = { ...work, content: work.ics, sourceKind: 'events' }
    try {
      const item = await prepareIntent(native, intent, rows, items, assertCurrent,
        g.mode === 'full' ? scanned.map((entry) => entry.rows) : undefined)
      const wire = serializeNativeItem(item)
      if (item.collectionUid !== work.sourceUid || wire.uid === work.sourceUid || wire.etag !== work.nativeEtag
        || wire.content.deleted !== (work.kind === 'delete') || (work.nativeUid !== null && wire.uid !== work.nativeUid)) {
        throw new IntentError('conflict')
      }
      await context.assertSourcesIdle(sources)
      assertCurrent()
      const result = await calendars.confirm(g, work.id, { item: wire })
      if ('nativeUid' in result && (result.nativeUid !== wire.uid || result.nativeEtag !== wire.content.uid)) {
        throw new Error('Unverified calendar revision')
      }
    } catch (error) {
      assertCurrent()
      if (!(error instanceof IntentError) || error.reason === 'unavailable') throw error
      await calendars.confirm(g, work.id, { conflict: true })
    }
    return
  }
  // Outstanding changes belong to the recipient until resolved. Never replace their projection.
  if (g.pending || state.work.length || g.phase !== 'stale') return
  const now = (context.now ?? Date.now)()
  const scanned = await scan(context, sources, g.mode === 'full')
  const rows = scanned.map((read) => read.rows)
  const colors = context.calendarColors && colorsApproved && g.mode === 'full' && scanned.length
    ? g.sources.map(s => s.origin === 'native'
      ? normalizeCalendarColor(scanned.find(r => r.collection.uid === s.uid)?.collection.getMeta().color) : null)
    : undefined
  const { start, end } = coverageBounds(now)
  const snapshot = !sources.length && g.mode === 'scheduler'
    ? { coverageStart: start, coverageEnd: end, busy: [] }
    : makeSnapshot(native, rows, context.projection, now)
  const projection = 'full' in snapshot ? {
    full: snapshot.full.map(({ content, ...entry }) => ({ ...entry, ics: content })), skipped: [],
  } : snapshot
  await context.assertSourcesIdle(sources)
  assertCurrent()
  await calendars.publish(g, projection, colors)
}
