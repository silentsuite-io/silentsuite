'use client'

import { useEffect, useState, useSyncExternalStore } from 'react'
import { useTranslations } from 'next-intl'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { isCalculatingKey, onKeyCalculationChange } from '@/app/lib/key-calculation'

const SLOW_AFTER_MS = 5_000

/** On a short screen the sentence starts below the visible part. */
const showInView = (note: HTMLElement | null) => note?.scrollIntoView?.({ block: 'nearest' })

/** Sign-up opens the browser from the Android app too, so the app is a faster way only for signing in. */
export function SlowKeyNote({ signIn }: { signIn: boolean }) {
  const t = useTranslations('AuthLayout')
  const calculating = useSyncExternalStore(onKeyCalculationChange, isCalculatingKey, () => false)
  const [slow, setSlow] = useState(false)

  useEffect(() => {
    if (!calculating) return
    const timer = setTimeout(() => setSlow(true), SLOW_AFTER_MS)
    return () => {
      clearTimeout(timer)
      setSlow(false)
    }
  }, [calculating])

  return (
    <div aria-live="polite">
      {slow && <p ref={showInView} className="mt-4 text-center text-sm text-[rgb(var(--muted))]">
        {t('slowKey')}
        {signIn && !isAndroidBundle && /Android/.test(navigator.userAgent) && ` ${t('fasterInApp')}`}
      </p>}
    </div>
  )
}
