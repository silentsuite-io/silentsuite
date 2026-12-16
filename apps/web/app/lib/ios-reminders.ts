import { isIOSStore } from './ios-store'

const key = 'silentsuite-ios-reminders-with-titles'
type ReminderBridge = { postMessage: (command: 'enable' | 'clear' | { time: number; title: string }[]) => Promise<boolean> }

export function remindersBridge() {
  const host = window as Window & { webkit?: { messageHandlers?: { reminders?: ReminderBridge } } }
  return host.webkit?.messageHandlers?.reminders
}

export function remindersOwner() {
  try { return localStorage.getItem(key) } catch { return null }
}

export function setRemindersOwner(owner: string | null) {
  if (owner) localStorage.setItem(key, owner)
  else localStorage.removeItem(key)
  window.dispatchEvent(new Event(key))
}

export function watchReminders(change: () => void) {
  window.addEventListener(key, change)
  return () => window.removeEventListener(key, change)
}

export async function clearIOSReminders(current?: () => boolean) {
  if (!isIOSStore || (current && !current())) return
  const clear = remindersBridge()?.postMessage('clear')
  try { setRemindersOwner(null) } finally { await clear }
}
