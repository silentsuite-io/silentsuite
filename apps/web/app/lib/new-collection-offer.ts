import { selectManagedBirthdayCalendarIds, selectRetiredBirthdayCalendarIds, useBirthdayMarkerStore } from '@/app/lib/birthday-calendar/markers'
import { getAccountEpoch } from '@/app/lib/account-epoch'
import { currentUsage, ownedCollections } from '@/app/lib/hosted-plan'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { offerPremium } from '@/app/stores/use-premium-store'

type NewCollection = 'calendar' | 'tasks' | 'contacts' | 'notes'

/**
 * For the "+" of a collection list: opens the Premium dialog and returns true when this Free
 * account already has its one collection. Asked before a name is typed, because the name field
 * submits again on blur and would reopen the dialog on the click that follows "Not now".
 */
export function useNewCollectionOffer(type: NewCollection): () => boolean {
  const free = useAuthStore((s) => s.hostedPlan === 'free')
  return () => free && offerIfFull(type)
}

function offerIfFull(type: NewCollection): boolean {
  const { collections, accountFingerprint } = useEtebaseStore.getState()
  const owned = ownedCollections(collections[type], currentUsage())
  if (!owned.length) return false
  if (type === 'calendar' && owned.length === 1) {
    // createCollection lets a personal calendar replace a leftover Birthdays one.
    const scope = [useBirthdayMarkerStore.getState().snapshot, getAccountEpoch(), accountFingerprint] as const
    if (selectManagedBirthdayCalendarIds(...scope).includes(owned[0]!.uid)
      || selectRetiredBirthdayCalendarIds(...scope).includes(owned[0]!.uid)) return false
  }
  return offerPremium(type)
}
