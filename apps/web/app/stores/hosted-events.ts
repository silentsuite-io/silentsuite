import { create } from 'zustand'
import type { CalendarEvent } from '@silentsuite/core'
import type { CalendarList } from './use-calendar-list-store'
import { isCurrentAccountEpoch } from '../lib/account-epoch'
import { androidDomainVisible } from '../lib/android-presentation'
import { HostedError, listSources, openHostedScope, type HostedScope, type HostedSession, type HostedSource } from '../lib/hosted-caldav/client'
import { calendarId, expired, operation, readable, snapshot, stale, type Snapshot } from '../lib/hosted-events/events'
import { forget, held, persist, purge, reconcile, restore, type Proposal } from '../lib/hosted-events/proposals'
import { useAuthStore } from './use-auth-store'

type Entry = { source: HostedSource; data?: Snapshot; proposals: Proposal[]; failed?: boolean }
type Calendar = CalendarList & { source: HostedSource; stale: boolean; proposals: Proposal[] }
type EventView = CalendarEvent & { revision: string; linked: { update: boolean; delete: boolean; scheduled: boolean; participants: string[] } }
const empty = { calendars: [] as Calendar[], events: [] as EventView[], unavailable: false }
export const useHostedEvents = create(() => empty)
let current: ReturnType<typeof controller> | undefined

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
  const active = () => current === instance && isCurrentAccountEpoch(session.epoch) && androidDomainVisible('calendar')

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
        try { purge(session, [...entries.keys()]) } catch { unavailable = true }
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
    useHostedEvents.setState({ calendars, events, unavailable })
    if (Number.isFinite(deadline)) timer = setTimeout(publish, Math.min(2147483647, Math.max(0, deadline - Date.now())))
  }

  async function load(scope: HostedScope, id: string, entry: Entry) {
    const { source } = entry
    const data = await snapshot(scope, source, entry.data)
    scope.assertCurrent()
    if (expired(source) || entries.get(id) !== entry) return
    entry.data = data
    entry.failed = false
    entry.proposals = await restore(session, id, scope)
    scope.assertCurrent()
    publish()
    for (const proposal of [...entry.proposals]) {
      if (held(proposal) || expired(source)) continue
      const phase = await reconcile(scope, () => write ??= openHostedScope(session, 'write'), source, data, proposal)
      scope.assertCurrent()
      if (entries.get(id) !== entry || expired(source)) return
      if (phase === 'applied') {
        forget(session, id, proposal)
        entry.proposals = entry.proposals.filter(p => p !== proposal)
        again = true
      } else if (phase !== proposal.phase) {
        proposal.phase = phase
        await persist(session, id, proposal, scope.assertCurrent)
        scope.assertCurrent()
      }
    }
  }

  async function refresh() {
    if (!active()) return
    publish()
    if (read) { again = true; return }
    const scope = read = openHostedScope(session, 'read')
    try {
      const result = await listSources(scope)
      scope.assertCurrent()
      const sources = result.enabled ? result.sources.filter(s => !expired(s)) : []
      const next = new Map<string, Entry>()
      for (const source of sources) {
        const id = calendarId(source)
        const old = entries.get(id)
        next.set(id, { ...(readable(source) ? old : undefined), source, proposals: readable(source) && old ? old.proposals : [] })
      }
      entries.clear()
      for (const [id, entry] of next) entries.set(id, entry)
      unavailable = !result.enabled
      publish()
      purge(session, sources.filter(readable).map(calendarId))
      for (const [id, entry] of next) {
        if (!readable(entry.source)) continue
        try { await load(scope, id, entry) } catch (error) {
          scope.assertCurrent()
          unavailable = true
          entry.failed = true
          if (error instanceof HostedError && [401, 403, 404, 409].includes(error.status)) {
            entries.delete(id)
            purge(session, [...entries.keys()])
          }
        }
        publish()
      }
    } catch (error) {
      if (read !== scope || !active()) return
      unavailable = true
      if (error instanceof HostedError && [401, 403, 404].includes(error.status)) {
        entries.clear()
        try { purge(session) } catch { /* Storage is unavailable. */ }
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

  function clear() {
    read?.close()
    write?.close()
    read = write = undefined
    again = false
    clearTimeout(timer)
    entries.clear()
    useHostedEvents.setState(empty)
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
    session, refresh, clear, save,
    toggle(id: string) { if (hidden.has(id)) hidden.delete(id); else hidden.add(id); publish() },
    dismiss(id: string, proposal: Proposal) {
      const entry = entries.get(id)
      if (!entry || !held(proposal) || proposal.phase === 'unknown') return
      forget(session, id, proposal)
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
