import { buildAlarmTrigger, parseAlarmTriggerMinutes, resolveTimeZone, taskAlarms, zoneOffsetMs } from '@silentsuite/core'
import type { Task, TaskICalDate } from '@silentsuite/core'

const pad = (n: number) => String(n).padStart(2, '0')

const isoDay = (date: Date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`

/** The HH:mm of a task's start or due date in this device's zone, or '' when it is a plain date. */
export function taskTime(date: Date | null | undefined, source?: TaskICalDate): string {
  if (!date || source?.kind === 'date') return ''
  if (!source && !date.getHours() && !date.getMinutes() && !date.getSeconds()) return ''
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** A repeating task keeps the form of its start: other values drop its exceptions and end date. */
export function isRepeatingTask(task: Task | undefined): boolean {
  return !!task?.overrides?.length || !!task?.unknownProperties?.some((line) => /^(RRULE|RDATE)[;:]/i.test(line))
}

/**
 * A day and time picked in this device's zone. An existing time zone is kept, so a repeating task
 * from another app still follows its own clock changes. A new time is an instant in UTC, which
 * every calendar app can read without a zone definition.
 */
function taskDate(day: string, time: string, source?: TaskICalDate): { date: Date | null; ical?: TaskICalDate } {
  if (!day) return { date: null }
  const [y, m, d] = day.split('-').map(Number)
  if (!time) return { date: new Date(y!, m! - 1, d!), ical: { kind: 'date', value: day.replaceAll('-', '') } }
  const [hour, minute] = time.split(':').map(Number)
  const date = new Date(y!, m! - 1, d!, hour!, minute!)
  const wall = (offset: number) => new Date(date.getTime() + offset).toISOString().slice(0, 19).replace(/[-:]/g, '')
  const local = () => wall(-date.getTimezoneOffset() * 60_000)
  if (source?.kind === 'floating') return { date, ical: { kind: 'floating', value: local() } }
  if (source?.kind === 'tzid' && source.tzid) {
    // An unknown zone is read as local time, so it is written back the same way.
    const zone = resolveTimeZone(source.tzid)
    return { date, ical: { kind: 'tzid', value: zone ? wall(zoneOffsetMs(zone, date.getTime())) : local(), tzid: source.tzid } }
  }
  return { date, ical: { kind: 'utc', value: `${wall(0)}Z` } }
}

/** A real start time cannot be dropped to make a date-only due compatible. */
export function requiresTimedDue(task?: Task): boolean {
  const start = taskTime(task?.start_date, task?.start_ical)
  return !!start && (start !== '00:00' || isRepeatingTask(task))
}

/** What the date fields hold: ISO days or '', and HH:mm or ''. */
export interface TaskDays { start: string; due: string; dueTime: string }

/** The dates to save after an edit from `was` to `next`; a date that did not change is left out. */
export function taskDatesPatch(next: TaskDays, was: TaskDays, task?: Task): Partial<Task> {
  const startTime = taskTime(task?.start_date, task?.start_ical)
  const dueChanged = next.due !== was.due || (next.due !== '' && next.dueTime !== was.dueTime)
  // iCalendar wants start and due in the same form. The start has no time field of its own, so it
  // begins at midnight once the due date has a time and is a plain date again without one. A real
  // start time set in another app is never dropped, even when the due date has none.
  let nextStartTime = startTime
  if (next.due && !isRepeatingTask(task) && (dueChanged || next.start !== was.start)) {
    if (next.dueTime) nextStartTime = startTime || '00:00'
    else if (startTime === '00:00') nextStartTime = ''
  }
  const patch: Partial<Task> = {}
  if (next.start !== was.start || (task?.start_date && nextStartTime !== startTime)) {
    // Only its form changes unless a day was picked: a day synced meanwhile stays.
    const day = next.start === was.start && task?.start_date ? isoDay(task.start_date) : next.start
    const start = taskDate(day, nextStartTime, task?.start_ical ?? task?.due_ical)
    patch.start_date = start.date
    patch.start_ical = start.ical
  }
  if (dueChanged) {
    const due = taskDate(next.due, next.dueTime, task?.due_ical ?? task?.start_ical)
    patch.due_date = due.date
    patch.due_ical = due.ical
  }
  return patch
}

const isAlarm = (block: string[]) => /^BEGIN:VALARM$/i.test(block[0] ?? '')

// Compare complete blocks: distinct alarms can have the same visible offset.
export function taskAlarmBlocks(task?: Task): string[][] {
  return task?.unknownComponents?.filter(isAlarm) ?? []
}

/**
 * Minutes before the due time of a task's reminder, '' without one, or null for reminders this
 * editor cannot show (several, or tied to something else), which are kept as they are.
 */
export function taskReminder(task: Task | undefined): string | null {
  const alarms = task ? taskAlarms(task) : []
  if (alarms.length !== taskAlarmBlocks(task).length) return null
  if (alarms.length === 0) return ''
  const { action, trigger, triggerParams } = alarms[0]!
  const minutes = parseAlarmTriggerMinutes(trigger)
  if (alarms[0]!.source?.some(line => /^(REPEAT|DURATION)[;:]/i.test(line))) return null
  if (alarms.length > 1 || action.toUpperCase() !== 'DISPLAY' || triggerParams?.['RELATED']?.toUpperCase() !== 'END'
    || minutes === null || !Number.isInteger(minutes) || minutes < 0) return null
  return String(minutes)
}

/** The task's subcomponents with its reminder replaced by one that follows the due time. */
export function withTaskReminder(task: Task | undefined, minutes: string): string[][] {
  const blocks = task?.unknownComponents ?? []
  // Only a single editable DISPLAY alarm reaches here. Keep its description and vendor properties.
  if (minutes && blocks.some(isAlarm)) {
    const trigger = buildAlarmTrigger(Number(minutes))
    return blocks.map(block => !isAlarm(block) ? block : block.map(line =>
      /^TRIGGER[;:]/i.test(line) ? line.slice(0, line.lastIndexOf(':') + 1) + trigger : line))
  }
  const others = blocks.filter(block => !isAlarm(block))
  return minutes === '' ? others : [...others, [
    'BEGIN:VALARM', 'ACTION:DISPLAY', `TRIGGER;RELATED=END:${buildAlarmTrigger(Number(minutes))}`, 'DESCRIPTION:Reminder', 'END:VALARM',
  ]]
}
