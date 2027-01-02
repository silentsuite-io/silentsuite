'use client'

import { ContinueFree } from '@/app/components/continue-free'
import { FreePlanDetails } from '@/app/components/free-plan'
import { useEffect, useState, useCallback, useRef } from 'react'
import Link from 'next/link'
import { createPortal } from 'react-dom'
import { useLocale, useTranslations } from 'next-intl'
import { ChevronDown, X } from 'lucide-react'
import { Button } from '@silentsuite/ui'
import { BILLING_API_URL } from '@/app/lib/config'
import { isSelfHosted } from '@/app/lib/self-hosted'
import { formatDate, formatLocale } from '@/app/lib/date'
import { SUPPORT_EMAIL } from '@/app/lib/problem-report'
import { getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import { classifyEndedHistory, parseAccountNotice, parseBillingDate, parseFreeOffer, type BillingDate } from '@/app/lib/account-notice'
import { fetchAuthenticatedAccountOffer, type AnnualOffer } from '@/app/lib/billing-v2'
import { createAuthenticatedPaymentFetch } from '@/app/lib/authenticated-payment-fetch'
import { annualOfferClassLabel, useAnnualOfferText } from '@/app/lib/annual-offer-presentation'
import { isHostedBillingAccount, useEligibleAccountNotice, useTrialCountdown } from '@/app/hooks/use-trial-countdown'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { usePremiumStore } from '@/app/stores/use-premium-store'
import AddCardBanner from '@/app/components/add-card-banner'
import { ModalDialog } from '@/app/components/modal-dialog'
import { PremiumBenefits } from '@/app/components/premium-offer'
import PaymentChoicePanel, { readCurrentPaymentFlow } from '@/app/components/payment-choice-panel'
import { useReportCardEndedNotice } from '@/app/components/read-only-overlay'
import { useAccountErrorText } from '@/app/lib/account-error-texts'
import { BillingResponseError } from '@/app/lib/billing-v2'
import { getPaidBonusAccessDate } from './bonus-access'
import { ApplyInvitation } from './apply-invitation'
import { SubscriptionEntry } from './subscription-entry'
import { ReportFailureLink } from '@/app/components/report-failure-link'

interface SubscriptionCapabilities {
  trialActive: boolean
  trialExpired: boolean
  needsPaymentMethod: boolean
  canSetupCard: boolean
  canStartPaidSubscription: boolean
  canReactivate: boolean
  canRetryPayment: boolean
  canResumeCancellation: boolean
  /** After a failed renewal: cancelling ends the subscription at once. Absent on older servers. */
  canCancelNow?: boolean
}

interface SubscriptionData {
  hostedPlan?: 'free' | 'premium'
  freeOffer?: unknown
  plan: string | null
  planLabel: string
  billingInterval: 'monthly' | 'annual'
  status: 'none' | 'trialing' | 'active' | 'past_due' | 'cancelled' | 'expired'
  renewalDate: string | null
  trial: {
    active: boolean
    endsAt: string | null
    daysRemaining: number | null
  }
  cancelAtPeriodEnd: boolean
  /** Billing may send other paths (e.g. 'crypto_annual'); labels only key on the known ones. */
  trialPath: string | null
  earlyAdopter: boolean
  capabilities?: SubscriptionCapabilities
  /** Additive Billing fields; parsed strictly where used, absent on older servers. */
  accountNotice?: unknown
  billingDate?: unknown
}

function isSubscriptionData(value: unknown): value is SubscriptionData {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const subscription = value as Record<string, unknown>
  const trial = subscription.trial
  return (typeof subscription.plan === 'string' || subscription.plan === null)
    && typeof subscription.planLabel === 'string'
    && (subscription.billingInterval === 'monthly' || subscription.billingInterval === 'annual')
    && ['none', 'trialing', 'active', 'past_due', 'cancelled', 'expired'].includes(String(subscription.status))
    && (typeof subscription.renewalDate === 'string' || subscription.renewalDate === null)
    && !!trial && typeof trial === 'object' && !Array.isArray(trial)
    && typeof (trial as Record<string, unknown>).active === 'boolean'
    && (typeof (trial as Record<string, unknown>).endsAt === 'string' || (trial as Record<string, unknown>).endsAt === null)
    && (typeof (trial as Record<string, unknown>).daysRemaining === 'number' || (trial as Record<string, unknown>).daysRemaining === null)
    && typeof subscription.cancelAtPeriodEnd === 'boolean'
    && (typeof subscription.trialPath === 'string' || subscription.trialPath === null)
    && typeof subscription.earlyAdopter === 'boolean'
}

// Only these paths have a known trial type; any other path Billing sends gets no label.
const TRIAL_PATHS: Record<string, string> = { '7day': 'day7', '30day': 'day30', immediate: 'immediate' }

const STATUS_STYLES: Record<string, string> = {
  active: 'bg-[rgb(var(--success))]/20 text-success-800 dark:text-success-400',
  trialing: 'bg-amber-500/20 text-amber-700 dark:text-amber-400',
  past_due: 'bg-red-500/20 text-red-700 dark:text-red-400',
  cancelled: 'bg-neutral-500/20 text-neutral-600 dark:text-neutral-400',
  expired: 'bg-neutral-500/20 text-neutral-600 dark:text-neutral-400',
  none: 'bg-neutral-500/20 text-neutral-600 dark:text-neutral-400',
}

function getCapabilities(data: SubscriptionData): SubscriptionCapabilities {
  if (data.capabilities) return data.capabilities

  const canSetupCard = data.trialPath === '7day' && data.trial.active
  const canReactivate = data.status === 'cancelled' || data.status === 'expired' || data.status === 'none'
  return {
    trialActive: data.trial.active,
    trialExpired: false,
    needsPaymentMethod: canSetupCard,
    canSetupCard,
    canStartPaidSubscription: false,
    canReactivate,
    canRetryPayment: false,
    // Only Billing knows whether it can undo a cancellation; an older server cannot.
    canResumeCancellation: false,
  }
}

/**
 * The date row comes from Billing's billingDate. An older server without it only gets a
 * neutral future period end, never a renewal or charge promise, and no past date.
 */
function getDateRow(data: SubscriptionData): { kind: BillingDate['kind'] | 'period_ends'; at: string } | null {
  if (data.billingDate !== undefined) {
    const billingDate = parseBillingDate(data.billingDate)
    return billingDate?.at ? { kind: billingDate.kind, at: billingDate.at } : null
  }
  if (!data.renewalDate || !(new Date(data.renewalDate).getTime() > Date.now())) return null
  const accessOnly = data.status === 'cancelled' || data.status === 'expired' || data.cancelAtPeriodEnd
  return { kind: accessOnly ? 'access_until' : 'period_ends', at: data.renewalDate }
}

/** Which actions the card renders; only a purchase action reads the signed offer price. */
function getCardActions(data: SubscriptionData, paymentPending: boolean, paymentFailure: string | null) {
  const capabilities = getCapabilities(data)
  const showAddCard = capabilities.canSetupCard && data.trial.daysRemaining != null && !paymentPending && !paymentFailure
  const canOpenPaidRecovery = !paymentPending && !paymentFailure && (
    capabilities.canRetryPayment
    || capabilities.canStartPaidSubscription
    || capabilities.canReactivate
  )
  const showPaidRecovery = canOpenPaidRecovery && !capabilities.canSetupCard && !data.cancelAtPeriodEnd
  return { showAddCard, showPaidRecovery, isPurchase: showAddCard || (showPaidRecovery && !capabilities.canRetryPayment) }
}

function LoadingSkeleton() {
  return (
    <div className="space-y-6">
      <SubscriptionEntry />
      <div className="rounded-lg border border-[rgb(var(--border))] p-4 space-y-4">
        <div className="h-4 w-32 animate-pulse rounded bg-[rgb(var(--border))]" />
        <div className="space-y-3">
          <div className="h-3 w-48 animate-pulse rounded bg-[rgb(var(--border))]" />
          <div className="h-3 w-36 animate-pulse rounded bg-[rgb(var(--border))]" />
          <div className="h-3 w-40 animate-pulse rounded bg-[rgb(var(--border))]" />
        </div>
      </div>
    </div>
  )
}

function ActionFailure({ message }: { message: string }) {
  const tError = useTranslations('AppError')
  return (
    <div>
      <p role="alert" className="text-sm text-red-600 dark:text-red-400">{message || tError('description')}</p>
      {/* A Billing explanation (detail) is something the person can act on; only an unexplained failure offers a report. */}
      {message === '' && <ReportFailureLink code="subscription_failed" />}
    </div>
  )
}

/** Until Billing records the end of a past-due subscription the customer just cancelled. */
function EndedHere() {
  return <>{useTranslations('PastDueCancel')('cancelled')}</>
}

function CancelDialog({
  error,
  accessUntil,
  endsNow,
  returnsToFree,
  cancelling,
  onConfirm,
  onClose,
  restoreFocusTo,
}: {
  error: string | null
  accessUntil: string
  endsNow: boolean
  returnsToFree: boolean
  cancelling: boolean
  onConfirm: () => void
  onClose: () => void
  restoreFocusTo: HTMLElement | null
}) {
  const t = useTranslations('PastDueCancel')
  const page = useTranslations('SubscriptionPage')
  const until = { date: accessUntil, free: returnsToFree ? 'yes' : 'no' }
  return (
    <ModalDialog
      title={page('cancelTitle')}
      description={endsNow ? t('endsNow') : page('cancelDescription', until)}
      onClose={onClose}
      closeOnEscape={!cancelling}
      closeOnBackdrop={!cancelling}
      restoreFocusTo={restoreFocusTo}
    >
      <div className="space-y-4">
        <div className="space-y-2 text-sm text-[rgb(var(--foreground))]">
          <p>{endsNow ? t('endsNow') : page('cancelText', until)}</p>
          <p>{page('dataSafe')}</p>
        </div>
        {error !== null && <ActionFailure message={error} />}
        <div className="flex gap-3 pt-2">
          <Button
            variant="outline"
            size="sm" className="max-md:min-h-[44px]"
            onClick={onClose}
            disabled={cancelling}
          >
            {page('keep')}
          </Button>
          <Button
            size="sm"
            className="max-md:min-h-[44px] border-red-500 bg-red-500/10 text-red-600 dark:text-red-400 hover:bg-red-500/20"
            onClick={onConfirm}
            disabled={cancelling}
          >
            {cancelling ? page('cancelling') : page('cancel')}
          </Button>
        </div>
      </div>
    </ModalDialog>
  )
}

// Stripe's webhook updates the account shortly after Billing accepts the request.
const STATUS_POLL_DELAYS_MS = [0, 1000, 2000, 4000] as const
const PAYMENT_CONFIRMATION_POLL_DELAYS_MS = [2000, 5000, 10000] as const

/** Billing's explanation of a refused request, or '' for the translated fallback. */
async function readFailureDetail(res: Response, errorText: ReturnType<typeof useAccountErrorText>): Promise<string> {
  let body: { detail?: unknown; type?: unknown } | null = null
  try { body = await res.json() } catch { /* Use the translated fallback. */ }
  const detail = typeof body?.detail === 'string' ? body.detail.trim().slice(0, 500) : ''
  return detail && errorText(new BillingResponseError(detail, res.status, typeof body?.type === 'string' ? body.type : null), '')
}

/** The live user object and boundary that started one operation. */
interface OperationOwner {
  user: ReturnType<typeof useAuthStore.getState>['user']
  epoch: number
}

interface StripePaymentReturn {
  hasStripeParameters: boolean
  paymentIntent: string | null
  redirectStatus: string | null
}

function getStripePaymentReturn(search: string): StripePaymentReturn {
  const params = new URLSearchParams(search)
  return {
    hasStripeParameters: params.has('payment_intent')
      || params.has('payment_intent_client_secret')
      || params.has('redirect_status'),
    paymentIntent: params.get('payment_intent'),
    redirectStatus: params.get('redirect_status'),
  }
}

function PaymentChoiceDialog({
  dismissible,
  busy,
  onClose,
  onSuccess,
  onDismissibilityChange,
  onBusyChange,
  restoreFocusTo,
  title,
}: {
  dismissible: boolean
  busy: boolean
  onClose: () => void
  onSuccess: () => void | Promise<void>
  onDismissibilityChange: (dismissible: boolean) => void
  onBusyChange: (busy: boolean) => void
  restoreFocusTo: HTMLElement | null
  title?: string
}) {
  const t = useTranslations('Premium')
  const page = useTranslations('SubscriptionPage')
  // The settings pane sits below the fixed mobile navigation. Keep checkout
  // outside that stacking context so its controls stay reachable.
  return createPortal(
    <ModalDialog
      title={title ?? page('choose')}
      className="max-h-[90dvh] overflow-y-auto max-sm:mx-0 max-sm:p-4 md:max-w-3xl [&>h2]:mb-4 [&>h2]:pr-9"
      description={page('chooseText')}
      onClose={onClose}
      closeOnEscape={dismissible}
      closeOnBackdrop={dismissible}
      restoreFocusTo={restoreFocusTo}
    >
      {/* While a payment may exist, Escape and the backdrop stay disabled, but
          the user can leave on purpose. Close only unmounts the panel: it
          cancels and starts nothing, and reopening mounts a fresh panel that
          re-checks the current payment before any new payment can start. It
          waits while a start, a card confirmation or a crypto completion is
          in flight, because unmounting then would drop the success handling. */}
      <button type="button" aria-label={page('close')} onClick={onClose} disabled={busy}
        className="absolute right-2 top-2 grid h-11 w-11 place-items-center rounded-lg text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))] disabled:opacity-50">
        <X className="h-5 w-5" aria-hidden="true" />
      </button>
      <PaymentChoicePanel
        onSuccess={onSuccess}
        onCancel={onClose}
        onDismissibilityChange={onDismissibilityChange}
        onBusyChange={onBusyChange}
        title={null}
        benefits={(
          <details className="group border-t border-[rgb(var(--border))] pt-2">
            <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between text-sm font-semibold text-[rgb(var(--foreground))] [&::-webkit-details-marker]:hidden">
              {t('whatYouGet')}
              <ChevronDown className="h-4 w-4 group-open:rotate-180" aria-hidden="true" />
            </summary>
            <PremiumBenefits />
          </details>
        )}
      />
    </ModalDialog>,
    document.body,
  )
}

export default function SubscriptionPage() {
  const page = useTranslations('SubscriptionPage')
  const ownServer = useAuthStore((s) => isSelfHosted || s.user?.id === 'self-hosted')
  if (ownServer) return <p className="text-sm text-[rgb(var(--muted))]">{page('ownServer')}</p>
  return <HostedSubscriptionPage />
}

function HostedSubscriptionPage() {
  const t = useTranslations('Premium')
  const page = useTranslations('SubscriptionPage')
  const errorText = useAccountErrorText()
  const locale = useLocale()
  const { formatAnnualOfferAmount } = useAnnualOfferText()
  const formatDateStr = (iso: string) => formatDate(new Date(iso), 'system', { year: 'numeric', month: 'long', day: 'numeric' }, formatLocale(locale))
  const [stripePaymentReturn] = useState<StripePaymentReturn>(() => (
    typeof window === 'undefined'
      ? { hasStripeParameters: false, paymentIntent: null, redirectStatus: null }
      : getStripePaymentReturn(window.location.search)
  ))
  const [data, setData] = useState<SubscriptionData | null>(null)
  const [loading, setLoading] = useState(true)
  const [offerQuote, setOfferQuote] = useState<{ offer: AnnualOffer; owner: OperationOwner; sequence: number } | null>(null)
  const [showCancelDialog, setShowCancelDialog] = useState(false)
  const [cancelledHere, setCancelledHere] = useState(false)
  const [invoiceState, setInvoiceState] = useState<'idle' | 'opening' | 'failed'>('idle')
  const [cancelling, setCancelling] = useState(false)
  const [cancelError, setCancelError] = useState<{ owner: OperationOwner; message: string } | null>(null)
  const [keeping, setKeeping] = useState<'idle' | 'busy' | 'delayed'>('idle')
  const [keepError, setKeepError] = useState<{ owner: OperationOwner; message: string } | null>(null)
  const [showPlanSelection, setShowPlanSelection] = useState(false)
  const [paymentChoiceDismissible, setPaymentChoiceDismissible] = useState(false)
  const [paymentChoiceBusy, setPaymentChoiceBusy] = useState(false)
  const [paymentConfirmationPending, setPaymentConfirmationPending] = useState(false)
  const [paymentReturnFailure, setPaymentReturnFailure] = useState<'delayed' | 'stripeFailed' | null>(null)
  const [paymentConfirmationAttempt, setPaymentConfirmationAttempt] = useState(0)
  // Captured while the CTA still holds focus. React marks the wrapper below
  // `inert` in the same commit that mounts the dialog, and the browser blurs
  // the CTA before any effect runs, so the dialog cannot discover it later.
  const [modalOpener, setModalOpener] = useState<HTMLElement | null>(null)
  // Focus target when the opener is gone after a dialog closes (View payment unmounts while open).
  const cardHeadingRef = useRef<HTMLHeadingElement>(null)
  const dialogWasOpenRef = useRef(false)
  const stripeReturnHandledRef = useRef(false)
  // The page belongs to the account (id and boundary) it was opened for; a later account never
  // owns its data or actions. Each new operation captures the live user object of that account
  // before any await or timer, and its continuations stay bound to that exact origin.
  const [principal] = useState(() => ({ id: useAuthStore.getState().user?.id ?? null, epoch: getAccountEpoch() }))
  const mountedRef = useRef(false)
  // Latest-started subscription read; an older response never publishes.
  const requestSequenceRef = useRef(0)
  // Latest-started offer price read, owned separately from the subscription reads.
  const offerSequenceRef = useRef(0)
  const captureOwner = useCallback((): OperationOwner | null => {
    const user = useAuthStore.getState().user
    if (!mountedRef.current || (user?.id ?? null) !== principal.id || !isCurrentAccountEpoch(principal.epoch)) return null
    return { user, epoch: principal.epoch }
  }, [principal])
  const ownerCurrent = useCallback((owner: OperationOwner | null) => owner !== null && mountedRef.current
    && useAuthStore.getState().user === owner.user
    && isCurrentAccountEpoch(owner.epoch), [])

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const requestSubscription = useCallback(async (): Promise<SubscriptionData | null> => {
    try {
      // An expired 15-minute access token gets one refresh and one retry for this page's account.
      const res = await createAuthenticatedPaymentFetch(principal.id, principal.epoch)(`${BILLING_API_URL}/subscription`, {
        credentials: 'include',
      })
      if (res.ok) {
        const body: unknown = await res.json().catch(() => null)
        if (isSubscriptionData(body)) return body
      }
    } catch {
      // API may not be running in dev
    }
    return null
  }, [principal])

  const fetchSubscription = useCallback(async (initialOwner: OperationOwner | null = captureOwner()) => {
    let owner = initialOwner
    // A same-account fresh user object rejects the in-flight response; the page's still-current
    // account then gets one freshly owned read. Another account, logout or unmount gets nothing.
    for (let read = 0; read < 2 && ownerCurrent(owner); read += 1) {
      const sequence = ++requestSequenceRef.current
      const nextData = await requestSubscription()
      if (sequence !== requestSequenceRef.current) return null
      if (ownerCurrent(owner)) {
        if (nextData) setData(nextData)
        setLoading(false)
        return nextData
      }
      owner = captureOwner()
    }
    // Replaced again during the fresh read: end loading for the still-current account only
    // (existing unavailable view and recovery actions), publishing no stale data.
    if (owner && captureOwner()) setLoading(false)
    return null
  }, [captureOwner, ownerCurrent, requestSubscription])

  useEffect(() => {
    if (stripePaymentReturn.paymentIntent && stripePaymentReturn.redirectStatus) return
    void fetchSubscription()
  }, [fetchSubscription, stripePaymentReturn])

  // The notice, its countdown and its expiry dispatch belong to the account this page was opened
  // for: another account or boundary never sees or triggers them (a same-account fresh user object
  // stays the owner). Admins, self-host builds and custom-server accounts get no notice here either,
  // exactly as in navigation; the raw status badge and the date rows remain.
  const liveUser = useAuthStore((state) => state.user)
  const pageOwned = (liveUser?.id ?? null) === principal.id && getAccountEpoch() === principal.epoch
  const notice = useEligibleAccountNotice(data && data.hostedPlan !== 'free' && pageOwned ? parseAccountNotice(data.accountNotice) : null)
  const countdown = useTrialCountdown(notice)
  const expiredTrialEndsAt = notice?.kind === 'trial_days_left' && !countdown ? notice.trialEndsAt : null

  // Once this page's countdown has passed its end instant, its data is the pre-expiry view. The
  // store's expiry claim for this account, boundary and instant carries the one shared result,
  // whenever it completed; the page adopts it instead of reading again, and an older in-flight
  // page read can no longer overwrite it. Capabilities come only from that server body.
  const expiryClaim = useAuthStore((state) => state.trialExpiryRefreshClaim)
  useEffect(() => {
    if (!expiredTrialEndsAt || !expiryClaim || expiryClaim.response === null) return
    if (expiryClaim.trialEndsAt !== expiredTrialEndsAt || expiryClaim.userId !== principal.id || expiryClaim.epoch !== principal.epoch) return
    if (!captureOwner() || !isSubscriptionData(expiryClaim.response) || expiryClaim.response === data) return
    requestSequenceRef.current += 1
    setData(expiryClaim.response)
  }, [expiredTrialEndsAt, expiryClaim, data, principal, captureOwner])
  // The shared expiry read for this page's own account and instant failed: offer one owned retry.
  const expiryRefreshFailed = !!expiredTrialEndsAt && !!expiryClaim && expiryClaim.failed
    && expiryClaim.trialEndsAt === expiredTrialEndsAt && expiryClaim.userId === principal.id && expiryClaim.epoch === principal.epoch
  const retryExpiryRefresh = () => {
    if (!expiredTrialEndsAt || !captureOwner()) return
    useAuthStore.getState().claimTrialExpiryRefresh(expiredTrialEndsAt)
  }
  // The price and the reason to subscribe are hosted-only additions; self-host and custom-server
  // accounts keep their existing actions but get neither, and no offer read.
  const purchaseAction = data && isHostedBillingAccount()
    ? getCardActions(data, paymentConfirmationPending, paymentReturnFailure).isPurchase
    : false

  // The signed account offer supplies the price, read only while a purchase action is shown.
  // A quote belongs to the live owner and read that produced it: a newer read, a fresh user
  // object or another account hides it at once, and a failed or refused read leaves none.
  useEffect(() => {
    const sequence = ++offerSequenceRef.current
    setOfferQuote(null)
    // A Free account sees its price in the checkout, not on this card.
    if (!purchaseAction || data?.hostedPlan === 'free') return
    const owner = captureOwner()
    if (!owner) return
    const live = () => sequence === offerSequenceRef.current && ownerCurrent(owner)
    fetchAuthenticatedAccountOffer({
      fetcher: (input, init) => fetch(input, { ...init, credentials: 'include' }),
      billingApiUrl: BILLING_API_URL,
    }).then(
      (account) => {
        if (!live()) return
        const { offer } = account.offer
        setOfferQuote({ offer, owner, sequence })
      },
      () => { if (live()) setOfferQuote(null) },
    )
  }, [purchaseAction, data, liveUser, captureOwner, ownerCurrent])
  const liveOffer = offerQuote && offerQuote.sequence === offerSequenceRef.current && ownerCurrent(offerQuote.owner)
    ? offerQuote
    : null
  const offerPrice = liveOffer ? page('pricePerYear', { price: formatAnnualOfferAmount(liveOffer.offer) }) : null

  // An open crypto invoice is otherwise only found once the payment dialog opens. The same
  // read-only status read the dialog makes (it starts or cancels nothing) lets the card say so;
  // the dialog still re-checks the payment itself before anything new can start.
  const [cryptoFlowNotice, setCryptoFlowNotice] = useState<{ owner: OperationOwner; sequence: number } | null>(null)
  const cryptoFlowSequenceRef = useRef(0)
  const readCryptoFlow = !!data && isHostedBillingAccount() && !showPlanSelection
    && !paymentConfirmationPending && !paymentReturnFailure
  useEffect(() => {
    const sequence = ++cryptoFlowSequenceRef.current
    setCryptoFlowNotice(null)
    if (!readCryptoFlow) return
    const owner = captureOwner()
    if (!owner) return
    const live = () => sequence === cryptoFlowSequenceRef.current && ownerCurrent(owner)
    fetch(`${BILLING_API_URL}/subscription/payment-flows/current?preview=1`, { credentials: 'include' })
      .then(async (res) => {
        if (!res.ok || !live()) return
        // The dialog's own validator: a reply it would reject shows no line here either.
        const flow = readCurrentPaymentFlow(await res.json())
        if (flow?.flowKind === 'btcpay_annual' && live()) setCryptoFlowNotice({ owner, sequence })
      })
      .catch(() => { /* No line; the dialog still checks the payment before anything starts. */ })
  }, [readCryptoFlow, data, liveUser, captureOwner, ownerCurrent])
  const showCryptoFlowNotice = !!cryptoFlowNotice && cryptoFlowNotice.sequence === cryptoFlowSequenceRef.current
    && ownerCurrent(cryptoFlowNotice.owner)

  useEffect(() => {
    const { hasStripeParameters, paymentIntent, redirectStatus } = stripePaymentReturn
    if (hasStripeParameters) {
      const cleanedUrl = new URL(window.location.href)
      cleanedUrl.searchParams.delete('payment_intent')
      cleanedUrl.searchParams.delete('payment_intent_client_secret')
      cleanedUrl.searchParams.delete('redirect_status')
      window.history.replaceState({}, '', `${cleanedUrl.pathname}${cleanedUrl.search}${cleanedUrl.hash}`)
    }
    if (!paymentIntent || !redirectStatus) return
    if (stripeReturnHandledRef.current) return
    stripeReturnHandledRef.current = true

    if (redirectStatus !== 'succeeded' && redirectStatus !== 'processing') {
      setPaymentConfirmationPending(false)
      setPaymentReturnFailure('stripeFailed')
      void fetchSubscription()
      return
    }

    setPaymentConfirmationPending(true)
    setPaymentReturnFailure(null)
    setShowPlanSelection(false)
    setPaymentConfirmationAttempt(attempt => attempt + 1)
  }, [fetchSubscription, stripePaymentReturn])

  useEffect(() => {
    if (paymentConfirmationAttempt === 0) return

    let cancelled = false
    let settled = false
    const timers: number[] = []
    const clearTimers = () => timers.forEach(timer => window.clearTimeout(timer))
    // This attempt acts only while it is current, unsettled and its own origin is still live.
    const owner = captureOwner()
    const live = () => !cancelled && !settled && ownerCurrent(owner)
    // An invalidated origin ends this attempt's own work. Only while the page's account is still
    // current does it clear this attempt's local confirming state, offering the existing retry;
    // it never publishes data, and a superseded attempt (cancelled) or another account gets nothing.
    const endInvalidated = () => {
      if (cancelled || settled) return
      settled = true
      clearTimers()
      if (!captureOwner()) return
      setLoading(false)
      setPaymentConfirmationPending(false)
      setPaymentReturnFailure('delayed')
    }

    const pollSubscription = async (finalAttempt = false) => {
      if (!live()) { endInvalidated(); return }
      const sequence = ++requestSequenceRef.current
      const nextData = await requestSubscription()
      if (cancelled || settled || sequence !== requestSequenceRef.current) return
      if (!ownerCurrent(owner)) { endInvalidated(); return }
      setLoading(false)
      if (nextData) setData(nextData)
      const capabilities = nextData ? getCapabilities(nextData) : null
      const paymentConfirmed = nextData?.status === 'active'
        || (nextData?.status === 'trialing'
          && capabilities?.canSetupCard === false
          && capabilities.needsPaymentMethod === false
          && capabilities.canRetryPayment === false)
      if (paymentConfirmed) {
        settled = true
        clearTimers()
        setPaymentConfirmationPending(false)
        setPaymentReturnFailure(null)
        // The confirmed payment refreshes the shared account state for its own signed-in account only.
        if (owner?.user) void useAuthStore.getState().fetchSubscription()
        return
      }
      if (finalAttempt && !settled) {
        setPaymentConfirmationPending(false)
        setPaymentReturnFailure('delayed')
      }
    }

    void pollSubscription()
    PAYMENT_CONFIRMATION_POLL_DELAYS_MS.forEach((delayMs, index) => {
      timers.push(window.setTimeout(() => {
        if (live()) void pollSubscription(index === PAYMENT_CONFIRMATION_POLL_DELAYS_MS.length - 1)
        else endInvalidated()
      }, delayMs))
    })

    return () => {
      cancelled = true
      clearTimers()
    }
  }, [captureOwner, ownerCurrent, paymentConfirmationAttempt, requestSubscription])

  useEffect(() => {
    if (!data) return
    const capabilities = getCapabilities(data)
    const paymentConfirmed = data.status === 'active'
      || (data.status === 'trialing'
        && !capabilities.canSetupCard
        && !capabilities.needsPaymentMethod
        && !capabilities.canRetryPayment)
    if (paymentConfirmed) {
      setPaymentConfirmationPending(false)
      setPaymentReturnFailure(null)
    }
  }, [data])

  function startPaymentConfirmation() {
    if (!captureOwner()) return
    setPaymentConfirmationPending(true)
    setPaymentReturnFailure(null)
    setShowPlanSelection(false)
    setPaymentConfirmationAttempt(attempt => attempt + 1)
  }

  function captureModalOpener() {
    // Opened from another page: its button is gone, so focus returns to the card's heading.
    const opener = document.activeElement === document.body ? cardHeadingRef.current : document.activeElement
    setModalOpener(opener instanceof HTMLElement ? opener : null)
  }

  const pendingCode = useRef<(() => Promise<boolean>) | null>(null)
  const [applyingCode, setApplyingCode] = useState(false)
  async function openPaymentRecovery() {
    // A retained page never opens a payment panel for an account other than its own.
    if (!captureOwner()) return
    captureModalOpener()
    // Billing takes no code after the first payment, so a typed one is applied first.
    if (pendingCode.current) {
      setApplyingCode(true)
      const applied = await pendingCode.current()
      setApplyingCode(false)
      if (!captureOwner()) return
      if (!applied) {
        document.getElementById('invitation-code')?.scrollIntoView?.({ block: 'center' })
        return
      }
    }
    setPaymentConfirmationPending(false)
    setPaymentReturnFailure(null)
    setPaymentChoiceDismissible(false)
    setPaymentChoiceBusy(false)
    setShowPlanSelection(true)
  }

  // "Get Premium" elsewhere in the app lands here with the checkout open. The dialog itself still
  // checks for a payment in progress, and nothing starts before a method is confirmed.
  const checkoutRequested = usePremiumStore((state) => state.checkoutRequested)
  useEffect(() => {
    if (!checkoutRequested || loading) return
    usePremiumStore.setState({ checkoutRequested: false })
    if (data?.hostedPlan === 'free' && getCardActions(data, paymentConfirmationPending, paymentReturnFailure).showPaidRecovery) void openPaymentRecovery()
  // One request opens the dialog at most once, with the account data already on the page.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [checkoutRequested, loading])

  function closePaymentRecovery() {
    setPaymentChoiceDismissible(false)
    setPaymentChoiceBusy(false)
    setShowPlanSelection(false)
  }

  // Check only in Settings, without putting a payment link in account state.
  // Stripe can retry in the meantime, so opening the invoice checks again.
  const [openRenewal, setOpenRenewal] = useState<SubscriptionData | null>(null)
  useEffect(() => {
    if (!pageOwned || data?.status !== 'past_due' || data.capabilities?.canCancelNow !== true
      || data.capabilities.canRetryPayment || cancelledHere) return
    let current = true
    const read = createAuthenticatedPaymentFetch(principal.id, principal.epoch, () => current)
    void read(`${BILLING_API_URL}/subscription/renewal-invoice?preview=1`, {
      method: 'POST', credentials: 'include', cache: 'no-store',
    }).then(async res => {
      if (res.ok && (await res.json()).available === true && current && captureOwner()) setOpenRenewal(data)
    }).catch(() => { /* Keep cancellation available when Stripe cannot confirm an open invoice. */ })
    return () => { current = false }
  }, [pageOwned, data, principal, cancelledHere, captureOwner])

  async function openRenewalInvoice() {
    if (!captureOwner() || invoiceState === 'opening') return
    setInvoiceState('opening')
    try {
      const res = await createAuthenticatedPaymentFetch(principal.id, principal.epoch)(`${BILLING_API_URL}/subscription/renewal-invoice`, {
        method: 'POST', credentials: 'include', cache: 'no-store',
      })
      const url = res.ok ? (await res.json()).url : null
      if (!captureOwner()) return
      if (typeof url !== 'string' || !url.startsWith('https://invoice.stripe.com/i/')) {
        setOpenRenewal(null)
        setInvoiceState('failed')
        return
      }
      window.location.assign(url)
      setInvoiceState('idle')
    } catch {
      if (captureOwner()) setInvoiceState('failed')
    }
  }

  async function handleCancel() {
    const owner = captureOwner()
    if (!owner) return
    setCancelError(null)
    setCancelling(true)
    const wasPastDue = data?.status === 'past_due'
    try {
      const res = await fetch(`${BILLING_API_URL}/subscription/cancel`, {
        method: 'POST',
        credentials: 'include',
      })
      if (!ownerCurrent(owner)) return
      if (res.ok) {
        // Billing records the cancellation from the provider's event, which can arrive after this answer.
        for (const delayMs of STATUS_POLL_DELAYS_MS) {
          if (delayMs > 0) await new Promise(resolve => window.setTimeout(resolve, delayMs))
          if (!captureOwner()) return
          const nextData = await fetchSubscription()
          if (nextData && (nextData.cancelAtPeriodEnd || nextData.hostedPlan === 'free' || (nextData.status !== 'active' && nextData.status !== 'trialing' && !(wasPastDue && nextData.status === 'past_due')))) break
        }
        if (!captureOwner()) return
        setShowCancelDialog(false)
        setCancelledHere(true)
        setKeeping('idle')
        // This cancellation ends paid access at once, so the rest of the app must know too.
        if (wasPastDue && owner.user) void useAuthStore.getState().fetchSubscription()
      } else {
        const message = await readFailureDetail(res, errorText)
        if (ownerCurrent(owner)) setCancelError({ owner, message })
      }
    } catch {
      if (ownerCurrent(owner)) setCancelError({ owner, message: '' })
    } finally {
      // Neutral local cleanup for the page's still-current account, so a same-account fresh user
      // object never wedges the dialog; nothing is reset for another account.
      if (captureOwner()) setCancelling(false)
    }
  }

  async function handleKeep() {
    const owner = captureOwner()
    if (!owner) return
    setKeepError(null)
    setKeeping('busy')
    let next: 'idle' | 'delayed' = 'idle'
    try {
      const res = await createAuthenticatedPaymentFetch(principal.id, principal.epoch)(`${BILLING_API_URL}/subscription/resume`, {
        method: 'POST',
        credentials: 'include',
      })
      if (!captureOwner()) return
      if (!res.ok) {
        const message = await readFailureDetail(res, errorText)
        const current = captureOwner()
        if (current) setKeepError({ owner: current, message })
        return
      }
      setCancelledHere(false)
      next = 'delayed'
      for (const delayMs of STATUS_POLL_DELAYS_MS) {
        if (delayMs > 0) await new Promise(resolve => window.setTimeout(resolve, delayMs))
        if (!captureOwner()) return
        const nextData = await fetchSubscription()
        if (nextData && !nextData.cancelAtPeriodEnd) {
          next = 'idle'
          break
        }
      }
      // The button is gone now, so keyboard focus moves to the card's heading.
      if (captureOwner()) cardHeadingRef.current?.focus()
    } catch {
      const current = captureOwner()
      if (current) setKeepError({ owner: current, message: '' })
    } finally {
      if (captureOwner()) setKeeping(next)
    }
  }

  // The card shows the ended notice, its read-only line and the export link exactly when this holds.
  const endedNotice = notice?.kind === 'trial_ended' || notice?.kind === 'access_ended'
  useReportCardEndedNotice(!loading && !!data && endedNotice)

  // The dialog's own restore runs first and does nothing for a detached opener; then focus goes to
  // the card's heading, so it never lands on the page body.
  useEffect(() => {
    const open = showPlanSelection || showCancelDialog
    if (dialogWasOpenRef.current && !open && modalOpener && !modalOpener.isConnected) cardHeadingRef.current?.focus()
    dialogWasOpenRef.current = open
  }, [showPlanSelection, showCancelDialog, modalOpener])

  if (loading) return <LoadingSkeleton />

  if (!data) {
    return (
      <>
        <div
          className="space-y-6"
          aria-hidden={showPlanSelection || undefined}
          inert={showPlanSelection ? true : undefined}
        >
          {paymentConfirmationPending && (
            <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-4 py-3">
              <p className="text-sm font-medium text-emerald-700 dark:text-emerald-400">{page('confirming')}</p>
              <p className="mt-1 text-xs text-[rgb(var(--muted))]">{page('confirmingText')}</p>
            </div>
          )}
          {paymentReturnFailure ? (
            <div className="space-y-3 rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-3">
              <div>
                <p className="text-sm font-medium text-amber-700 dark:text-amber-400">{page('attention')}</p>
                <p className="mt-1 text-xs text-[rgb(var(--muted))]">{page(paymentReturnFailure)}</p>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button size="sm" className="max-md:min-h-[44px]" onClick={startPaymentConfirmation}>{page('retryStatus')}</Button>
                <Button size="sm" className="max-md:min-h-[44px]" variant="outline" onClick={openPaymentRecovery}>{page('review')}</Button>
              </div>
            </div>
          ) : !paymentConfirmationPending && (
            <div className="space-y-3">
              <p className="text-sm text-[rgb(var(--muted))]">{page('loadFailed')}</p>
              <Button size="sm" variant="outline" className="w-full sm:w-auto min-h-11" onClick={() => { void fetchSubscription() }}>
                {page('tryAgain')}
              </Button>
            </div>
          )}
        </div>
        {showPlanSelection && (
          <PaymentChoiceDialog
            dismissible={paymentChoiceDismissible}
            busy={paymentChoiceBusy}
            onClose={closePaymentRecovery}
            onSuccess={startPaymentConfirmation}
            onDismissibilityChange={setPaymentChoiceDismissible}
            onBusyChange={setPaymentChoiceBusy}
            restoreFocusTo={modalOpener}
          />
        )}
      </>
    )
  }

  const capabilities = getCapabilities(data)
  const { showAddCard, showPaidRecovery } = getCardActions(data, paymentConfirmationPending, paymentReturnFailure)
  const dateRow = getDateRow(data)
  // Next to a purchase action the stored plan is often a legacy one (say "Standard Monthly") that
  // isn't what the price below offers. Name the plan from the signed offer that prices it, and
  // show no stored interval: hosted plans are annual-only.
  const free = data.hostedPlan === 'free'
  const freeOffer = pageOwned ? parseFreeOffer(data) : null
  const planName = free ? null : purchaseAction ? liveOffer ? annualOfferClassLabel(liveOffer.offer) : null : data.planLabel
  const showBillingRow = !free && !purchaseAction && !!data.plan && !data.planLabel.toLowerCase().includes(data.billingInterval)
  const endedHistory = classifyEndedHistory(data)
  // Only Billing's notice (seven-day countdown or a verified end) replaces the raw status badge.
  const headline = countdown
    ? { title: page('trialLeft', { count: countdown.daysLeft }), detail: page('noCard') }
    : notice?.kind === 'trial_ended'
      ? { title: page('ended', { kind: 'trial' }), detail: null }
      : notice?.kind === 'access_ended'
        ? { title: page('ended', { kind: endedHistory ?? 'subscription' }), detail: null }
        : null

  // Billing can keep status trialing after the trial ran out; don't show that as "Trialing".
  const trialEndsAtMs = data.trial.endsAt ? Date.parse(data.trial.endsAt) : NaN
  const trialEnded = data.status === 'trialing'
    && (capabilities.trialExpired || (!data.trial.active && trialEndsAtMs <= Date.now()))
  const isCancelled = data.status === 'cancelled' || data.status === 'expired'
  // Premium earned through referrals on an account without a subscription of its own.
  const referralPremium = data.hostedPlan === 'premium' && data.status === 'none'
  // Billing dates an active plan that won't renew as "Access until": prepaid access
  // (Bitcoin) with no recurring subscription, so Billing refuses a cancellation.
  const prepaidAccess = data.status === 'active' && !data.cancelAtPeriodEnd
    && parseBillingDate(data.billingDate)?.kind === 'access_until'
  const hasLiveSubscriptionActions = !free && (data.status === 'active' || data.status === 'trialing')
    && !data.cancelAtPeriodEnd
    && !prepaidAccess
    && !capabilities.canSetupCard
    && !capabilities.trialExpired
    && !capabilities.canRetryPayment
    && !capabilities.canStartPaidSubscription
  const endedHere = pageOwned && cancelledHere
  const canCancelNow = data.status === 'past_due' && capabilities.canCancelNow === true && !endedHere
  const canUpdateCard = pageOwned && canCancelNow && openRenewal === data
    && !notice && !capabilities.canRetryPayment && !showPaidRecovery && !paymentConfirmationPending && !paymentReturnFailure
  // Reactivate only for an ended subscription; an ended trial or an unfinished payment subscribes.
  const paidRecoveryLabel = free && !capabilities.canRetryPayment ? t('get') : capabilities.canRetryPayment
    ? page('retryPayment')
    : endedHistory === 'subscription'
      ? page('reactivate')
      : page('subscribe')
  const accessUntilFormatted = data.renewalDate ? formatDateStr(data.renewalDate) : page('periodEnd')
  const paidBonusAccessDate = getPaidBonusAccessDate(data)
  const trialPathLabel = data.trialPath && Object.hasOwn(TRIAL_PATHS, data.trialPath) ? page('trialPath', { path: TRIAL_PATHS[data.trialPath]! }) : null
  const canKeep = pageOwned && capabilities.canResumeCancellation && data.cancelAtPeriodEnd && !!data.renewalDate
  const keepFailure = keepError && ownerCurrent(keepError.owner) ? keepError.message : null
  const modalIsOpen = showCancelDialog || showPlanSelection
  return (
    <>
      <div
        className="space-y-6"
        aria-hidden={modalIsOpen || undefined}
        inert={modalIsOpen ? true : undefined}
      >

      {/* Subscription details card */}
      <section className="rounded-lg border border-[rgb(var(--border))] p-4 space-y-4">
        <div className="flex items-center justify-between gap-3">
          <h2 ref={cardHeadingRef} tabIndex={-1} className="text-sm font-semibold text-[rgb(var(--foreground))] focus:outline-none">{free ? t('yourPlan') : page('title')}</h2>
          {!notice && (
            <span
              className={`rounded-full px-2 py-0.5 text-xs font-medium ${free || referralPremium ? STATUS_STYLES.active : trialEnded ? STATUS_STYLES.expired : STATUS_STYLES[data.status] ?? STATUS_STYLES.none}`}
            >
              {free ? 'Free' : referralPremium ? 'Premium' : page('status', { status: trialEnded ? 'trial_ended' : data.status })}
            </span>
          )}
        </div>

        {free && pageOwned && <FreePlanDetails />}
        {pageOwned && data.hostedPlan === 'premium' && (data.cancelAtPeriodEnd || data.trial.active || prepaidAccess) && (
          <details className="space-y-3 text-sm">
            <summary className="cursor-pointer font-medium">{page('editFree')}</summary>
            <FreePlanDetails preview />
          </details>
        )}
        {!free && !notice && trialEnded && data.trial.endsAt && Number.isFinite(trialEndsAtMs) && (
          <p className="text-sm text-[rgb(var(--muted))]">{page('trialEndedOn', { date: formatDateStr(data.trial.endsAt) })}</p>
        )}

        {/* A retryable payment has its own box below; otherwise say why the badge is red. */}
        {!notice && data.status === 'past_due' && !capabilities.canRetryPayment && (
          <p className="text-sm text-[rgb(var(--muted))]">
            {/* Only a confirmed open flow changes what Subscribe does; a failed or pending read keeps the plain sentence. */}
            {endedHere ? <EndedHere /> : page(canUpdateCard ? 'renewalFailed' : 'notThrough')}{showPaidRecovery && (showCryptoFlowNotice
              ? ` ${page('openCrypto', { action: paidRecoveryLabel })}`
              : ` ${page('newPlan', { action: paidRecoveryLabel })}`)}
          </p>
        )}

        {expiryRefreshFailed && (
          <div className="space-y-3">
            <p className="text-sm text-[rgb(var(--muted))]">{page('trialCheck')}</p>
            <Button size="sm" variant="outline" className="w-full sm:w-auto min-h-11" onClick={retryExpiryRefresh}>
              {page('tryAgain')}
            </Button>
          </div>
        )}

        {headline && (
          <div className="space-y-1">
            <p className="text-base font-semibold text-[rgb(var(--foreground))]">{headline.title}</p>
            {headline.detail && <p className="text-sm text-[rgb(var(--muted))]">{headline.detail}</p>}
            {endedNotice && (
              <>
                <p className="text-sm text-[rgb(var(--muted))]">{page('readOnly')}</p>
                <Link
                  href="/settings/export"
                  className="inline-flex min-h-11 items-center text-sm font-medium text-[rgb(var(--primary-text))] underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-700 dark:focus-visible:ring-emerald-300"
                >
                  {page('export')}
                </Link>
              </>
            )}
          </div>
        )}

        {freeOffer && (
          <ContinueFree offer={freeOffer} onSettled={() => {
            void useAuthStore.getState().fetchSubscription()
            const owner = captureOwner()
            if (owner) void fetchSubscription(owner)
          }} />
        )}

        <div className="space-y-3">
          {/* Plan name */}
          {planName && (
            <div>
              <p className="text-xs text-[rgb(var(--muted))]">{page('plan')}</p>
              <p className="text-sm text-[rgb(var(--foreground))]">{planName}</p>
            </div>
          )}

          {/* Billing interval, unless the plan name already says it */}
          {showBillingRow && (
            <div>
              <p className="text-xs text-[rgb(var(--muted))]">{page('billing')}</p>
              <p className="text-sm text-[rgb(var(--foreground))]">{page('interval', { interval: data.billingInterval })}</p>
            </div>
          )}

          {/* Trial end date for older Billing without billingDate; dates only, no day count */}
          {data.billingDate === undefined && data.trial.active && data.trial.endsAt && (
            <div>
              <p className="text-xs text-[rgb(var(--muted))]">{page('trial')}</p>
              <p className="text-sm text-[rgb(var(--foreground))]">{page('ends', { date: formatDateStr(data.trial.endsAt) })}</p>
            </div>
          )}

          {/* Trial path info */}
          {trialPathLabel && data.trial.active && (
            <div>
              <p className="text-xs text-[rgb(var(--muted))]">{page('trialType')}</p>
              <p className="text-sm text-[rgb(var(--foreground))]">{trialPathLabel}</p>
            </div>
          )}

          {/* Paid bonus/access date */}
          {paidBonusAccessDate && (
            <div>
              <p className="text-xs text-[rgb(var(--muted))]">{page('bonus')}</p>
              <p className="text-sm text-[rgb(var(--foreground))]">{page('included', { date: formatDateStr(paidBonusAccessDate) })}</p>
            </div>
          )}

          {/* Renewal / access / trial / end date, labelled by Billing */}
          {dateRow && (
            <div>
              <p className="text-xs text-[rgb(var(--muted))]">{page('date', { kind: dateRow.kind })}</p>
              <p className="text-sm text-[rgb(var(--foreground))]">{formatDateStr(dateRow.at)}</p>
              {dateRow.kind === 'access_until' && !(data.cancelAtPeriodEnd && !isCancelled && data.renewalDate) && (
                <p className="text-xs text-[rgb(var(--muted))]">{page('noRenew')}</p>
              )}
            </div>
          )}

          {/* Cancel at period end notice */}
          {data.cancelAtPeriodEnd && !isCancelled && data.renewalDate && keeping !== 'delayed' && (
            <p className="text-xs text-amber-700 dark:text-amber-400">
              {page('cancelAt', { date: formatDateStr(data.renewalDate) })}
            </p>
          )}
        </div>

        {pageOwned && cancelledHere && (data.cancelAtPeriodEnd || data.status === 'cancelled') && (
          <p className="text-sm text-[rgb(var(--muted))]">
            {page.rich('why', { link: (chunks) => (
              <a
                href={`mailto:${SUPPORT_EMAIL}?subject=Subscription%20feedback`}
                className="font-medium text-[rgb(var(--primary-text))] underline underline-offset-4"
              >
                {chunks}
              </a>
            ) })}
          </p>
        )}

        {purchaseAction && !free && (
          <div className="space-y-1 border-t border-[rgb(var(--border))] pt-4">
            <p className="text-sm text-[rgb(var(--foreground))]">{page('reason')}</p>
            {offerPrice && <p className="text-sm font-medium text-[rgb(var(--foreground))]">{offerPrice}</p>}
          </div>
        )}

        {showAddCard && (
          <AddCardBanner daysRemaining={countdown?.daysLeft ?? null} returnsToFree={data.hostedPlan === 'premium'} onChoosePayment={openPaymentRecovery} />
        )}

        {showCryptoFlowNotice && (
          <div className="space-y-3 border-t border-[rgb(var(--border))] pt-4">
            <p className="text-sm text-[rgb(var(--foreground))]">{page('cryptoOpen')}</p>
            <Button size="sm" variant="outline" className="w-full sm:w-auto min-h-11" onClick={openPaymentRecovery}>
              {page('viewPayment')}
            </Button>
          </div>
        )}

        {canKeep && (
          <div className="space-y-3 border-t border-[rgb(var(--border))] pt-4">
            {keeping === 'delayed' ? (
              <p role="status" className="text-sm text-[rgb(var(--foreground))]">{page('continues')}</p>
            ) : (
              <>
                <p className="text-sm text-[rgb(var(--foreground))]">
                  {page('ifKept', { date: accessUntilFormatted, interval: data.billingInterval })}
                </p>
                <Button size="sm" className="w-full sm:w-auto min-h-11" onClick={() => { void handleKeep() }} disabled={keeping === 'busy'}>
                  {keeping === 'busy' ? page('keeping') : page('keep')}
                </Button>
              </>
            )}
            {keepFailure !== null && <ActionFailure message={keepFailure} />}
          </div>
        )}

        {free && purchaseAction && (
          <div className="space-y-3 border-t border-[rgb(var(--border))] pt-4">
            <h3 className="text-sm font-semibold text-[rgb(var(--foreground))]">{t('title')}</h3>
            <PremiumBenefits />
          </div>
        )}

        {canCancelNow && pageOwned && invoiceState === 'failed' && (
          <p role="alert" className="text-sm text-red-600 dark:text-red-400">{page('invoiceUnavailable')}</p>
        )}
        {(showPaidRecovery || hasLiveSubscriptionActions || canCancelNow) && (
          <div className="flex flex-col gap-3 sm:flex-row">
            {canUpdateCard && (
              <Button size="sm" className="w-full sm:w-auto min-h-11" disabled={invoiceState === 'opening' || cancelling} onClick={openRenewalInvoice}>
                {page('updateCard')}
              </Button>
            )}
            {showPaidRecovery && (
              <Button size="sm" className="w-full sm:w-auto min-h-11 max-md:scroll-mb-20" disabled={applyingCode} onClick={openPaymentRecovery}>
                {paidRecoveryLabel}
              </Button>
            )}
            {(hasLiveSubscriptionActions || canCancelNow) && (
              <Button
                variant="outline"
                size="sm"
                className="w-full sm:w-auto min-h-11 border-red-500/30 text-red-600 dark:text-red-400 hover:bg-red-500/10"
                disabled={invoiceState === 'opening'}
                onClick={() => { captureModalOpener(); setCancelError(null); setShowCancelDialog(true) }}
              >
                {page('cancel')}
              </Button>
            )}
          </div>
        )}
        {free && showPaidRecovery && !capabilities.canRetryPayment && (
          <p className="text-sm text-[rgb(var(--muted))]">{t('refund')}</p>
        )}
        {pageOwned && principal.id && (
          <ApplyInvitation key={principal.epoch} account={principal.id} epoch={principal.epoch} pending={pendingCode} checkoutOpen={showPlanSelection} />
        )}
      </section>

      {paymentConfirmationPending && (
        <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-4 py-3">
          <p className="text-sm font-medium text-emerald-700 dark:text-emerald-400">{page('confirming')}</p>
          <p className="mt-1 text-xs text-[rgb(var(--muted))]">{page('confirmingText')}</p>
        </div>
      )}

      {paymentReturnFailure && (
        <div className="rounded-xl border border-amber-500/30 bg-amber-500/5 p-4">
          <p className="text-sm font-medium text-amber-700 dark:text-amber-300">{page('attention')}</p>
          <p className="mt-1 text-sm text-[rgb(var(--muted))]">{page(paymentReturnFailure)}</p>
          <div className="mt-3 flex flex-wrap gap-2">
            <Button size="sm" className="max-md:min-h-[44px]" onClick={startPaymentConfirmation}>
              {page('retryStatus')}
            </Button>
            <Button size="sm" className="max-md:min-h-[44px]" variant="outline" onClick={openPaymentRecovery}>
              {page('review')}
            </Button>
          </div>
        </div>
      )}

      {capabilities.canRetryPayment && !paymentConfirmationPending && !paymentReturnFailure && (
        <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-3">
          <p className="text-sm font-medium text-amber-700 dark:text-amber-400">{page('incomplete')}</p>
          <p className="mt-1 text-xs text-[rgb(var(--muted))]">{page('activates')}</p>
        </div>
      )}

      </div>

      {showCancelDialog && (
        <CancelDialog
          error={cancelError && ownerCurrent(cancelError.owner) ? cancelError.message : null}
          accessUntil={accessUntilFormatted}
          endsNow={data.status === 'past_due'}
          returnsToFree={data.hostedPlan === 'premium'}
          cancelling={cancelling}
          onConfirm={handleCancel}
          onClose={() => { setCancelError(null); setShowCancelDialog(false) }}
          restoreFocusTo={modalOpener}
        />
      )}

      {showPlanSelection && (
        <PaymentChoiceDialog
          dismissible={paymentChoiceDismissible}
          busy={paymentChoiceBusy}
          onClose={closePaymentRecovery}
          onSuccess={startPaymentConfirmation}
          onDismissibilityChange={setPaymentChoiceDismissible}
          onBusyChange={setPaymentChoiceBusy}
          restoreFocusTo={modalOpener}
          title={free ? page('getPremium') : undefined}
        />
      )}
    </>
  )
}
