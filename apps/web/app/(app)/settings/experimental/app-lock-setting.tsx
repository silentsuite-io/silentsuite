'use client'

import { useTranslations } from 'next-intl'
import { ChevronRight } from 'lucide-react'

export function AppLockSetting() {
  const t = useTranslations('Experiments')
  return (
    <a
      href="silentsuite-desktop://app/native/app-lock"
      aria-labelledby="app-lock-title"
      aria-describedby="app-lock-description"
      className="flex items-center justify-between gap-4 rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-4 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[rgb(var(--focus-ring))]"
    >
      <div className="space-y-2">
        <p id="app-lock-title" className="font-medium text-[rgb(var(--foreground))]">{t('appLockTitle')}</p>
        <p id="app-lock-description" className="text-sm text-[rgb(var(--muted))]">{t('appLockDescription')}</p>
      </div>
      <ChevronRight className="h-5 w-5 shrink-0" aria-hidden="true" />
    </a>
  )
}
