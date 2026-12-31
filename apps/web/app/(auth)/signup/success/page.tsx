'use client'

import { useEffect, useState, useCallback, useRef, Suspense } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { CheckCircle, AlertTriangle } from 'lucide-react'
import { Button } from '@silentsuite/ui'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { completedPlanStep } from '@/app/lib/public-analytics'
import { normalizeSignupReturnTo } from '@/app/lib/signup-return'
import { useAccountErrorText } from '@/app/lib/account-error-texts'
import { StepCreateVault } from '../components/step-create-vault'
import { StepCreatePaidAccount, type PaidAccountFormData } from '../components/step-create-paid-account'
import { CheckoutReturnAnalytics, createSignupStepRecorder } from '../commercial-funnel-analytics'
import { SignupRecoveryWarning } from '../components/signup-recovery-warning'

// ---------------------------------------------------------------------------
// Inner component that reads searchParams (must be inside <Suspense>)
// ---------------------------------------------------------------------------

type RedirectState = 'loading' | 'session' | 'account' | 'vault' | 'recovery'

function SignupSuccessInner() {
  const t = useTranslations('SignupPayment')
  const r = useTranslations('SignupRecovery')
  const errorText = useAccountErrorText()
  const router = useRouter()
  const searchParams = useSearchParams()
  const completeSignup = useAuthStore((s) => s.completeSignup)
  const createEtebaseAccount = useAuthStore((s) => s.createEtebaseAccount)
  const etebaseAccountReady = useAuthStore((s) => s.pendingSignup?.etebaseAccountReady === true)
  const finalizePaidSignup = useAuthStore((s) => s.finalizePaidSignup)
  const recoverCompletedSignupSession = useAuthStore((s) => s.recoverCompletedSignupSession)
  const restoreSignupStateFromRedirect = useAuthStore((s) => s.restoreSignupStateFromRedirect)
  const redirectStatus = searchParams.get('redirect_status')
  const setupIntent = searchParams.get('setup_intent')
  const returnTo = normalizeSignupReturnTo(searchParams.get('return_to'))
  const paymentIntent = searchParams.get('payment_intent')
  const isStripeRedirect = !!(setupIntent || paymentIntent)
  const checkoutReturn = <CheckoutReturnAnalytics outcome={redirectStatus === 'failed' ? 'failed' : 'returned'} paymentMethod={isStripeRedirect ? 'stripe' : 'unknown'} />

  const [state, setState] = useState<RedirectState>('loading')
  const [restoredEmail, setRestoredEmail] = useState<string>('')
  const [restoredServerUrl, setRestoredServerUrl] = useState<string | undefined>()
  const [showReturnFallback, setShowReturnFallback] = useState(false)
  const [sessionError, setSessionError] = useState<string | null>(null)
  const [password, setPassword] = useState('')
  const recoveryInFlight = useRef(false)
  const restoredOnce = useRef(false)
  const [recordSignupStep] = useState(createSignupStepRecorder)

  useEffect(() => {
    if (state === 'vault') recordSignupStep('account_created')
  }, [recordSignupStep, state])

  const recoverSession = useCallback(async (credential?: string) => {
    if (recoveryInFlight.current) return
    recoveryInFlight.current = true
    setSessionError(null)
    setState('loading')
    try {
      await recoverCompletedSignupSession(credential)
      setPassword('')
      setState('vault')
    } catch (error) {
      // Back in the 2FA code step is a choice, not an error: keep the retry screen without an alert.
      if (!(error instanceof Error && error.name === 'MfaLoginCancelled')) {
        setSessionError(errorText(error, t('signInFailed')))
      }
      setState('session')
    } finally {
      recoveryInFlight.current = false
    }
  }, [recoverCompletedSignupSession, t, errorText])

  useEffect(() => {
    if (restoredOnce.current) return
    restoredOnce.current = true

    // Provider IDs/status are routing hints only. The retained checkpoint owns
    // continuation identity; Billing finalization and session checks own access.
    // A completed receipt takes precedence even when URL hints are absent/failed.
    const restored = restoreSignupStateFromRedirect({ retainForRecovery: true })
    if (restored?.pendingSignup.provisionedUser) {
      setRestoredEmail(restored.pendingSignup.email)
      void recoverSession()
    } else if (restored?.pendingSignup.paymentSessionToken && isStripeRedirect
      && (redirectStatus === 'succeeded' || redirectStatus === 'processing')) {
      setRestoredEmail(restored.pendingSignup.email)
      setRestoredServerUrl(restored.pendingSignup.serverUrl)
      setState('account')
    } else {
      setState('recovery')
    }
  }, [isStripeRedirect, redirectStatus, recoverSession, restoreSignupStateFromRedirect])

  const handleVaultComplete = useCallback(() => {
    if (!useAuthStore.getState().pendingSignup?.provisionedUser) {
      setState('recovery')
      return
    }
    recordSignupStep('completed')
    recordSignupStep(completedPlanStep(useAuthStore.getState().pendingSignup))
    completeSignup(!returnTo)
    if (returnTo) {
      setShowReturnFallback(false)
      window.location.href = returnTo
      window.setTimeout(() => {
        if (document.visibilityState === 'visible') setShowReturnFallback(true)
      }, 2000)
      return
    }
    router.push('/')
  }, [completeSignup, recordSignupStep, returnTo, router])

  const handlePaidAccountComplete = useCallback(async (data: PaidAccountFormData) => {
    await createEtebaseAccount(restoredEmail, data.password, restoredServerUrl)
    await finalizePaidSignup()
    setState('vault')
  }, [createEtebaseAccount, finalizePaidSignup, restoredEmail, restoredServerUrl])

  // --- Stripe 3DS redirect: loading ---
  if (state === 'loading') {
    return (
      <div className="max-w-md mx-auto flex flex-col items-center justify-center py-12">
        {checkoutReturn}
        <div className="h-8 w-8 animate-spin rounded-full border-2 border-[rgb(var(--primary-text))] border-t-transparent" />
        <p className="mt-4 text-sm text-[rgb(var(--muted))]">{t('completing')}</p>
      </div>
    )
  }

  if (state === 'session') {
    return (
      <div className="max-w-md mx-auto space-y-6">
        {checkoutReturn}
        <h2 className="text-xl font-semibold">{t('finishSignIn')}</h2>
        <p className="text-sm text-[rgb(var(--muted))]">{t('finishSignInFor', { email: restoredEmail })}</p>
        {sessionError && <p role="alert" className="text-sm text-red-500">{sessionError}</p>}
        <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); void recoverSession(password || undefined) }}>
          <label htmlFor="recovery-password" className="block text-sm">{t('existingPassword')}</label>
          <input id="recovery-password" type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} className="w-full rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--background))] p-3" />
          <Button type="submit" className="w-full">{t('retrySignIn')}</Button>
        </form>
      </div>
    )
  }

  if (state === 'account') {
    return (
      <div className="max-w-md mx-auto space-y-6">
        {checkoutReturn}
        <div className="flex items-center gap-3 rounded-lg border border-success-500/20 bg-success-500/5 p-4">
          <CheckCircle className="h-5 w-5 text-success-500 shrink-0" />
          <div>
            <p className="text-sm font-medium text-[rgb(var(--foreground))]">{t('continueSetup')}</p>
            <p className="text-xs text-[rgb(var(--muted))]">{t('lastAccount')}</p>
          </div>
        </div>
        <StepCreatePaidAccount email={restoredEmail} continuation="payment-return" onNext={handlePaidAccountComplete} accountReady={etebaseAccountReady} />
        <Button onClick={() => router.push('/signup?recovery=payment')} className="w-full">{t('openRecovery')}</Button>
      </div>
    )
  }

  // --- Stripe 3DS redirect: vault step ---
  if (state === 'vault') {
    return (
      <div className="max-w-md mx-auto space-y-6">
        {checkoutReturn}
        {/* Brief success confirmation before vault */}
        <div className="flex items-center gap-3 rounded-lg border border-success-500/20 bg-success-500/5 p-4">
          <CheckCircle className="h-5 w-5 text-success-500 shrink-0" />
          <div>
            <p className="text-sm font-medium text-[rgb(var(--foreground))]">{t('sessionConfirmed')}</p>
            <p className="text-xs text-[rgb(var(--muted))]">{t('lastVault')}</p>
          </div>
        </div>

        <StepCreateVault
          email={restoredEmail}
          onComplete={handleVaultComplete}
        />
        {showReturnFallback && returnTo && (
          <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-4 text-sm text-[rgb(var(--foreground))]">
            <p className="font-medium">{t('notReopened')}</p>
            <a href={returnTo} className="mt-2 inline-flex font-medium text-[rgb(var(--primary-text))] underline">
              {t('tapToReturn')}
            </a>
          </div>
        )}
      </div>
    )
  }

  // Missing, expired and unresolved returns cannot authorize a new payment or
  // account completion. Recovery rechecks only the original bound operation.
  return (
    <div className="max-w-md mx-auto space-y-6 text-center">
      {checkoutReturn}
      <div className="flex flex-col items-center gap-4">
        <div className="rounded-full bg-amber-500/10 p-4">
          <AlertTriangle className="h-12 w-12 text-amber-400" />
        </div>
        <h2 className="text-xl font-semibold text-[rgb(var(--foreground))]">
          {t('confirmationRequired')}
        </h2>
        <p className="text-sm leading-relaxed text-[rgb(var(--muted))]">
          {t('confirmationHint')}
        </p>
      </div>
      <Button onClick={() => router.push('/signup?recovery=payment')} className="w-full">
        {t('openRecovery')}
      </Button>
      <a href="mailto:support@silentsuite.io" className="block underline">{r('support')}</a>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Page wrapper with Suspense (required for useSearchParams)
// ---------------------------------------------------------------------------

export default function SignupSuccessPage() {
  const t = useTranslations('SignupPayment')
  return (
    <>
      {/* Keep recovery disclosure mounted across every status and Suspense fallback. */}
      <div className="max-w-md mx-auto"><SignupRecoveryWarning /></div>
      <Suspense
        fallback={
          <div className="max-w-md mx-auto flex flex-col items-center justify-center py-12">
            <div className="h-8 w-8 animate-spin rounded-full border-2 border-[rgb(var(--primary-text))] border-t-transparent" />
            <p className="mt-4 text-sm text-[rgb(var(--muted))]">{t('loading')}</p>
          </div>
        }
      >
        <SignupSuccessInner />
      </Suspense>
    </>
  )
}
