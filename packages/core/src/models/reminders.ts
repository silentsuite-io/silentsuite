import { addICalDuration, parseICalDateValue, isRepeating, recurrenceTimeZone, type CalendarEvent } from './calendar-event.js'
import { changedOccurrences, expandEventsForRangeWithStatus } from './event-occurrences.js'
import { fromVTodo, type Task } from './task.js'
import { parseProperty, parseVAlarmBlock, type VAlarm } from '../utils/ical-parser.js'
import { parseICalDurationSeconds } from '../utils/ical-duration.js'
import { resolveTimeZone } from '../utils/zoned-time.js'

const CLOCK_CHANGE_MARGIN_MS = 2 * 86_400_000
// Each alarm can require its own recurrence window. Keep all alarms for serialization.
const MAX_SCHEDULED_ALARMS = 16

type AlarmOccurrence = { start: Date; end: Date; instance: Date; title: string }

export interface ReminderOccurrence {
  id: string
  alarmIndex: number
  occurrence: AlarmOccurrence
  triggerAt: number
  offset: number
  relatedEnd: boolean
  absoluteAt?: number
  localClock?: boolean
}

function alarmTiming(alarm: VAlarm | undefined, event: CalendarEvent, task?: Task) {
  if (!alarm || alarm.action.toUpperCase() !== 'DISPLAY') return null
  const param = (key: string) => alarm.triggerParams?.[key]?.replace(/^"(.*)"$/, '$1').toUpperCase()
  if (task && (!['DATE-TIME', 'DURATION'].includes(param('VALUE') ?? 'DURATION')
    || !['START', 'END'].includes(param('RELATED') ?? 'START'))) return null
  if (param('VALUE') === 'DATE-TIME') {
    const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(alarm.trigger)
    if (!match) return null
    const absoluteAt = Date.UTC(+match[1]!, +match[2]! - 1, +match[3]!, +match[4]!, +match[5]!, +match[6]!)
    if (new Date(absoluteAt).toISOString().replace(/[-:]/g, '').replace('.000', '') !== alarm.trigger) return null
    return { trigger: alarm.trigger, absoluteAt, relatedEnd: false, offset: 0 }
  }
  if (event.timezone && !resolveTimeZone(event.timezone)) return null
  const seconds = parseICalDurationSeconds(alarm.trigger)
  if (seconds === null) return null
  const relatedEnd = param('RELATED') === 'END'
  const local = !task && event.allDay && !relatedEnd && param('X-SILENTSUITE-LOCAL') === 'TRUE'
  return { trigger: alarm.trigger, absoluteAt: undefined, relatedEnd, offset: seconds * 1000, local }
}

function singleOccurrence(event: CalendarEvent, instance = event.startDate): AlarmOccurrence {
  return { start: event.startDate, end: event.endDate, instance, title: event.title }
}

function expandAlarmOccurrences(event: CalendarEvent, range: { start: Date; end: Date }, overrideRange = range): AlarmOccurrence[] {
  const { events, droppedCount } = expandEventsForRangeWithStatus([event], range, overrideRange)
  if (droppedCount) throw new RangeError('Could not expand the reminder series')
  return events.map((occurrence) => ({
    start: occurrence.startDate, end: occurrence.endDate, title: occurrence.title, instance: occurrence.instanceDate,
  }))
}

function makeReminder(itemId: string, alarmIndex: number, timing: NonNullable<ReturnType<typeof alarmTiming>>, occurrence: AlarmOccurrence): ReminderOccurrence {
  const { absoluteAt, offset, relatedEnd, trigger } = timing
  const { start, end, instance } = occurrence
  // A chosen hour belongs to the occurrence's local calendar day, even across a clock change.
  const triggerAt = timing.local
    ? new Date(start.getFullYear(), start.getMonth(), start.getDate(), 0, 0, offset / 1000).getTime()
    : absoluteAt ?? (relatedEnd ? end : start).getTime() + offset
  // A moved occurrence keeps its recurrence identity, even if it lands on another slot.
  const id = absoluteAt !== undefined
    ? `${itemId}_absolute_${alarmIndex}_${trigger}`
    : `${itemId}_${instance.getTime()}_${trigger}${relatedEnd ? `_end_${alarmIndex}` : alarmIndex ? `_${alarmIndex}` : ''}`
  return { id, alarmIndex, occurrence, triggerAt, offset, relatedEnd, absoluteAt, localClock: timing.local }
}

