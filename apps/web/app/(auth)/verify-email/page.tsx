'use client'

import { useTranslations } from 'next-intl'
import { useEffect, useState } from 'react'
import { useSearchParams } from 'next/navigation'
import Link from 'next/link'
import { CheckCircle, XCircle, Clock, Loader2, MailOpen } from 'lucide-react'
import { Button } from '@silentsuite/ui'
import { BILLING_API_URL } from '@/app/lib/config'

type VerifyState = 'loading' | 'success' | 'expired' | 'invalid' | 'error'

export default function VerifyEmailPage() {
  const t = useTranslations('VerifyEmailPage')
  const searchParams = useSearchParams()
  const token = searchParams.get('token')
  const fromRedirect = searchParams.get('verified')
  const [state, setState] = useState<VerifyState>('loading')

  useEffect(() => {
    // Handle redirect from billing API (GET /auth/verify-email redirects here)
    if (fromRedirect === 'true') {
      setState('success')
      return
    }
    if (fromRedirect === 'expired') {
      setState('expired')
      return
    }

    // If we have a token but no redirect status, redirect to the billing API
    // which will verify and redirect back with ?verified=true or ?verified=expired
    if (token) {
      window.location.href = `${BILLING_API_URL}/auth/verify-email?token=${encodeURIComponent(token)}`
      return
    }

    // No token and no redirect status
    setState('invalid')
  }, [token, fromRedirect])

  return (
    <div className="space-y-6 text-center">
      {state === 'loading' && (
        <>
          <div className="flex justify-center">
            <div className="w-16 h-16 rounded-full bg-emerald-500/10 flex items-center justify-center">
              <Loader2 className="w-8 h-8 text-emerald-500 animate-spin" />
            </div>
          </div>
          <div className="space-y-2">
            <h2 className="text-xl font-semibold text-[rgb(var(--foreground))]">
              {t('loadingTitle')}
            </h2>
            <p className="text-sm text-[rgb(var(--muted))]">
              {t('loadingText')}
            </p>
          </div>
        </>
      )}

      {state === 'success' && (
        <>
          <div className="flex justify-center">
            <div className="w-16 h-16 rounded-full bg-success-500/10 flex items-center justify-center">
              <CheckCircle className="w-8 h-8 text-success-500" />
            </div>
          </div>
          <div className="space-y-2">
            <h2 className="text-xl font-semibold text-[rgb(var(--foreground))]">
              {t('successTitle')}
            </h2>
            <p className="text-sm text-[rgb(var(--muted))]">
              {t('successText')}
            </p>
          </div>
          <Link href="/login">
            <Button className="w-full">{t('continueLogin')}</Button>
          </Link>
        </>
      )}

      {state === 'expired' && (
        <>
          <div className="flex justify-center">
            <div className="w-16 h-16 rounded-full bg-amber-500/10 flex items-center justify-center">
              <Clock className="w-8 h-8 text-amber-500" />
            </div>
          </div>
          <div className="space-y-2">
            <h2 className="text-xl font-semibold text-[rgb(var(--foreground))]">
              {t('expiredTitle')}
            </h2>
            <p className="text-sm text-[rgb(var(--muted))]">
              {t('expiredText')}
            </p>
          </div>
          <Link href="/login">
            <Button className="w-full">{t('login')}</Button>
          </Link>
        </>
      )}

      {state === 'invalid' && (
        <>
          <div className="flex justify-center">
            <div className="w-16 h-16 rounded-full bg-red-500/10 flex items-center justify-center">
              <XCircle className="w-8 h-8 text-red-500" />
            </div>
          </div>
          <div className="space-y-2">
            <h2 className="text-xl font-semibold text-[rgb(var(--foreground))]">
              {t('invalidTitle')}
            </h2>
            <p className="text-sm text-[rgb(var(--muted))]">
              {t('invalidText')}
            </p>
          </div>
          <Link href="/login">
            <Button className="w-full">{t('login')}</Button>
          </Link>
        </>
      )}

      {state === 'error' && (
        <>
          <div className="flex justify-center">
            <div className="w-16 h-16 rounded-full bg-red-500/10 flex items-center justify-center">
              <MailOpen className="w-8 h-8 text-red-500" />
            </div>
          </div>
          <div className="space-y-2">
            <h2 className="text-xl font-semibold text-[rgb(var(--foreground))]">
              {t('errorTitle')}
            </h2>
            <p className="text-sm text-[rgb(var(--muted))]">
              {t('errorText')}
            </p>
          </div>
          <Link href="/login">
            <Button className="w-full">{t('login')}</Button>
          </Link>
        </>
      )}
    </div>
  )
}
