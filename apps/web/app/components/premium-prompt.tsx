'use client'

import { isAndroidBundle } from '@/app/lib/android-bundle'
import { isIOSStore } from '@/app/lib/ios-store'
import { DesktopBrowserLink } from './desktop-browser-link'

export function PremiumPrompt({ children }: { children: React.ReactNode }) {
  return (
    <p className="text-sm text-[rgb(var(--muted))]">
      {children}{' '}
      {!isAndroidBundle && !isIOSStore && (
        <DesktopBrowserLink href="/settings/subscription" className="font-medium text-[rgb(var(--primary-text))] underline">
          Compare plans
        </DesktopBrowserLink>
      )}
    </p>
  )
}
