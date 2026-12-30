'use client'

import { useTranslations } from 'next-intl'
import { useAuthStore } from '@/app/stores/use-auth-store'

/** Independent of transient request errors and guarded Back/navigation notices. */
export function SignupRecoveryWarning() {
  const r = useTranslations('SignupRecovery')
  const durability = useAuthStore((state) => state.signupRecoveryDurability)
  if (durability !== 'memory-only') return null
  return <p role="alert" className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-4 text-sm text-[rgb(var(--foreground))]">{r('stayInTab')}</p>
}
