'use client'

import { usePhoneLayout } from '@/app/hooks/use-match-media'
import { useAffiliateAvailability } from './affiliate/availability'
import { useTranslations } from 'next-intl'
import { DesktopBrowserLink } from '@/app/components/desktop-browser-link'
import {
  BadgePercent, CalendarClock, CalendarDays, ChevronRight, CircleUser, CreditCard,
  Download, FlaskConical, Languages, LayoutGrid, MessageCircle, Monitor, Shield, Smartphone,
  SunMoon, Upload, Users, type LucideIcon,
} from 'lucide-react'
import { Group, Row } from './android/rows'
import { isSelfHosted } from '@/app/lib/self-hosted'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useAccountTrialCountdown } from '@/app/hooks/use-trial-countdown'
import { isIOSPage, isIOSStore } from '@/app/lib/ios-store'
import { isDesktopBundle } from '@/app/lib/desktop-bundle'

const phoneIcons: Record<string, LucideIcon> = {
  '/settings/account': CircleUser, '/settings/security': Shield, '/settings/subscription': CreditCard,
  '/settings/affiliate': BadgePercent, '/settings/region': CalendarClock, '/settings/calendar': CalendarDays,
  '/settings/appearance': SunMoon, '/settings/extras': LayoutGrid, '/settings/sharing': Users,
  '/settings/import': Upload, '/settings/export': Download, '/settings/mobile': Smartphone,
  '/settings/desktop': Monitor, '/settings/experimental': FlaskConical, '/settings/report': MessageCircle,
  '/settings/language': Languages, '/admin': Shield,
}

type SettingsLink = { label: string; href: string; hint: string; hostedOnly?: boolean; desktopOnly?: boolean }
type SettingsGroup = { id: string; label: string; links: SettingsLink[] }

function useVisibleGroups(withAdmin: boolean): SettingsGroup[] {
  const copy = useTranslations('SettingsLinks')
  const text = useTranslations('SettingsTexts')
  const t = useTranslations('SettingsNavigation')
  const navigation = useTranslations('Navigation')
  const appearance = useTranslations('SettingsExperimental.Appearance')
  const language = useTranslations('SettingsAccount.Preferences.Language')
  const android = useTranslations('AndroidSettings')
  const affiliate = useAffiliateAvailability()
  const ownServer = useAuthStore((s) => isSelfHosted || s.user?.id === 'self-hosted')
  // The desktop sidebar links Admin; the sidebar is hidden on phones, so the overview
  // (shown only below lg) lists it too. The rail sits beside the sidebar and leaves it out.
  const adminGroup: SettingsGroup = {
    id: 'admin',
    label: text('adminGroup'),
    links: [{ label: navigation('admin'), href: '/admin', hint: text('adminHint') }],
  }
  const settingsGroups: SettingsGroup[] = [
    {
      id: 'account',
      label: android('account'),
      links: [
        { label: android('account'), href: '/settings/account', hint: t('accountHint') },
        { label: language('title'), href: '/settings/language', hint: t('languageHint'), desktopOnly: true },
        { label: t('security'), href: '/settings/security', hint: isIOSStore ? text('fingerprint') : t('securityHint') },
        { label: copy('subscription'), href: '/settings/subscription', hint: copy('billing'), hostedOnly: true },
        ...(affiliate.enabled ? [{ label: text('affiliate'), href: '/settings/affiliate', hint: text('affiliateHint'), hostedOnly: true }] : []),
      ],
    },
    {
      id: 'preferences',
      label: t('preferences'),
      links: [
        { label: t('region'), href: '/settings/region', hint: t('regionHint') },
        { label: navigation('calendar'), href: '/settings/calendar', hint: t('calendarHint') },
        { label: appearance('title'), href: '/settings/appearance', hint: isDesktopBundle ? t('desktopAppearanceHint') : t('appearanceHint') },
        { label: t('extras'), href: '/settings/extras', hint: isDesktopBundle ? t('desktopExtrasHint') : t('extrasHint') },
      ],
    },
    {
      id: 'data',
      label: t('data'),
      links: [
        { label: t('sharing'), href: '/settings/sharing', hint: t('sharingHint') },
        { label: copy('import'), href: '/settings/import', hint: copy('importHint') },
        { label: copy('export'), href: '/settings/export', hint: copy('exportHint') },
      ],
    },
    {
      id: 'apps',
      label: copy('apps'),
      links: [
        { label: copy('mobile'), href: '/settings/mobile', hint: copy('mobileHint') },
        { label: copy('bridge'), href: '/settings/desktop', hint: copy('bridgeHint') },
      ],
    },
    {
      id: 'advanced',
      label: t('advanced'),
      links: [
        { label: t('experimental'), href: '/settings/experimental', hint: t('experimentalHint') },
      ],
    },
    {
      id: 'help',
      label: copy('help'),
      links: [
        { label: copy('report'), href: '/settings/report', hint: copy('reportHint') },
      ],
    },
  ]


  if (isIOSStore) {
    return settingsGroups.map(group => ({
      ...group, links: group.links.filter(link => isIOSPage(link.href)),
    })).filter(group => group.links.length > 0)
  }
  const groups = withAdmin ? [...settingsGroups, adminGroup] : settingsGroups
  return groups.map((group) => ({
    ...group,
    links: group.links.filter((link) => (!link.hostedOnly || !ownServer) && (!link.desktopOnly || isDesktopBundle)),
  }))
}

