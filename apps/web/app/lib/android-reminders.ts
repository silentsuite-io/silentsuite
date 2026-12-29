import { overriddenOccurrence, reminderOccurrences, type CalendarEvent, type Task } from '@silentsuite/core'
import type { AndroidSettingsClient, AndroidSettingsArgs } from './android-settings-channel'
import { NOTIFICATION_MAX_FUTURE_MS } from './constants'

export type ReminderItem = CalendarEvent | Task
export type ReminderDomain = 'calendar' | 'tasks'
type Entry = Omit<AndroidSettingsArgs['stageReminder'], 'lease' | 'index'>
const limit = 128
const grace = 60 * 60 * 1000
const encoder = new TextEncoder()

function wall(date: Date) {
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000)
  return local.toISOString().slice(0, -1)
}

export async function digest(key: string) {
  const bytes = await crypto.subtle.digest('SHA-256', encoder.encode(key))
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('')
}

export function reminderItemKey(item: ReminderItem) {
  return JSON.stringify(['completed' in item ? item.listId : item.calendarId, item.id])
}

function local(form?: { kind: string }) {
  return form?.kind === 'floating' || form?.kind === 'date'
}

/** Only the local wall slot survives travel. An override may change the anchor's form independently. */
export function androidReminderRows(items: ReminderItem[], now: number) {
  const rows: Entry[] = []
  const compare = (a: Entry, b: Entry) => a.at - b.at || (a.slot < b.slot ? -1 : a.slot > b.slot ? 1 : 0)
  for (const item of items) {
    const key = reminderItemKey(item)
    for (const r of reminderOccurrences(item, now - grace - 1, now + NOTIFICATION_MAX_FUTURE_MS)) {
      const { instance, start, end, title } = r.occurrence
      const relative = r.absoluteAt === undefined
      const task = 'completed' in item
      const localSlot = task ? local(item.start_ical ?? item.due_ical) : item.allDay || item.floating
      const event = task ? null : overriddenOccurrence(item, instance) ?? item
      const localAnchor = task ? local(r.relatedEnd ? item.due_ical ?? item.start_ical : item.start_ical)
        : event?.allDay || event?.floating
      const slot = relative && localSlot
        ? [wall(instance), r.alarmIndex, r.relatedEnd, r.offset]
        : r.id
      // Android reanchors wall + elapsed offset on travel. A chosen local hour is itself the anchor.
      const clock = r.localClock && localAnchor
      rows.push({
        item: key, slot: JSON.stringify([key, slot]), at: r.triggerAt,
        wall: clock ? wall(new Date(r.triggerAt)) : relative && localAnchor ? wall(r.relatedEnd ? end : start) : '',
        offset: clock ? 0 : r.offset, title: Array.from(title).slice(0, 128).join(''),
      })
      if (rows.length >= limit * 2) rows.sort(compare).length = limit + 1
    }
  }
  rows.sort(compare)
  return { entries: rows.slice(0, limit), limited: rows.length > limit }
}

/** Empty item means a complete authoritative type snapshot. Otherwise replace just that item's alarms. */
export async function publishReminders(client: AndroidSettingsClient, type: ReminderDomain, revision: string,
  items: ReminderItem[], item: string, current: () => boolean) {
  const { entries, limited } = androidReminderRows(items, Date.now())
  const target = item && await digest(item)
  if (!current()) return false
  const { lease } = await client.request({ operation: 'beginReminders',
    args: { type, revision, item: target, count: entries.length, limited } })
  for (const [index, entry] of entries.entries()) {
    const [item, slot] = await Promise.all([digest(entry.item), digest(entry.slot)])
    if (!current()) return false
    await client.request({ operation: 'stageReminder', args: { ...entry, item, slot, lease, index } })
  }
  if (!current()) return false
  await client.request({ operation: 'commitReminders', args: { lease } })
  return true
}
