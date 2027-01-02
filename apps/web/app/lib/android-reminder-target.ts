import { useEffect, useRef } from 'react'
import { isRepeating, reminderOccurrences } from '@silentsuite/core'
import { getAccountEpoch, isCurrentAccountEpoch } from './account-epoch'
import { digest, reminderItemKey, type ReminderDomain, type ReminderItem } from './android-reminders'

const REMINDER_TARGET_EVENT = 'silentsuite-reminder-target'
const LIFETIME = 60_000
type Target = { id: string; instance?: Date }
/** A tapped reminder. Android knows only the digest of its entry and when it rang. */
let asked: { type: ReminderDomain; item: string; at: number; epoch: number; until: number } | null = null
let found: Target & { type: ReminderDomain } | null = null

const live = () => asked && isCurrentAccountEpoch(asked.epoch) && Date.now() < asked.until ? asked : null

export function askReminderTarget(type: ReminderDomain, item: string, at: number) {
  found = null
  asked = { type, item, at, epoch: getAccountEpoch(), until: Date.now() + LIFETIME }
}

/** Looks for the entry again whenever [items] change, because a tap can come before they are loaded. */
export async function findReminderTarget(type: ReminderDomain, items: ReminderItem[]) {
  const target = live()
  if (target?.type !== type) return
  for (const item of items) {
    if (await digest(reminderItemKey(item)) !== target.item) continue
    if (live() !== target) return
    asked = null
    const instance = reminderOccurrences(item, target.at - 1, target.at + 1)[0]?.occurrence.instance
    // After a change of time zone the occurrence may not be known. Never show another one for it.
    if (!instance && 'recurrenceRule' in item && isRepeating(item)) return
    found = { type, id: item.id, instance }
    window.dispatchEvent(new Event(REMINDER_TARGET_EVENT))
    return
  }
}

/** Opens the entry of a tapped reminder on the page that shows its type. */
export function useReminderTarget(type: ReminderDomain, open: (target: Target) => void) {
  const latest = useRef(open)
  latest.current = open
  useEffect(() => {
    const take = () => {
      if (found?.type !== type) return
      const target = found
      found = null
      latest.current(target)
    }
    take()
    window.addEventListener(REMINDER_TARGET_EVENT, take)
    return () => window.removeEventListener(REMINDER_TARGET_EVENT, take)
  }, [type])
}