export function isSettingsLinkActive(pathname: string, href: string): boolean {
  // External sharing is a tab of the Sharing page on its own route.
  if (href === '/settings/sharing' && pathname.startsWith('/settings/external-sharing')) return true
  return pathname === href || pathname.startsWith(`${href}/`)
}

const focusRing =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-700 dark:focus-visible:ring-emerald-300'

export function SettingsNav({ variant, pathname }: { variant: 'overview' | 'rail'; pathname: string }) {
  const phone = usePhoneLayout()
  const isOverview = variant === 'overview'
  const trial = useTranslations('TrialStatus')
  const countdown = useAccountTrialCountdown()
  const trialDays = countdown ? trial('days', { count: countdown.daysLeft }) : null
  // Same rule as the sidebar.
  const isAdmin = useAuthStore((s) => s.user?.isAdmin && s.user.id !== 'self-hosted') || isSelfHosted

  const t = useTranslations('Navigation')
  const groups = useVisibleGroups(isOverview && isAdmin)

  // Keep the browser and iOS route lists, including their account and store restrictions.
  if (phone && isOverview && (!isDesktopBundle || isIOSStore)) return (
    <nav aria-label={t('settings')} className="space-y-4">
      {groups.map(group => <Group key={group.id}>
        {group.links.map(({ href, label }) => {
          const Icon = phoneIcons[href]
          return <Row key={href} href={href} label={label}
            value={href === '/settings/subscription' && trialDays ? trial('summary', { days: trialDays }) : undefined}
            icon={Icon && <Icon aria-hidden="true" className="h-5 w-5 shrink-0 text-[rgb(var(--primary-text))]" />} />
        })}
      </Group>)}
    </nav>
  )

  return (
    <nav aria-label={t('settings')} className={isOverview ? 'space-y-6' : 'space-y-4'}>
      {groups.map((group) => {
        const headingId = `settings-${variant}-${group.id}`
        return (
          <section key={group.id} aria-labelledby={headingId} className="space-y-2">
            <h2
              id={headingId}
              className="px-3 text-xs font-semibold uppercase tracking-wide text-[rgb(var(--muted))]"
            >
              {group.label}
            </h2>
            <ul
              className={
                isOverview
                  ? 'divide-y divide-[rgb(var(--border))] overflow-hidden rounded-2xl border border-[rgb(var(--border))] bg-[rgb(var(--surface))]'
                  : 'space-y-1'
              }
            >
              {group.links.map((link) => {
                const isActive = !isOverview && isSettingsLinkActive(pathname, link.href)
                const linkTrialDays = link.href === '/settings/subscription' ? trialDays : null
                return (
                  <li key={link.href}>
                    {isOverview ? (
                      <DesktopBrowserLink
                        href={link.href}
                        className={`flex min-h-11 items-center gap-3 px-4 py-3 transition-colors hover:bg-[rgb(var(--primary))]/5 ${focusRing} focus-visible:ring-inset`}
                      >
                        <span className="min-w-0 flex-1">
                          <span className="block text-sm font-medium text-[rgb(var(--foreground))]">{link.label}</span>
                          <span className={`mt-0.5 block text-xs ${linkTrialDays ? 'text-amber-800 dark:text-amber-400' : 'text-[rgb(var(--muted))]'}`}>
                            {linkTrialDays ? trial('summary', { days: linkTrialDays }) : link.hint}
                          </span>
                        </span>
                        <ChevronRight className="h-4 w-4 shrink-0 text-[rgb(var(--muted))]" aria-hidden="true" />
                      </DesktopBrowserLink>
                    ) : (
                      <DesktopBrowserLink
                        href={link.href}
                        aria-current={isActive ? 'page' : undefined}
                        className={`flex min-h-11 items-center rounded-md border-l-2 px-3 text-sm transition-colors ${focusRing} ${
                          isActive
                            ? 'border-[rgb(var(--primary-text))] bg-[rgb(var(--primary))]/10 font-medium text-[rgb(var(--foreground))]'
                            : 'border-transparent text-[rgb(var(--muted))] hover:bg-[rgb(var(--surface))] hover:text-[rgb(var(--foreground))]'
                        }`}
                      >
                        {link.label}
                        {linkTrialDays && <>{' '}<span className="ml-1 text-xs text-amber-800 dark:text-amber-400">· {linkTrialDays}</span></>}
                      </DesktopBrowserLink>
                    )}
                  </li>
                )
              })}
            </ul>
          </section>
        )
      })}
    </nav>
  )
}