/** Resolve a still-pending alarm from the slot it was scheduled for, even outside the forward window. */
export function checkOverdue(previous: ReminderOccurrence, item: CalendarEvent | Task): ReminderOccurrence | null {
  if (previous.alarmIndex >= MAX_SCHEDULED_ALARMS) return null
  const task = 'completed' in item ? item : undefined
  const event = 'completed' in item ? taskEvent(item) : item
  if (!event || event.status?.toUpperCase() === 'CANCELLED') return null
  const same = (current: ReminderOccurrence) =>
    current.id === previous.id && current.triggerAt === previous.triggerAt ? current : null
  const own = task ? undefined : changedOccurrences(event).get(previous.occurrence.instance.getTime())
  const ownTiming = own && alarmTiming(own.alarms[previous.alarmIndex], own)
  const ownReminder = ownTiming
    && same(makeReminder(event.id, previous.alarmIndex, ownTiming, singleOccurrence(own, previous.occurrence.instance)))
  if (ownReminder) return ownReminder
  const timing = alarmTiming(event.alarms[previous.alarmIndex], event, task)
  if (!timing || (task && !taskAnchored(task, event, timing))) return null
  let occurrence = singleOccurrence(event)
  if (timing.absoluteAt === undefined && isRepeating(event)) {
    if (own) return null
    const { start, end, instance } = previous.occurrence
    try {
      // All-day events exclude their end. A due-only task has a single instant,
      // so include it in the lookup even when a moved date is a zero-length event.
      const from = task && +start === +end ? new Date(+start - 1) : start
      const slot = expandAlarmOccurrences(event, { start: from, end })
        .find((candidate) => candidate.instance.getTime() === instance.getTime())
      if (!slot) return null
      occurrence = slot
    } catch {
      return null
    }
  }
  return same(makeReminder(event.id, previous.alarmIndex, timing, occurrence))
}

/** A due date never substitutes for DTSTART. END requires DUE or DTSTART plus DURATION. */
function taskAnchored(task: Task, event: CalendarEvent, timing: NonNullable<ReturnType<typeof alarmTiming>>): boolean {
  if (timing.absoluteAt !== undefined) return true
  if (timing.relatedEnd ? !task.due_date && !event.duration : !task.start_date) return false
  const zone = timing.relatedEnd && task.due_ical?.tzid
  return !zone || !!resolveTimeZone(zone)
}

/** The window is open at both ends. Only a previously pending timer may fire overdue. */
export function reminderOccurrences(item: CalendarEvent | Task, now: number, until: number): ReminderOccurrence[] {
  const task = 'completed' in item ? item : undefined
  const event = 'completed' in item ? taskEvent(item) : item
  if (!event || event.status?.toUpperCase() === 'CANCELLED') return []
  const result: ReminderOccurrence[] = []
  const add = (reminder: ReminderOccurrence) => {
    if (reminder.triggerAt > now && reminder.triggerAt < until) result.push(reminder)
  }
  // A changed date of an event has its own reminders. Tasks keep those of the series.
  const changed = task ? new Map<number, CalendarEvent>() : changedOccurrences(event)
  for (let index = 0; index < Math.min(event.alarms?.length ?? 0, MAX_SCHEDULED_ALARMS); index++) {
    const timing = alarmTiming(event.alarms[index], event, task)
    if (!timing) continue
    if (task && !taskAnchored(task, event, timing)) continue
    let occurrences = [singleOccurrence(event)]
    if (timing.absoluteAt === undefined && isRepeating(event)) {
      // End anchors can belong to starts before the window. The margin covers nominal
      // durations that change across an offset transition.
      const length = timing.relatedEnd ? event.endDate.getTime() - event.startDate.getTime() : 0
      const margin = timing.relatedEnd || timing.local ? CLOCK_CHANGE_MARGIN_MS : 0
      const start = new Date(now - timing.offset - length - margin)
      const end = new Date(until - timing.offset - length + margin)
      if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime())) continue
      try {
        // Overrides have their own duration. Match their actual end against the alarm
        // window without expanding the whole series across its potentially long duration.
        const overrideRange = timing.relatedEnd ? {
          start: new Date(now - timing.offset),
          end: new Date(until - timing.offset),
        } : undefined
        occurrences = expandAlarmOccurrences(event, { start, end }, overrideRange)
      } catch {
        // Keep the base occurrence when the series cannot be expanded.
      }
    }
    for (const occurrence of occurrences) {
      if (timing.absoluteAt === undefined && changed.has(occurrence.instance.getTime())) continue
      add(makeReminder(event.id, index, timing, occurrence))
    }
  }
  for (const [instance, own] of changed) {
    for (const [index, alarm] of own.alarms.slice(0, MAX_SCHEDULED_ALARMS).entries()) {
      const timing = alarmTiming(alarm, own)
      if (!timing) continue
      // A fixed time copied from the series is the same reminder, whatever its place in the list.
      if (timing.absoluteAt !== undefined && result.some(({ absoluteAt }) => absoluteAt === timing.absoluteAt)) continue
      add(makeReminder(event.id, index, timing, singleOccurrence(own, new Date(instance))))
    }
  }
  return result
}

