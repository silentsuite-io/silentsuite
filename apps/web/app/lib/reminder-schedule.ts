import { captureSessionBoundary, getAccountEpoch, isCurrentAccountEpoch } from './account-epoch'
import { NOTIFICATION_MAX_FUTURE_MS } from './constants'
import { getDeviceOwner, getSessionScope } from './session-scope'
import { devicePurposeKey, REMINDER_KEY } from './secure-storage'
import { normalizeServerUrl } from './server-url'
import { fetchWhoami, serverBase } from './sync-session-identity'
import { isUserSelfHosted } from './self-hosted'

type Reminder = { id: string; triggerAt: number; title: string }

async function deviceKey(current: () => boolean) {
  const owner = getDeviceOwner()
  const { useEtebaseStore } = await import('../stores/use-etebase-store')
  const { account, accountFingerprint } = useEtebaseStore.getState()
  if (!account?.authToken || !account.serverUrl || !accountFingerprint || !current()) return null
  const server = account.serverUrl
  const configured = normalizeServerUrl(localStorage.getItem('silentsuite-server-url') ?? '')
  if (serverBase(configured) !== serverBase(server) || isUserSelfHosted(server) !== (owner === null)) return null
  const { reminderDeadline } = await import('../stores/use-auth-store')
  const expires = owner === null ? Date.now() + NOTIFICATION_MAX_FUTURE_MS : reminderDeadline(owner)
  if (!expires) return null
  const active = () => current() && useEtebaseStore.getState().account === account
    && (owner === null || reminderDeadline(owner) === expires)
  // The hosted identity lookup starts in initialize and can finish after
  // calendar publication. Join it before choosing the generic fallback.
  if (owner !== null) {
    const { pendingLoginIdentity } = await import('./login-email-change')
    await pendingLoginIdentity()
  }
  return devicePurposeKey(REMINDER_KEY, server, accountFingerprint, expires, active, async (session, identity) => {
    const { restoreSession } = await import('@silentsuite/core')
    const saved = await restoreSession(server, session)
    if (!active() || !saved.authToken || saved.serverUrl !== server) return null
    // A session another tab renewed (same account and server, newer token) is adopted, not refused.
    if (saved.authToken !== account.authToken) {
      const { adoptStoredSession } = await import('./session-renewal')
      if (!await adoptStoredSession(account, saved) || !active()) return null
    }
    // Hosted sessions learn this via syncLoginIdentity. Self-hosted sessions
    // may need to bootstrap it once, using the restored session's own server.
    if (identity || owner !== null) return identity
    return fetchWhoami(saved.serverUrl, saved.authToken, { redirect: 'error', signal: AbortSignal.timeout(5000) })
  })
}

export async function sendReminderSchedule(worker: ServiceWorker, reminders: Reminder[], latest: () => boolean, locale = 'en', snoozeMinutes: 5 | 10 | 60 = 5, silent = false) {
  const boundary = captureSessionBoundary()
  const epoch = getAccountEpoch()
  const scope = getSessionScope()
  const current = () => latest() && boundary() && isCurrentAccountEpoch(epoch) && scope === getSessionScope()
  const presentation = { locale, snoozeMinutes, ...(silent ? { silent } : {}) }
  let alarms: object[] = reminders.map(({ id, triggerAt }) => ({ id, triggerAt, ...presentation }))
  if (scope === 'device' && reminders.length) {
    try {
      const entry = await deviceKey(current)
      if (entry && current()) {
        const { key, identity, server, profile, owner, generation, expires } = entry
        const encoder = new TextEncoder()
        alarms = await Promise.all(reminders.map(async ({ id, triggerAt, title }) => {
          const iv = crypto.getRandomValues(new Uint8Array(12))
          // Same ordered fields as public/notification-worker.js.
          const additionalData = encoder.encode(JSON.stringify(['reminder', 1, server, profile, owner,
            identity.id, identity.username, identity.loginVersion, generation, expires, id, triggerAt]))
          const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, key, encoder.encode(title))
          return { id, triggerAt, generation, expires, iv, ct, ...presentation }
        }))
      }
    } catch {
      // Unavailable storage or crypto leaves only generic reminders.
    }
  }
  // Old workers ignore this message type. Never send the old plaintext shape.
  if (current()) worker.postMessage({ type: 'SCHEDULE_ALARMS_V2', alarms })
}
