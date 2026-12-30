import type { NoteContactPair as Pair, NoteContactRef as Ref } from '@silentsuite/core'
import { useCalendarStore } from './use-calendar-store'
import { useContactStore } from './use-contact-store'
import { useEtebaseStore } from './use-etebase-store'
import { useExperimentalStore } from './use-experimental-store'
import { useNoteStore } from './use-note-store'
import { useTaskStore } from './use-task-store'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { isDesktopBundle } from '@/app/lib/desktop-bundle'
import { isIOSStore } from '@/app/lib/ios-store'

export function privateLinksEnabled(account: string) {
  const settings = useExperimentalStore.getState()
  return !isAndroidBundle && !isDesktopBundle && !isIOSStore && settings.hydrated && settings.privateLinksAccounts.includes(account)
}

export interface LinkTarget {
  kind: 'calendar' | 'tasks' | 'contacts' | 'notes'
  ref: Ref
  title: string
  date: Date
}

export function refKey(ref: Ref) {
  return JSON.stringify([ref.collectionUid, ref.itemUid])
}

// Only stored masters have a row here. Calendar views pass masterId for every occurrence.
export function linkTargets() {
  const state = useEtebaseStore.getState()
  const targets = new Map<string, LinkTarget>()
  function add(kind: LinkTarget['kind'], collectionUid: string | undefined, itemUid: string, title: string, date: Date) {
    if (!collectionUid || state.domainLoadState[kind] !== 'loaded' || state.itemTypeMap.get(itemUid) !== kind
      || state.itemCollectionMap.get(itemUid) !== collectionUid || !state.itemCache.has(itemUid)
      || state.itemCache.get(itemUid)?.isDeleted || !state.collections[kind].some(c =>
        c.uid === collectionUid && !c.isDeleted && [0, 1, 2].includes(c.accessLevel))) return
    const ref = { collectionUid, itemUid }
    targets.set(refKey(ref), { kind, ref, title, date })
  }
  for (const e of useCalendarStore.getState().events) add('calendar', e.calendarId, e.id, e.title, e.startDate)
  for (const t of useTaskStore.getState().tasks) add('tasks', t.listId, t.id, t.title, t.due_date ?? t.start_date ?? t.updated_at)
  for (const n of useNoteStore.getState().notes) add('notes', n.notebookId, n.id, n.title, n.updated_at)
  for (const c of useContactStore.getState().contacts) add('contacts', c.listId, c.id, c.displayName, c.updated_at)
  return targets
}

export function edge(a: Ref, b: Ref, targets = linkTargets()) {
  const left = targets.get(refKey(a))
  const right = targets.get(refKey(b))
  if (!left || !right || left === right) return
  const legacy = (left.kind === 'notes' && right.kind === 'contacts') || (right.kind === 'notes' && left.kind === 'contacts')
  const reverse = legacy ? right.kind === 'notes' : refKey(a) > refKey(b)
  return { legacy, pair: reverse ? { note: right.ref, contact: left.ref } : { note: left.ref, contact: right.ref } }
}

export function neighbours(anchor: Ref, pairs: readonly Pair[], query = '') {
  const targets = linkTargets()
  const key = refKey(anchor)
  if (!targets.has(key)) return []
  const results = new Map<string, LinkTarget>()
  for (const { note, contact } of pairs) {
    const other = refKey(note) === key ? contact : refKey(contact) === key ? note : null
    if (!other) continue
    const row = targets.get(refKey(other))
    if (row && row.title.toLowerCase().includes(query.trim().toLowerCase())) results.set(refKey(other), row)
  }
  return [...results.values()].sort((a, b) => b.date.getTime() - a.date.getTime() || a.title.localeCompare(b.title))
}
