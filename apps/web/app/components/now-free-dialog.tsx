'use client'

import { useEffect, useState } from 'react'
import { usePathname, useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { X } from 'lucide-react'
import { getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import type { FreeOffer } from '@/app/lib/account-notice'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { isDesktopBundle } from '@/app/lib/desktop-bundle'
import { markSessionPopupShown, sessionPopupShown } from '@/app/lib/session-popup'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'
import { usePreferencesSyncStore } from '@/app/stores/use-preferences-sync-store'
import { ContinueFree, useFreeOfferText } from './continue-free'
import { useFreeChoiceNeeded } from './free-plan'
import { ModalDialog } from './modal-dialog'

const SUBSCRIPTION_PAGE = '/settings/subscription'
/** After this, a late usage answer no longer moves the person to another page. */
const CHOICE_WAIT_MS = 10_000

/** The offer this account still has to see as a pop-up, or null. */
export function useNowFreeOffer(): FreeOffer | null {
  const epoch = getAccountEpoch()
  const ready = usePreferencesSyncStore((state) => state.status === 'ready' && state.operationEpoch === epoch)
  const seen = usePreferencesStore((state) => state.nowFreeNoticeSeen)
  const offer = useAuthStore((state) => state.freeOffer)
  // The subscription page shows the same offer in its card.
  const onPlanPage = usePathname() === SUBSCRIPTION_PAGE
  // The Android app has no plan page, and the desktop account check does not read the offer.
  if (isAndroidBundle || isDesktopBundle || onPlanPage || !ready || seen || sessionPopupShown('now-free')) return null
  return offer
}

/** Offers the Free plan once to an account Billing lets move to it. */
export function NowFreeDialog() {
  const offer = useNowFreeOffer()
  const [moved, setMoved] = useState(false)
  return (
    <>
      {offer && <NowFreeContent offer={offer} epoch={getAccountEpoch()} onMovedToFree={() => setMoved(true)} />}
      {moved && <OpenFreeChoices onDone={() => setMoved(false)} />}
    </>
  )
}

function NowFreeContent({ offer, epoch, onMovedToFree }: { offer: FreeOffer; epoch: number; onMovedToFree: () => void }) {
  const t = useTranslations('NowFree')
  const text = useFreeOfferText(offer)
  const [busy, setBusy] = useState(false)
  useEffect(() => { markSessionPopupShown('now-free') }, [])

  function markSeen() {
    if (!isCurrentAccountEpoch(epoch)) return
    usePreferencesStore.getState().markNowFreeNoticeSeen()
    void usePreferencesSyncStore.getState().pushNow().catch(() => {})
  }
  // The answer to a started move must not arrive unseen.
  const dismiss = () => { if (!busy) markSeen() }

  return (
    <ModalDialog
      title={t('title')}
      description={text.join(' ')}
      onClose={dismiss}
      closeOnEscape
      closeOnBackdrop
      className="max-h-[90dvh] overflow-y-auto [&>h2]:mb-3 [&>h2]:pr-9"
    >
      <button
        type="button"
        aria-label={t('close')}
        disabled={busy}
        onClick={dismiss}
        className="absolute right-3 top-3 rounded-lg p-2 text-[rgb(var(--muted))] hover:bg-[rgb(var(--background))]"
      >
        <X aria-hidden="true" className="h-5 w-5" />
      </button>
      <ContinueFree
        offer={offer}
        dialog={{ onNotNow: dismiss, onBusyChange: setBusy }}
        onSettled={(plan) => {
          markSeen()
          if (plan === null) return
          if (plan === 'free') onMovedToFree()
          void useAuthStore.getState().fetchSubscription()
        }}
      />
    </ModalDialog>
  )
}

/** Opens the chooser if the account holds more than Free lets it edit. The shell reads the usage once the plan is Free. */
function OpenFreeChoices({ onDone }: { onDone: () => void }) {
  const needed = useFreeChoiceNeeded()
  const router = useRouter()
  useEffect(() => {
    const timer = window.setTimeout(onDone, CHOICE_WAIT_MS)
    return () => window.clearTimeout(timer)
  // One deadline per move, not per render.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  useEffect(() => {
    if (needed === null) return
    if (needed) router.push(SUBSCRIPTION_PAGE)
    onDone()
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [needed])
  return null
}
