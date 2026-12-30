import { create } from 'zustand'
import type { CalendarEvent } from '@silentsuite/core'
import type { CalendarList } from './use-calendar-list-store'
import { isCurrentAccountEpoch } from '../lib/account-epoch'
import { androidDomainVisible } from '../lib/android-presentation'
import { hadConnections, HostedError, listSources, openHostedScope, rememberConnections, type HostedScope, type HostedSession, type HostedSource } from '../lib/hosted-caldav/client'
import { calendarId, expired, operation, readable, snapshot, stale, type Snapshot } from '../lib/hosted-events/events'
import { forget, held, persist, purge, reconcile, restore, type Proposal } from '../lib/hosted-events/proposals'
import { useAuthStore } from './use-auth-store'

// With nothing connected: how soon a return to the app looks again, and the first wait after a failure.
const EMPTY_MS = 15 * 60_000
const RETRY_MS = 60_000

type Entry = { source: HostedSource; data?: Snapshot; proposals: Proposal[]; keepDrafts: boolean; failed?: boolean }
type Calendar = CalendarList & { source: HostedSource; stale: boolean; proposals: Proposal[] }
type EventView = CalendarEvent & { revision: string; linked: { update: boolean; delete: boolean; scheduled: boolean; participants: string[] } }
const empty = { calendars: [] as Calendar[], events: [] as EventView[], unavailable: false, supported: false, disabledEmpty: false }
export const useHostedEvents = create(() => empty)
let current: ReturnType<typeof controller> | undefined

// The workspace presents an uncertain but readable snapshot as stale, never as writable.
function workspaceSource(source: HostedSource): HostedSource {
  if (source.state !== 'uncertain' || !source.rights.includes('read')) return source
  return { ...source, state: 'active', stale: true, rights: ['read'] }
}

// Scan across epochs for this source only. Each draft is still authenticated with
// its full original key, and receipt updates and dismissal use that same epoch.
function draftPrefix(source: HostedSource) {
  const id = calendarId(source)
  return id.slice(0, id.lastIndexOf(':'))
}

function draftId(source: HostedSource, proposal: Proposal) {
  return calendarId({ ...source, epoch: proposal.body.epoch })
}

function canEdit(entry: Entry, action: 'create' | 'update' | 'delete', resourceId?: string) {
  const { source, data, proposals } = entry
  if (!data || entry.failed || !readable(source) || stale(source) || data.stale || source.atCapacity ||
      !source.rights.includes(action) || proposals.length >= 32) return false
  if (action === 'create') return !proposals.some(p => p.body.action === 'create' && p.phase === 'unknown')
  const member = data.members.get(resourceId!)
  return !!member && !member.scheduled && member.record.meta.capabilities[action] &&
    !proposals.some(p => p.body.action !== 'create' && p.body.resourceId === resourceId)
}

