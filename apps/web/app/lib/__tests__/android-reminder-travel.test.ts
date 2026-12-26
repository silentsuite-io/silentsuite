// @vitest-environment node
import { expect, it } from 'vitest'
import { fromVEvent } from '@silentsuite/core'
import vectors from '../../../../../packages/core/fixtures/reminders.json'
import { androidReminderRows } from '../android-reminders'

it('retains the original wall slots across travel and moves all-day alarms to local midnight', () => {
  const prior = process.env.TZ
  const { from, to, slots, pendingAt } = vectors.travel
  function inZone(zone: string) {
    process.env.TZ = zone
    return androidReminderRows(slots.map(({ ics }) => fromVEvent(ics)), Date.parse(vectors.now)).entries
  }
  try {
    const before = inZone(from)
    const after = inZone(to)
    expect(before.map(row => row.wall)).toEqual(slots.map(slot => slot.wall))
    expect(after.map(row => row.slot)).toEqual(before.map(row => row.slot))
    expect(after[0]!.at).not.toBe(before[0]!.at)
    expect(after[1]!.at).toBe(Date.parse(pendingAt))
  } finally {
    if (prior === undefined) delete process.env.TZ
    else process.env.TZ = prior
  }
})

it.each([
  ['20260308', 'PT9H', '2026-03-08'],
  ['20261101', 'PT9H', '2026-11-01'],
  ['20260311', '-PT159H', '2026-03-04'],
])('sends Android the local alarm time and matching instant for %s', (day, trigger, expected) => {
  const prior = process.env.TZ
  try {
    process.env.TZ = 'America/New_York'
    const event = fromVEvent(['BEGIN:VEVENT', 'UID:day', `DTSTART;VALUE=DATE:${day}`,
      'BEGIN:VALARM', 'ACTION:DISPLAY', `TRIGGER;X-SILENTSUITE-LOCAL=TRUE:${trigger}`, 'END:VALARM', 'END:VEVENT'].join('\r\n'))
    const at = Date.parse(`${expected}T09:00:00`)
    const [row] = androidReminderRows([event], at - 60000).entries
    expect(row).toMatchObject({ at, wall: `${expected}T09:00:00.000`, offset: 0 })
    expect(Date.parse(row!.wall) + row!.offset).toBe(row!.at)
  } finally {
    if (prior === undefined) delete process.env.TZ
    else process.env.TZ = prior
  }
})
