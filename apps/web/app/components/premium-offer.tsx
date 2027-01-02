'use client'

import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useLocale, useTranslations } from 'next-intl'
import { Check, ChevronDown, ChevronRight, Crown, X } from 'lucide-react'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { wholeEuros } from '@/app/lib/annual-offer-presentation'
import { fetchAuthenticatedAccountOffer } from '@/app/lib/billing-v2'
import { BILLING_API_URL } from '@/app/lib/config'
import { isAndroidOwnServer } from '@/app/lib/android-server-transport'
import { isDesktopBundle } from '@/app/lib/desktop-bundle'
import { isSelfHosted } from '@/app/lib/self-hosted'
import { isIOSStore } from '@/app/lib/ios-store'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { usePremiumStore } from '@/app/stores/use-premium-store'
import { DesktopBrowserLink } from './desktop-browser-link'
import { ModalDialog } from './modal-dialog'

const BENEFITS = ['collections', 'sharing', 'connectedCalendars', 'contacts', 'storage'] as const
/** "Don't show again" keeps only the crown, in this browser. */
const SMALL_BUTTON_KEY = 'silentsuite-premium-button'

export function PremiumBenefits({ benefits = BENEFITS }: {
  benefits?: readonly (typeof BENEFITS[number] | 'moreNotes' | 'webCalendars')[]
}) {
  const t = useTranslations('Premium')
  return (
    <ul className="space-y-2 text-left text-sm text-[rgb(var(--foreground))]">
      {benefits.map(benefit => (
        <li key={benefit} className="flex gap-2.5">
          <Check className="mt-0.5 h-4 w-4 shrink-0 text-[rgb(var(--primary-text))]" aria-hidden="true" />
          <span>{t(`benefits.${benefit}`)}</span>
        </li>
      ))}
    </ul>
  )
}

/** Price from this account's own offer, so nothing is shown that Billing did not quote. */
function PremiumPrice({ showBonus = false }: { showBonus?: boolean }) {
  const t = useTranslations('Premium')
  const panel = useTranslations('PaymentPanel')
  const invitation = useTranslations('InvitationCode')
  const locale = useLocale()
  const [quote, setQuote] = useState<{ price: string; partner?: string; friend?: boolean } | null>(null)
  useEffect(() => {
    let live = true
    fetchAuthenticatedAccountOffer({
      fetcher: (input, init) => fetch(input, { ...init, credentials: 'include' }),
      billingApiUrl: BILLING_API_URL,
    }).then(({ offer: { offer, partnerBonus, friendMonths } }) => {
      if (live) setQuote({ price: wholeEuros(offer.monthlyEquivalentMinor, offer.currency, locale), partner: partnerBonus?.partner, friend: !!friendMonths })
    }, () => { /* No price here; the checkout shows it. */ })
    return () => { live = false }
  }, [locale])
  return <>
    <p className="mt-1 min-h-5 text-sm text-[rgb(var(--primary-text))]">{quote && t('price', { price: quote.price })}</p>
    {showBonus && (quote?.partner || quote?.friend) && <p className="mt-3 break-words rounded-lg bg-emerald-500/15 p-3 text-sm font-semibold text-[rgb(var(--primary-text))]">{quote.partner ? panel('partner', { partner: quote.partner }) : invitation('bonus')}</p>}
  </>
}

function GetPremium({ onClose, className, children }: {
  onClose?: () => void; className?: string; children?: React.ReactNode
}) {
  const t = useTranslations('Premium')
  return (
    <DesktopBrowserLink
      href="/settings/subscription"
      onClick={(event) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey) return
        usePremiumStore.setState({ checkoutRequested: true })
        onClose?.()
      }}
      className={className ?? "mt-5 flex min-h-11 w-full items-center justify-center rounded-lg bg-emerald-700 px-4 text-sm font-semibold text-white transition-colors hover:bg-emerald-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 focus-visible:ring-offset-2"}
    >
      {children ?? t('get')}
    </DesktopBrowserLink>
  )
}

const QUIET = 'mt-2 min-h-11 px-3 text-sm text-[rgb(var(--muted))] underline underline-offset-4 hover:text-[rgb(var(--foreground))]'

/** The Android card explains benefits in place. Store builds must not direct users to web checkout. */
export function SettingsPremiumCard({ wideOnly = false }: { wideOnly?: boolean }) {
  const t = useTranslations('Premium')
  const free = useAuthStore(s => !!s.user && s.user.id !== 'self-hosted' && s.hostedPlan === 'free'
    && !!s.subscriptionStatus && s.subscriptionStatus !== 'billing_unavailable')
  if (!free || isSelfHosted || isIOSStore || isDesktopBundle || (isAndroidBundle && isAndroidOwnServer())) return null

  const card = 'rounded-2xl border border-[rgb(var(--primary))]/30 bg-[rgb(var(--primary))]/10 text-[rgb(var(--foreground))]'
  const action = 'flex cursor-pointer items-center gap-3 rounded-2xl p-4 hover:bg-[rgb(var(--primary))]/5 focus-visible:outline-2 focus-visible:outline-[rgb(var(--focus-ring))]'
  const content = <>
    <Crown aria-hidden className="h-6 w-6 shrink-0 text-[rgb(var(--primary-text))]" />
    <span className="flex-1">
      <span className="block text-lg font-semibold">{t('upgrade')}</span>
      <span className="mt-1 block text-sm">{t('benefits.collections')}</span>
      <span className="block text-sm">{t('benefits.sharing')}</span>
    </span>
  </>
  if (isAndroidBundle) return (
    <details className={card + ' group'}>
      <summary className={action + ' list-none [&::-webkit-details-marker]:hidden'}>
        {content}
        <ChevronDown aria-hidden className="h-5 w-5 shrink-0 group-open:rotate-180" />
      </summary>
      <div className="px-4 pb-4"><PremiumBenefits benefits={['moreNotes', 'webCalendars']} /></div>
    </details>
  )
  return (
    <GetPremium className={card + ' ' + action + (wideOnly ? ' max-lg:hidden' : '')}>
      {content}
      <ChevronRight aria-hidden className="h-5 w-5 shrink-0" />
    </GetPremium>
  )
}

