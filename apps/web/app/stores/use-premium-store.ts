import { create } from 'zustand'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { isIOSStore } from '@/app/lib/ios-store'

/** What a Free account just tried; the dialog names it first. */
export type PremiumFeature = 'calendar' | 'tasks' | 'contacts' | 'notes' | 'share'

interface PremiumState {
  feature: PremiumFeature | null
  /** Set by "Get Premium"; the subscription page opens its checkout once and clears it. */
  checkoutRequested: boolean
}

export const usePremiumStore = create<PremiumState>(() => ({ feature: null, checkoutRequested: false }))

/** Opens the Premium dialog; false in store builds, which never link to web payment. */
export function offerPremium(feature: PremiumFeature): boolean {
  if (isAndroidBundle || isIOSStore) return false
  usePremiumStore.setState({ feature })
  return true
}