/** Typed read-only view. Keep the original blocks as the sole serialization source. */
export function taskAlarms(task: Task): VAlarm[] {
  return (task.unknownComponents ?? [])
    .filter(block => /^BEGIN:VALARM$/i.test(block[0] ?? '') && /^END:VALARM$/i.test(block.at(-1) ?? ''))
    .map(parseVAlarmBlock)
}

// Project task dates onto the same recurrence engine, without writing back to the task.
function taskEvent(task: Task): CalendarEvent | null {
  if (task.completed || task.status === 'completed' || task.status === 'cancelled' || task.percent_complete === 100) return null
  const alarms = taskAlarms(task)
  if (!alarms.length) return null
  const properties = (task.unknownProperties ?? []).map(parseProperty)
  const anchor = task.start_date ? task.start_ical : task.due_ical
  const timezone = anchor?.tzid
  const allDay = anchor?.kind === 'date'
  const floating = anchor?.kind === 'floating' || undefined
  const duration = !task.due_date ? properties.find(p => p.name === 'DURATION')?.value : undefined
  const durationEnd = duration && task.start_date
    ? addICalDuration(task.start_date, duration, allDay, recurrenceTimeZone({ allDay, timezone, floating }))
    : null
  const startDate = task.start_date ?? task.due_date ?? new Date(0)
  return {
    id: 'task:' + task.id, uid: task.uid, title: task.title, description: task.description,
    location: task.location ?? '', created: task.created_at, updated: task.updated_at,
    alarms, startDate, endDate: task.due_date ?? durationEnd ?? startDate,
    allDay, timezone, floating, duration: durationEnd ? duration : undefined,
    recurrenceRule: task.start_date || task.due_date ? properties.find(p => p.name === 'RRULE')?.value ?? null : null,
    exceptions: properties.filter(p => p.name === 'EXDATE').flatMap(p =>
      p.value.split(',').map(value => parseICalDateValue(value, p.params.TZID ?? timezone).date)),
    overrides: task.overrides?.map(block => taskOverride(block, !!task.start_date)),
  }
}

// A completed exception hides the original slot, including completion recorded by percentage.
function taskOverride(block: string[], hasStart: boolean): string[] {
  const override = fromVTodo(block.join('\r\n'))
  // An exception changing only DUE keeps a started task's original slot.
  // For a due-only series the moved DUE itself is the slot, with no START alarm.
  const lines = block.map(line => line.replace(/^DUE(?=[:;])/i, 'DTEND'))
  if (!override.start_date && override.due_date) {
    const anchor = hasStart ? 'RECURRENCE-ID' : 'DUE'
    const slot = block.find(line => line.toUpperCase().split(/[;:]/, 1)[0] === anchor)
    if (slot) lines.splice(1, 0, 'DTSTART' + slot.slice(anchor.length))
  }
  lines[0] = 'BEGIN:VEVENT'
  lines[lines.length - 1] = 'END:VEVENT'
  if (override.completed) lines.splice(1, 0, 'STATUS:CANCELLED')
  return lines
}

type ScheduledTime = Pick<ReminderOccurrence, 'id' | 'triggerAt'>

/** Cancel removed or retimed IDs before installing the replacement schedule for this account. */
export function cancelledReminderIds(previous: readonly ScheduledTime[], next: readonly ScheduledTime[]): string[] {
  const times = new Map(next.map(({ id, triggerAt }) => [id, triggerAt]))
  return previous.filter(({ id, triggerAt }) => times.get(id) !== triggerAt).map(({ id }) => id)
}
