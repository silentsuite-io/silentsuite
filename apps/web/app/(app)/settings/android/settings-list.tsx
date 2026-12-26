'use client'

import { useSyncExternalStore } from 'react'
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { useTranslations } from 'next-intl'
import {
  ArrowDownUp, CalendarClock, CalendarDays, ChevronLeft, CircleHelp, CircleUser, FlaskConical, RefreshCw, StickyNote, SunMoon, Users, Wrench,
} from 'lucide-react'
import { useHostedEnabled, useHostedSession } from '@/app/lib/hosted-caldav/client'
import { Group, Row } from './rows'

/**
 * The phone settings share one packaged page, because Android admits some operations (import, export,
 * sync repairs) only on /settings/android/. The fragment picks the topic; older fragments still work.
 */
const hashTopics = {
  '#system-sync': 'sync',
  '#contacts-sync': 'sync',
  '#calendar': 'calendar',
  '#notes': 'notes',
  '#transfers': 'transfers',
  '#appearance': 'appearance',
  '#help': 'help',
  '#advanced': 'advanced',
} as const
export type AndroidSettingsTopic = typeof hashTopics[keyof typeof hashTopics]

export function androidSettingsTopic(hash: string): AndroidSettingsTopic | null {
  return Object.hasOwn(hashTopics, hash) ? hashTopics[hash as keyof typeof hashTopics] : null
}

// The router changes only the fragment without hashchange or popstate, for example from Sync to Notes in the menu.
// The WebView that this app needs reports every such change here; the DOM types do not know it yet.
const navigationEvents = () => (window as Window & { navigation?: EventTarget }).navigation

function subscribe(update: () => void) {
  const navigation = navigationEvents()
  navigation?.addEventListener('currententrychange', update)
  window.addEventListener('hashchange', update)
  window.addEventListener('popstate', update)
  return () => {
    navigation?.removeEventListener('currententrychange', update)
    window.removeEventListener('hashchange', update)
    window.removeEventListener('popstate', update)
  }
}

export function useAndroidSettingsHash() {
  return useSyncExternalStore(subscribe, () => window.location.hash, () => '')
}

const base = '/settings/android/'

function useGroups() {
  const t = useTranslations('AndroidSettings')
  const settings = useTranslations('SettingsNavigation')
  const navigation = useTranslations('Navigation')
  const transfers = useTranslations('AndroidTransfers')
  const connected = useHostedEnabled(useHostedSession())
  return [
    [
      { label: t('account'), href: '/settings/account/', icon: CircleUser },
      { label: settings('sharing'), href: '/settings/sharing/', icon: Users },
      ...(connected ? [{ label: 'Connected calendars', href: '/settings/experimental/#caldav-connections', icon: CalendarDays }] : []),
    ],
    [
      { label: t('systemSync'), href: base + '#system-sync', icon: RefreshCw },
      { label: t('calendarContacts'), href: base + '#calendar', icon: CalendarClock },
      { label: navigation('notes'), href: base + '#notes', icon: StickyNote },
      { label: t('notificationsAppearance'), href: base + '#appearance', icon: SunMoon },
      { label: transfers('title'), href: base + '#transfers', icon: ArrowDownUp },
    ],
    [
      { label: t('help'), href: base + '#help', icon: CircleHelp },
      { label: t('advanced'), href: base + '#advanced', icon: Wrench },
      { label: settings('experimental'), href: '/settings/experimental/', icon: FlaskConical },
    ],
  ]
}

const focusRing = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--focus-ring))]'

function useCurrentHref() {
  const path = usePathname().replace(/\/?$/, '/')
  const topic = androidSettingsTopic(useAndroidSettingsHash())
  if (path === '/settings/security/') return '/settings/account/'
  return path === base ? base + (topic === 'sync' ? '#system-sync' : '#' + topic) : path
}

/** The list on /settings/, and the same list as a rail beside the content on large tablets. */
export function AndroidSettingsList({ rail = false }: { rail?: boolean }) {
  const t = useTranslations('Navigation')
  const groups = useGroups()
  const current = useCurrentHref()
  return (
    <nav aria-label={t('settings')} className="space-y-4">
      {groups.map((links, index) => rail ? (
        <div key={index}>
          {links.map(({ label, href, icon: Icon }) => (
            <Link key={href} href={href} aria-current={href === current ? 'page' : undefined}
              className={`flex min-h-12 items-center gap-3 rounded-xl px-3 text-sm transition-colors motion-reduce:transition-none ${focusRing} ${href === current
                ? 'bg-[rgb(var(--primary))]/15 font-medium text-[rgb(var(--foreground))]' : 'text-[rgb(var(--muted))] hover:bg-[rgb(var(--surface))] hover:text-[rgb(var(--foreground))]'}`}>
              <Icon aria-hidden="true" className="h-4 w-4 shrink-0" />{label}
            </Link>
          ))}
        </div>
      ) : (
        <Group key={index}>
          {links.map(({ label, href, icon: Icon }) => (
            <Row key={href} label={label} href={href}
              icon={<Icon aria-hidden="true" className="h-5 w-5 shrink-0 text-[rgb(var(--primary-text))]" />} />
          ))}
        </Group>
      ))}
    </nav>
  )
}

/** Title of a sub page with the way back. Android's own Back does the same. */
export function AndroidSettingsBar() {
  const t = useTranslations('Navigation')
  const security = useTranslations('SettingsNavigation')
  const android = useTranslations('AndroidSettings')
  const current = useCurrentHref()
  const inAccount = usePathname().startsWith('/settings/security')
  const page = useGroups().flat().find(link => link.href === current)
  return (
    <div className="flex min-h-11 items-center gap-1">
      <Link href={inAccount ? '/settings/account/' : '/settings/'} aria-label={inAccount ? android('account') : t('settings')}
        className={`-ml-2 grid h-11 w-11 shrink-0 place-items-center rounded-md ${focusRing} ${inAccount ? '' : 'lg:hidden'}`}>
        <ChevronLeft aria-hidden="true" className="h-5 w-5" />
      </Link>
      <h2 className="text-lg font-semibold text-[rgb(var(--foreground))]">{inAccount ? security('security') : page?.label}</h2>
    </div>
  )
}