const CLOSE = 'absolute right-1 top-1 grid h-11 w-11 place-items-center rounded-lg text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))]'

/** Header button for Free accounts, with the reasons for Premium one click away. */
export function PremiumButton() {
  const t = useTranslations('Premium')
  const free = useAuthStore(s => s.hostedPlan === 'free')
  const accountId = useAuthStore(s => s.user?.id)
  const [open, setOpen] = useState(false)
  const [small, setSmall] = useState(false)
  const areaRef = useRef<HTMLDivElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    try { setSmall(localStorage.getItem(SMALL_BUTTON_KEY) === 'small') } catch { /* keep the full button */ }
  }, [])
  useEffect(() => {
    if (!open) return
    closeRef.current?.focus()
    const outside = (event: MouseEvent) => {
      if (!areaRef.current?.contains(event.target as Node)) setOpen(false)
    }
    // On the document: after a click on the pop-up's text, focus is no longer inside it.
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setOpen(false)
      buttonRef.current?.focus()
    }
    document.addEventListener('mousedown', outside)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('mousedown', outside)
      document.removeEventListener('keydown', escape)
    }
  }, [open])

  // Store builds never link to web payment.
  if (!free || isAndroidBundle || isIOSStore) return null

  const close = () => { setOpen(false); buttonRef.current?.focus() }
  const shrink = () => {
    try { localStorage.setItem(SMALL_BUTTON_KEY, 'small') } catch { /* small until the next page load */ }
    setSmall(true)
    close()
  }
  return (
    // On a narrow header the pop-up spans the header; on a wide one it hangs from the button.
    <div ref={areaRef} className="mr-1 shrink-0 [@container(min-width:38rem)]:relative">
      <button
        ref={buttonRef}
        type="button"
        aria-label={t('title')}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="group flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-emerald-500 md:min-h-0"
      >
        {/* The outline is smaller than the touch target on phones. */}
        <span className="flex h-8 items-center gap-1.5 rounded-md border border-[rgb(var(--primary-text))] px-2.5 text-xs font-semibold text-[rgb(var(--primary-text))] transition-colors group-hover:bg-[rgb(var(--primary))]/10 group-aria-expanded:bg-[rgb(var(--primary))]/10">
        <Crown className="h-3.5 w-3.5" aria-hidden="true" />
        {!small && (
          <>
            {/* Icon only on the narrowest phones, so the page title keeps its room. */}
            <span className="hidden [@container(min-width:24rem)]:inline [@container(min-width:38rem)]:hidden">{t('short')}</span>
            <span className="hidden [@container(min-width:38rem)]:inline">{t('title')}</span>
          </>
        )}
        </span>
      </button>
      {open && (
        <div
          role="dialog"
          aria-label={t('title')}
          className="absolute inset-x-2 top-full z-[100] mt-1 max-h-[calc(100dvh-4rem)] overflow-y-auto rounded-xl border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-5 text-center shadow-lg [@container(min-width:38rem)]:left-auto [@container(min-width:38rem)]:right-0 [@container(min-width:38rem)]:w-80"
        >
          <button ref={closeRef} type="button" aria-label={t('close')} onClick={close} className={CLOSE}>
            <X className="h-5 w-5" aria-hidden="true" />
          </button>
          <h2 className="px-7 text-lg font-semibold text-[rgb(var(--foreground))]">{t('title')}</h2>
          <PremiumPrice key={accountId} showBonus />
          <div className="mt-4"><PremiumBenefits /></div>
          <GetPremium onClose={() => setOpen(false)} />
          {!small && <button type="button" onClick={shrink} className={QUIET}>{t('dontShowAgain')}</button>}
        </div>
      )}
    </div>
  )
}

/** Shown when a Free account tries something Premium has. */
export function PremiumDialog() {
  const t = useTranslations('Premium')
  const free = useAuthStore(s => s.hostedPlan === 'free')
  const feature = usePremiumStore(s => s.feature)
  if (!free || !feature) return null
  const close = () => usePremiumStore.setState({ feature: null })
  const title = t(`features.${feature}`)
  return createPortal(
    // Above the phone sheet the collection was being added in.
    <div className="relative z-[80]">
      <ModalDialog title={title} description={title} onClose={close} closeOnEscape closeOnBackdrop
        className="max-h-[90dvh] overflow-y-auto text-center max-sm:mx-0 sm:max-w-sm [&>h2]:px-7">
        <button type="button" aria-label={t('close')} onClick={close} className={CLOSE}>
          <X className="h-5 w-5" aria-hidden="true" />
        </button>
        <PremiumPrice />
        <div className="mt-4"><PremiumBenefits /></div>
        <GetPremium onClose={close} />
        <button type="button" onClick={close} className={QUIET}>{t('notNow')}</button>
      </ModalDialog>
    </div>,
    document.body,
  )
}
