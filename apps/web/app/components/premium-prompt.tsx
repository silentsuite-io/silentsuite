'use client'

import { useTranslations } from 'next-intl'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { isIOSStore } from '@/app/lib/ios-store'
import { DesktopBrowserLink } from './desktop-browser-link'

export function PremiumPrompt({ children }: { children: React.ReactNode }) {
  const t = useTranslations('SettingsTexts')
  return (
    <p className="text-sm text-[rgb(var(--muted))]">
      {children}{' '}
      {!isAndroidBundle && !isIOSStore && (
        <DesktopBrowserLink href="/settings/subscription" className="font-medium text-[rgb(var(--primary-text))] underline">
          {t('comparePlans')}
        </DesktopBrowserLink>
      )}
    </p>
  )
}
