'use client'

import { SettingsPremiumCard } from '@/app/components/premium-offer'
import { useTranslations } from 'next-intl'
import Link from 'next/link'
import { useEffect } from 'react'
import { usePathname, useRouter } from 'next/navigation'
import { isDesktopBundle } from '@/app/lib/desktop-bundle'
import { ChevronLeft } from 'lucide-react'
import { connectedCalendarsHref } from '@/app/lib/hosted-caldav/link'
import { SettingsNav } from './settings-nav'
import { AndroidSettingsBar, AndroidSettingsList } from './android/settings-list'
import { isAndroidBundle } from '@/app/lib/android-bundle'

// The header holds the page's one h1, so the settings title here is an h2.
export function SettingsShell({ children }: { children: React.ReactNode }) {
  const t = useTranslations('Navigation')
  const pathname = usePathname()
  const router = useRouter()
  useEffect(() => {
    const extras = pathname === '/settings/extras' || pathname === '/settings/extras/'
    if (!extras && pathname !== '/settings/account') return
    const followLink = () => {
      const hash = window.location.hash
      if (extras) {
        if (!isDesktopBundle && (hash === '#caldav-connections' || hash === '#connected-calendars')) {
          router.replace(connectedCalendarsHref())
        }
        return
      }
      if (hash === '#enable-contacts-map' || hash === '#birthdays-calendar') router.replace('/settings/extras' + hash)
    }
    followLink()
    window.addEventListener('hashchange', followLink)
    return () => window.removeEventListener('hashchange', followLink)
  }, [pathname, router])
  const isOverview = pathname === '/settings' || ((isAndroidBundle || isDesktopBundle) && pathname === '/settings/')

  if (isAndroidBundle) return (
    <div data-android-settings className="mx-auto w-full max-w-4xl text-sm">
      {isOverview ? children : (
        <div className="lg:grid lg:grid-cols-[220px_minmax(0,1fr)] lg:gap-8">
          <aside className="hidden lg:block"><AndroidSettingsList rail /></aside>
          <div className="min-w-0 space-y-2"><AndroidSettingsBar />{children}</div>
        </div>
      )}
    </div>
  )

  if (isOverview) {
    return (
      <div className="mx-auto w-full max-w-4xl space-y-6">
        <h2 className="text-lg font-semibold text-[rgb(var(--foreground))]">{t('settings')}</h2>
        <div>{children}</div>
      </div>
    )
  }

  return (
    <div className="mx-auto w-full max-w-4xl space-y-6">
      <Link
        href="/settings"
        className="-ml-2 inline-flex min-h-11 items-center gap-1 rounded-md px-2 text-sm font-medium text-[rgb(var(--muted))] transition-colors hover:text-[rgb(var(--foreground))] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-700 dark:focus-visible:ring-emerald-300 lg:hidden"
      >
        <ChevronLeft className="h-4 w-4" aria-hidden="true" />
        {t('settings')}
      </Link>
      <h2 className="sr-only text-lg font-semibold text-[rgb(var(--foreground))] lg:not-sr-only">{t('settings')}</h2>

      {pathname === '/settings/account' && <SettingsPremiumCard wideOnly />}
      <div className="lg:grid lg:grid-cols-[200px_minmax(0,1fr)] lg:gap-8">
        <aside className="hidden lg:block">
          <SettingsNav variant="rail" pathname={pathname} />
        </aside>
        <div className="min-w-0">{children}</div>
      </div>
    </div>
  )
}
