'use client'

import { useEffect } from 'react'
import { create } from 'zustand'
import { openCalendarScope, type CalendarSession as Session } from '../calendar-session'
import { isIOSStore } from '@/app/lib/ios-store'
import { getAll } from '@/app/lib/offline-queue'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useSyncStore } from '@/app/stores/use-sync-store'
import { approvingControl } from './approving-control'
import type { GrantSource } from './control'
import { SOURCE_FORMAT } from './kinds'
import type { PublisherStatus } from './poll'

export { useCalendarSession as useOutboundSession, useHydratedNativeAccount } from '../calendar-session'

/** On for every account that may share. The iOS app has no sharing pages and only keeps scheduling shares current. */
export function useExternalSharingEnabled(session: Session | null) {
  const free = useAuthStore((s) => s.hostedPlan === 'free')
  return !!session && !free && !isIOSStore
}

export function useSharingWriteAccess() {
  return useAuthStore((s) => s.hostedPlan !== 'free' && s.isAuthenticated && s.canWrite())
}

export function useCanShare(enabled: boolean) {
  const canWrite = useSharingWriteAccess()
  const online = useSyncStore((s) => s.isOnline)
  return enabled && canWrite && online
}

// 'passive' only keeps existing scheduling shares current; the iOS app uses it because it has no sharing pages.
type Permission = 'revoke' | 'manual' | 'enabled' | 'write' | 'passive'

export function openOwnerScope(session: Session, permission: Permission) {
  const { account, fingerprint, epoch } = session
  const scope = openCalendarScope(session, {
    write: permission === 'write' || permission === 'passive',
    enabled: () => useAuthStore.getState().hostedPlan === 'free'
      ? permission === 'revoke'
      : permission !== 'revoke' && (permission === 'manual' || permission === 'passive' || !isIOSStore),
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
/** `viewers` counts open sharing pages and `changes` counts shares made here: both make the publisher look at once. */
export const useOutboundStatusStore = create<{ current: StatusEntry | null; viewers: number; changes: number }>(
  () => ({ current: null, viewers: 0, changes: 0 }),
)

/** The sharing pages need the server's capabilities and the current list, which nothing else asks for. */
export function useSharingViewer() {
  useEffect(() => {
    useOutboundStatusStore.setState((s) => ({ viewers: s.viewers + 1 }))
    return () => useOutboundStatusStore.setState((s) => ({ viewers: s.viewers - 1 }))
  }, [])
}

export function shareCreated() {
  useOutboundStatusStore.setState((s) => ({ changes: s.changes + 1 }))
}

function sameSession(a: Session | undefined, b: Session | null) {
  return !!a && !!b && a.epoch === b.epoch && a.account === b.account && a.fingerprint === b.fingerprint
    && a.origin === b.origin && a.userId === b.userId
}

export function useOutboundStatus(session: Session | null) {
  return useOutboundStatusStore((s) => sameSession(s.current?.session, session) ? s.current?.status : undefined)
}
