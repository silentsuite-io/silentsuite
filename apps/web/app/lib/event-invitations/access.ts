'use client'

import { useSyncExternalStore } from 'react'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { isIOSStore } from '@/app/lib/ios-store'
import { isHostedBillingAccount } from '@/app/hooks/use-trial-countdown'
import { useAuthStore } from '@/app/stores/use-auth-store'

// Settings › Experimental switch, per browser profile and off by default. Turning it off hides
// every invitation control and stops any request to the hosted service.
const EXPERIMENT_KEY = 'silentsuite-experimental-event-invitations-v1'
const listeners = new Set<() => void>()

export function readEventInvitationExperiment(): boolean {
  try {
    return localStorage.getItem(EXPERIMENT_KEY) === 'on'
  } catch {
    return false
  }
}

/** Throws when browser storage refuses the write; the switch then stays as it was. */
export function writeEventInvitationExperiment(enabled: boolean): void {
  if (enabled) localStorage.setItem(EXPERIMENT_KEY, 'on')
  else localStorage.removeItem(EXPERIMENT_KEY)
  for (const listener of listeners) listener()
}

function subscribe(onChange: () => void) {
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === EXPERIMENT_KEY) onChange()
  }
  listeners.add(onChange)
  window.addEventListener('storage', onStorage)
  return () => {
    listeners.delete(onChange)
    window.removeEventListener('storage', onStorage)
  }
}

export function useEventInvitationsEnabled(): boolean {
  return useSyncExternalStore(subscribe, readEventInvitationExperiment, () => false)
}

/**
 * What this account may do with invitations:
 * - `off`: nothing is shown (switch off, no way to send in this app, or a hosted account not known
 *   to be Premium: a plan still unread, or one from before Free and Premium).
 * - `premium`: hosted Free; the control carries a Premium tag and sends nothing.
 * - `on`: `hosted` is "Send invitation" through SilentSuite (hosted accounts, rechecked by the
 *   service on every send); `device` is "Use my email app" (not in the Android or iOS app, which
 *   have no proven file handoff). Self-hosted and custom servers never ask the hosted service.
 */
export type InvitationAccess =
  | { kind: 'off' }
  | { kind: 'premium' }
  | { kind: 'on'; hosted: boolean; device: boolean }

export function invitationAccess(enabled: boolean, hostedPlan: string | null | undefined): InvitationAccess {
  if (!enabled) return { kind: 'off' }
  const hostedAccount = isHostedBillingAccount()
  if (hostedAccount && hostedPlan === 'free') return { kind: 'premium' }
  if (hostedAccount && hostedPlan !== 'premium') return { kind: 'off' }
  const hosted = hostedAccount
  const device = !isAndroidBundle && !isIOSStore
  return hosted || device ? { kind: 'on', hosted, device } : { kind: 'off' }
}

/** The access right now, asked again before each send: the plan or the switch may have changed since it was shown. */
export function currentInvitationAccess(): InvitationAccess {
  return invitationAccess(readEventInvitationExperiment(), useAuthStore.getState().hostedPlan)
}

export function useInvitationAccess(): InvitationAccess {
  const enabled = useEventInvitationsEnabled()
  const hostedPlan = useAuthStore((s) => s.hostedPlan)
  return invitationAccess(enabled, hostedPlan)
}
