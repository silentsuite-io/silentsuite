'use client'

import { useSyncExternalStore } from 'react'
import { create } from 'zustand'
import { holdsSession, openCalendarScope, type CalendarSession as Session } from '../calendar-session'
import { getAll } from '@/app/lib/offline-queue'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useSyncStore } from '@/app/stores/use-sync-store'
import { approvingControl } from './approving-control'
import type { GrantSource } from './control'
import { SOURCE_FORMAT } from './kinds'
import type { PublisherStatus } from './poll'

export { useCalendarSession as useOutboundSession, useHydratedNativeAccount } from '../calendar-session'

const PREFERENCE_PREFIX = 'silentsuite-external-calendar-sharing-v1:'
const preferenceListeners = new Set<() => void>()

function optedIn(fingerprint: string) {
  try { return localStorage.getItem(PREFERENCE_PREFIX + fingerprint) === 'on' }
  catch { return false }
}

function subscribePreference(onChange: () => void) {
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key.startsWith(PREFERENCE_PREFIX)) onChange()
  }
  preferenceListeners.add(onChange)
  window.addEventListener('storage', onStorage)
  return () => {
    preferenceListeners.delete(onChange)
    window.removeEventListener('storage', onStorage)
  }
}

export function setSharingPreference(session: Session, enabled: boolean) {
  if (!holdsSession(session) || useAuthStore.getState().hostedPlan === 'free') return
  const key = PREFERENCE_PREFIX + session.fingerprint
  if (enabled) localStorage.setItem(key, 'on')
  else localStorage.removeItem(key)
  for (const change of preferenceListeners) change()
}

export function useExternalSharingEnabled(session: Session | null) {
  return useSyncExternalStore(subscribePreference, () => !!session && optedIn(session.fingerprint), () => false)
}

export function useCanShare(enabled: boolean) {
  // The publisher must wait for the account-scoped opt-in before checking write access.
  const canWrite = useAuthStore((s) => enabled && s.hostedPlan !== 'free' && s.isAuthenticated && s.canWrite())
  const online = useSyncStore((s) => s.isOnline)
  return canWrite && online
}

// 'passive' keeps existing scheduling shares current in every signed-in session that can write,
// without the per-browser opt-in that the sharing controls and full-access publishing need.
type Permission = 'revoke' | 'manual' | 'enabled' | 'write' | 'passive'

export function openOwnerScope(session: Session, permission: Permission) {
  const { account, fingerprint, epoch } = session
  const scope = openCalendarScope(session, {
    write: permission === 'write' || permission === 'passive',
    enabled: () => useAuthStore.getState().hostedPlan === 'free'
      ? permission === 'revoke'
      : permission !== 'revoke' && (permission === 'manual' || permission === 'passive' || optedIn(fingerprint)),
    subscribe: subscribePreference,
  })
  const { signal, assertCurrent } = scope
  return {
    owner: session,
    ...scope,
    account,
    control: approvingControl({ account, signal, assertCurrent }),
    async assertSourcesIdle(sources: readonly GrantSource[]) {
      assertCurrent()
      const queue = await getAll({ accountEpoch: epoch, accountFingerprint: fingerprint })
      assertCurrent()
      if (queue.some((entry) => sources.some(({ uid, kind }) => entry.collectionType === SOURCE_FORMAT[kind].store
        && (!entry.collectionUid || entry.collectionUid === uid || entry.targetCollectionUid === uid)))) {
        throw new Error('Pending collection changes')
      }
    },
  }
}

interface StatusEntry { session: Session; status: PublisherStatus }
export const useOutboundStatusStore = create<{ current: StatusEntry | null }>(() => ({ current: null }))

function sameSession(a: Session | undefined, b: Session | null) {
  return !!a && !!b && a.epoch === b.epoch && a.account === b.account && a.fingerprint === b.fingerprint
    && a.origin === b.origin && a.userId === b.userId
}

export function useOutboundStatus(session: Session | null) {
  return useOutboundStatusStore((s) => sameSession(s.current?.session, session) ? s.current?.status : undefined)
}