function controller(session: HostedSession) {
  const entries = new Map<string, Entry>()
  const hidden = new Set<string>()
  let timer: ReturnType<typeof setTimeout>
  let read: HostedScope | undefined
  let write: HostedScope | undefined
  let again = false
  let unavailable = false
  let connected = hadConnections(session)
  let supported = false
  let disabledEmpty = false
  let nextLook = 0
  let retry = 0
  const active = () => current === instance && isCurrentAccountEpoch(session.epoch) && androidDomainVisible('calendar')

  function purgeInaccessible() {
    const keep = [...entries.values()].filter(entry => entry.keepDrafts)
    purge(session, keep.map(entry => draftPrefix(entry.source)))
  }

  function publish() {
    if (!active()) return
    clearTimeout(timer)
    let deadline = Infinity
    const calendars: Calendar[] = []
    const events: EventView[] = []
    for (const [id, entry] of entries) {
      const { source, data, proposals } = entry
      if (expired(source)) {
        entries.delete(id)
        try { purgeInaccessible() } catch { unavailable = true }
        continue
      }
      if (source.validUntil) deadline = Math.min(deadline, Date.parse(source.validUntil))
      if (!stale(source)) deadline = Math.min(deadline, Date.parse(source.lastSuccess!) + 600000)
      calendars.push({ id, name: source.label || 'Connected calendar', color: '#047857', visible: !hidden.has(id),
        accessLevel: canEdit(entry, 'create') ? 2 : 0, source, proposals, stale: !!entry.failed || stale(source) || !!data?.stale })
      if (!data || !readable(source)) continue
      for (const [uid, { event, scheduled, participants }] of data.members) {
        events.push({ ...event, linked: { scheduled, participants,
          update: canEdit(entry, 'update', uid), delete: canEdit(entry, 'delete', uid) } })
      }
    }
    useHostedEvents.setState({ calendars, events, supported, disabledEmpty, unavailable: unavailable && connected })
    if (Number.isFinite(deadline)) timer = setTimeout(publish, Math.min(2147483647, Math.max(0, deadline - Date.now())))
  }

  async function load(scope: HostedScope, id: string, entry: Entry) {
    const { source } = entry
    const data = await snapshot(scope, source, entry.data)
    scope.assertCurrent()
    if (expired(source) || entries.get(id) !== entry) return
    entry.data = data
    entry.failed = false
    const drafts = await restore(session, draftPrefix(source), scope)
    scope.assertCurrent()
    if (expired(source) || entries.get(id) !== entry) return
    entry.proposals = drafts.filter(p => p.body.epoch <= source.epoch)
    publish()
    for (const proposal of [...entry.proposals]) {
      // The server keeps reading an unknown write back and may settle it later, so its receipt is checked again.
      if ((held(proposal) && proposal.phase !== 'unknown') || expired(source)) continue
      // Reconcile checks the receipt first and denies an unsent old-epoch edit before opening a write scope.
      const phase = await reconcile(scope, () => write ??= openHostedScope(session, 'write'), source, data, proposal)
      scope.assertCurrent()
      if (entries.get(id) !== entry || expired(source)) return
      if (phase === 'applied') {
        forget(session, draftId(source, proposal), proposal)
        entry.proposals = entry.proposals.filter(p => p !== proposal)
        again = true
      } else if (phase !== proposal.phase) {
        proposal.phase = phase
        await persist(session, draftId(source, proposal), proposal, scope.assertCurrent)
        scope.assertCurrent()
      }
    }
  }

  function settle(found: boolean, available = true) {
    supported = available
    nextLook = Date.now() + EMPTY_MS
    retry = 0
    connected = found
    rememberConnections(session, found)
  }

  /**
   * Keep connected calendars current. Most accounts have none: they are asked about at the start and
   * then only when the user returns after a while, so calendars connected elsewhere still appear.
   */
  function poll(returned = false) {
    if (read) return
    if (connected || ((returned || retry > 0) && Date.now() >= nextLook)) void refresh()
  }

  async function refresh() {
    if (!active()) return
    publish()
    if (read) { again = true; return }
    const scope = read = openHostedScope(session, 'read')
    try {
      const result = await listSources(scope)
      scope.assertCurrent()
      const next = new Map<string, Entry>()
      for (const listed of result.sources) {
        if (expired(listed) || listed.state === 'expired') continue
        const id = calendarId(listed)
        const old = entries.get(id)
        // Disabled listings still give authoritative membership and expiry, but omit rights and may omit labels.
        const listedForRead = listed.state === 'active' || listed.state === 'uncertain'
        const retainSnapshot = !result.enabled && listedForRead && old && readable(old.source)
        const source = workspaceSource(retainSnapshot
          ? { ...listed, label: old.source.label, rights: ['read'], stale: true }
          : listed)
        const previous = readable(source) ? old : undefined
        next.set(id, { ...previous, source, proposals: previous?.proposals ?? [], failed: !result.enabled || previous?.failed,
          keepDrafts: readable(source) || source.state === 'paused' || source.state === 'initializing' ||
            (!result.enabled && listedForRead) })
      }
      entries.clear()
      for (const [id, entry] of next) entries.set(id, entry)
      disabledEmpty = !result.enabled && !result.sources.length
      unavailable = !result.enabled
      settle(entries.size > 0)
      publish()
      purgeInaccessible()
      if (!result.enabled) return
      for (const [id, entry] of next) {
        if (!readable(entry.source)) continue
        try { await load(scope, id, entry) } catch (error) {
          scope.assertCurrent()
          unavailable = true
          entry.failed = true
          // A moving revision can exhaust the page restart (409) without revoking access.
          if (error instanceof HostedError && [401, 403, 404].includes(error.status)) {
            entries.delete(id)
            purgeInaccessible()
          }
        }
        publish()
      }
    } catch (error) {
      if (read !== scope || !active()) return
      unavailable = true
      // A server without the endpoint may omit CORS headers on its 404. Retry on return
      // without discarding any loaded calendars or unsent changes on a network failure.
      const missing = session.userId === 'self-hosted' && !connected && !supported && error instanceof HostedError && error.status === 0
      const missingList = error instanceof HostedError && error.status === 404
      if (missing || (missingList && !connected)) settle(false, false)
      else {
        retry = retry ? Math.min(retry * 2, EMPTY_MS) : RETRY_MS
        nextLook = Date.now() + retry
      }
      if (error instanceof HostedError && [401, 403, 404].includes(error.status)) {
        entries.clear()
        // A missing list endpoint hides the snapshot but cannot confirm a
        // revocation. The next successful listing reconciles encrypted drafts.
        if (!missingList) {
          try { purge(session) } catch { /* Storage is unavailable. */ }
        }
      }
      publish()
    } finally {
      scope.close()
      if (read === scope) {
        read = undefined
        write?.close()
        write = undefined
        if (again) { again = false; void refresh() }
      }
    }
  }

  function clear(sourceId?: string) {
    read?.close()
    write?.close()
    read = write = undefined
    again = false
    clearTimeout(timer)
    if (sourceId) {
      for (const [id, entry] of entries) {
        if (entry.source.sourceId === sourceId) entries.delete(id)
      }
      publish()
    } else {
      entries.clear()
      useHostedEvents.setState(empty)
    }
  }

  async function save(action: 'create' | 'update' | 'delete', event: CalendarEvent, patch?: Partial<CalendarEvent>, slot?: Date) {
    const id = event.calendarId!
    const entry = entries.get(id)
    const resourceId = event.id.slice(id.length + 1)
    function check() {
      const latest = entries.get(id)
      if (!active() || !latest || !useAuthStore.getState().canWrite() || !canEdit(latest, action, resourceId) ||
          (action !== 'create' && (latest.data?.members.get(resourceId)?.event.revision !== (event as EventView).revision ||
            !event.id.startsWith(id + ':')))) throw new Error('Reopen the event to review the current calendar.')
    }
    check()
    const body = operation(entry!.source, action, event, entry!.data?.members.get(resourceId), patch, slot)
    const proposal: Proposal = { body, title: event.title, phase: 'local' }
    try { await persist(session, id, proposal, check) } catch {
      throw new Error('Could not save this change. Check the calendar and encrypted storage.')
    }
    if (active() && entries.has(id)) {
      entries.get(id)!.proposals.push(proposal)
      void refresh()
    }
    return { ...event, id: action === 'create' ? id + ':' + body.opId : event.id }
  }

  const instance = {
    session, refresh, poll, clear, save,
    toggle(id: string) { if (hidden.has(id)) hidden.delete(id); else hidden.add(id); publish() },
    dismiss(id: string, proposal: Proposal) {
      const entry = entries.get(id)
      if (!entry || !held(proposal) || proposal.phase === 'unknown') return
      forget(session, draftId(entry.source, proposal), proposal)
      entry.proposals = entry.proposals.filter(p => p !== proposal)
      publish()
    },
  }
  return instance
}

export function startHostedEvents(session: HostedSession) {
  current?.clear()
  current = controller(session)
  void current.refresh()
  return current
}

export function resetHostedEvents(signOut = false) {
  if (signOut && current) {
    try { purge(current.session) } catch { /* Storage is unavailable. */ }
  }
  current?.clear()
  current = undefined
}

export function hostedEvents() { return current }

export function saveHostedEvent(...args: Parameters<NonNullable<typeof current>['save']>) {
  if (!current) throw new Error('Reopen the connected calendar.')
  return current.save(...args)
}
