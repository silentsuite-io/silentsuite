'use client'

import { useEffect } from 'react'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { useAndroidNotesVisible } from '@/app/lib/android-presentation'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useExperimentalStore } from '@/app/stores/use-experimental-store'

/**
 * Whether Notes is shown. In browsers, the desktop app and the iOS build it is
 * shown for every signed-in account. The Android app follows its own editor choice.
 */
export function useNotesEnabled(): boolean {
  const signedIn = useEtebaseStore((state) => !!state.accountFingerprint)
  const androidNotesVisible = useAndroidNotesVisible()
  useEffect(() => {
    // Mounted on every page through the navigation, this keeps the other
    // experimental settings (such as live calendar updates) loaded as before.
    if (!isAndroidBundle) useExperimentalStore.getState().hydrate()
  }, [])
  return isAndroidBundle ? androidNotesVisible : signedIn
}
