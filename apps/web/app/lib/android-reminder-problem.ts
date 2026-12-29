import { create } from 'zustand'
import type { AndroidSettingsCommand, AndroidSettingsResult } from './android-settings-channel'
import type { ReminderDomain } from './android-reminders'

export type ReminderProblem = 'off' | 'notifications' | 'copies'

/** Why reminders of a type that only SilentSuite can ring for stay silent. Empty until Android has answered. */
export const useAndroidReminderProblem = create<Partial<Record<ReminderDomain, ReminderProblem>>>(() => ({}))

export function publishReminderProblems(status: AndroidSettingsResult<'readReminders'> | null) {
  const problems: Partial<Record<ReminderDomain, ReminderProblem>> = {}
  for (const type of status?.kept ?? []) {
    if (!status!.enabled) problems[type] = 'off'
    else if (!status!.permitted) problems[type] = 'notifications'
    // Android gives no revision while an old copy could ring too. A retry is only passing.
    else if (!status![type] && !status!.retrying) problems[type] = 'copies'
  }
  useAndroidReminderProblem.setState(problems, true)
}

/** The one command that repairs it. None of them leaves the page, so an open form keeps its text. */
export function repairReminders(type: ReminderDomain, problem: ReminderProblem): AndroidSettingsCommand {
  if (problem === 'off') return { operation: 'setReminders', args: { enabled: true } }
  if (problem === 'notifications') return { operation: 'openNotificationSettings', args: {} }
  return { operation: 'removePhoneCopies', args: { type } }
}
