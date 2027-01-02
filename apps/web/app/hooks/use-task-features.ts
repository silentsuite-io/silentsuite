'use client'

import { useEffect } from 'react'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useExperimentalStore } from '@/app/stores/use-experimental-store'

/** Which task features this account turned on in Settings > Experimental on this device. */
export function useTaskFeatures(): { subtasks: boolean; timeTracking: boolean } {
  const account = useEtebaseStore((s) => s.accountFingerprint)
  const subtasks = useExperimentalStore((s) => s.hydrated && !!account && s.subtasksAccounts.includes(account))
  const timeTracking = useExperimentalStore((s) => s.hydrated && !!account && s.timeTrackingAccounts.includes(account))
  useEffect(() => { useExperimentalStore.getState().hydrate() }, [])
  return { subtasks, timeTracking }
}
