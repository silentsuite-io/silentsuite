'use client'

import { useSyncExternalStore } from 'react'
import Link from 'next/link'
import { usePathname, useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import {
  Activity, ArrowDownUp, CalendarClock, CalendarDays, ChevronLeft, CircleHelp, CircleUser, FlaskConical,
  House, LayoutGrid, Network, RefreshCw, Shield, StickyNote, SunMoon, Users,
} from 'lucide-react'
import { parseCollectionHash } from '@/app/lib/collection-link'
import { Group, Row } from './rows'

/**
 * The phone settings share one packaged page, because Android admits some operations (import, export,
 * sync repairs) only on /settings/android/. The fragment picks the topic; older fragments still work.
 */
const hashTopics = {
  '#system-sync': 'sync',
  '#calendar-sync': 'sync',
  '#contacts-sync': 'sync',
  '#tasks-sync': 'sync',
  '#date-time': 'date-time',
  '#extras': 'extras',
  '#caldav-connections': 'transfers',
  '#connected-calendars': 'transfers',
  '#network': 'network',
  '#diagnostics': 'diagnostics',
  '#android-home': 'android-home',
  '#calendar': 'calendar',
  '#notes': 'notes',
  '#transfers': 'transfers',
  '#appearance': 'appearance',
  '#help': 'help',
  '#advanced': 'advanced',
} as const
export type AndroidSettingsTopic = typeof hashTopics[keyof typeof hashTopics]

/** One collection, addressed by Android (AppRoutes.collection): #collection/<type>/<uid>. */
export function androidCollectionRoute(hash: string): { type: 'calendar' | 'contacts' | 'tasks' | 'notes'; uid: string } | null {
  const [, type, uid] = /^#collection\/(calendar|contacts|tasks|notes)\/([A-Za-z0-9_-]{1,128})$/.exec(hash) ?? []
  return uid ? { type: type as 'calendar' | 'contacts' | 'tasks' | 'notes', uid } : null
}

export function androidSettingsTopic(hash: string): AndroidSettingsTopic | null {
  if (androidCollectionRoute(hash)) return 'sync'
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
  return [
    [
      { label: t('account'), href: '/settings/account/', icon: CircleUser },
      { label: settings('security'), href: '/settings/security/', icon: Shield },
      { label: settings('sharing'), href: '/settings/sharing/', icon: Users },
    ],
    [
      { label: t('systemSync'), href: base + '#system-sync', icon: RefreshCw },
      { label: t('dateTime'), href: base + '#date-time', icon: CalendarClock },
      { label: navigation('calendar'), href: base + '#calendar', icon: CalendarDays },
      { label: t('displayAlerts'), href: base + '#appearance', icon: SunMoon },
      { label: settings('extras'), href: base + '#extras', icon: LayoutGrid },
      { label: navigation('notes'), href: base + '#notes', icon: StickyNote },
      { label: transfers('title'), href: base + '#transfers', icon: ArrowDownUp },
    ],
    [
      { label: t('help'), href: base + '#help', icon: CircleHelp },
      { label: t('network'), href: base + '#network', icon: Network },
      { label: t('diagnostics'), href: base + '#diagnostics', icon: Activity },
      { label: t('androidHome'), href: base + '#android-home', icon: House },
      { label: settings('experimental'), href: '/settings/experimental/', icon: FlaskConical },
    ],
  ]
}

const focusRing = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--focus-ring))]'

function useCurrentHref() {
  const path = usePathname().replace(/\/?$/, '/')
  const topic = androidSettingsTopic(useAndroidSettingsHash())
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
  const android = useTranslations('AndroidSettings')
  const current = useCurrentHref()
  const page = useGroups().flat().find(link => link.href === current)
  const details = useTranslations('CollectionDetails')
  const guide = useTranslations('AndroidImportGuide')
  const router = useRouter()
  const collection = parseCollectionHash(useAndroidSettingsHash())
  const deleted = collection?.deleted ? collection : null
  // Details open from a list, a setting or a notification, so they lead back there. Their overlays close first.
  if (current === '/settings/collection/') return (
    <div className="flex min-h-11 items-center gap-1">
      <button type="button" aria-label={guide('back')} onClick={() => window.history.length > 1 ? router.back() : router.replace('/settings/')}
        className={`-ml-2 grid h-11 w-11 shrink-0 place-items-center rounded-md ${focusRing}`}>
        <ChevronLeft aria-hidden="true" className="h-5 w-5" />
      </button>
      <h2 className="text-lg font-semibold text-[rgb(var(--foreground))]">{deleted ? details('deletedTitle', { type: deleted.type }) : details('title')}</h2>
    </div>
  )
  return (
    <div className="flex min-h-11 items-center gap-1">
      <Link href="/settings/" aria-label={t('settings')}
        className={`-ml-2 grid h-11 w-11 shrink-0 place-items-center rounded-md ${focusRing} lg:hidden`}>
        <ChevronLeft aria-hidden="true" className="h-5 w-5" />
      </Link>
      <h2 className="text-lg font-semibold text-[rgb(var(--foreground))]">{current === base + '#advanced' ? android('advanced') : page?.label}</h2>
    </div>
  )
}
