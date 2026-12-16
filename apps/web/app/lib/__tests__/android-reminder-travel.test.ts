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
