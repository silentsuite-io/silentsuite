'use client'

import { useCalendarOpen } from './use-calendar-open'
import { usePublicHolidays } from '@/app/lib/use-public-holidays'
import { holidayYears, localDate } from '@/app/lib/public-holidays'
import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import { Opening } from './android-add-intent'
import { useContext, useEffect, useRef, useState } from 'react'
import { AlertCircle, BookPlus, CalendarDays, CalendarPlus, CheckCircle2, ChevronDown, ChevronRight, ExternalLink, ListChecks, ListPlus, RefreshCw, Users } from 'lucide-react'
import { PRESET_COLORS } from '@/app/components/CollectionColorPicker'
import { NewCollectionForm } from '@/app/components/NewCollectionForm'
import { collectionHref } from '@/app/lib/collection-link'
import { useNewCollectionOffer } from '@/app/lib/new-collection-offer'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { AndroidSettingsError, connectAndroidSettings, type AndroidSettingsResult } from '@/app/lib/android-settings-channel'

type Snapshot = AndroidSettingsResult<'readSystemSync'>
type Action = 'syncSystemType' | 'openSystemApp' | 'openIntegrationPermissions'

// Android-only mode must never mount the web calendar or access its events.
function UpcomingHolidays() {
  const holidays = usePublicHolidays()
  const locale = useLocale()
  const t = useTranslations('Navigation')
  const today = localDate(new Date())
  const upcoming = holidays.filter(row => row.date >= today).slice(0, 3)
  const years = holidayYears(holidays)
  if (!years) return null
  return (
    <div className="space-y-2 px-1">
      <h3 className="font-semibold">{t('publicHolidays')}</h3>
      {!upcoming.length && (
        <p className="text-sm">{t('publicHolidaysMissing', { years: String(Math.max(years.last + 1, new Date().getFullYear())) })}</p>
      )}
      {upcoming.map(({ date, name }) => (
        <p key={date + name} className="text-sm break-words">
          <time dateTime={date}>{new Date(date + 'T12:00:00').toLocaleDateString(locale)}</time> · {name}
        </p>
      ))}
    </div>
  )
}

export function AndroidSystemSync({ type }: { type: Snapshot['type'] }) {
  const t = useTranslations('SystemSync')
  const settings = useTranslations('AndroidSettings')
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null)
  const [failed, setFailed] = useState(false)
  const [actionError, setActionError] = useState<Action | null>(null)
  const [busy, setBusy] = useState(false)
  const [retry, setRetry] = useState(0)
  const controls = useRef<{ more: () => void; run: (action: Action) => void } | null>(null)

  useEffect(() => {
    const client = connectAndroidSettings()
    let active = true
    let reading = 0
    let latest: Snapshot | undefined
    // Collections the person has opened; every refresh reloads this many so a status update keeps Show more.
    let want = 0
    const read = async (previous?: Snapshot) => {
      const current = ++reading
      try {
        if (!client) throw new Error()
        let data = previous
        let added: number
        // Pages join only within one revision. A newer revision answers from its first page, so the range is rebuilt.
        do {
          const offset = data?.collections.length ?? 0
          const page = await client.request({ operation: 'readSystemSync', args: { type, offset, revision: data?.revision ?? 0 } })
          if (!active || current !== reading) return
          if (page.type !== type || (page.offset && (page.offset !== offset || page.revision !== data?.revision))) throw new Error()
          data = page.offset && data ? { ...page, collections: [...data.collections, ...page.collections] } : page
          added = page.collections.length
        } while (added && data.collections.length < Math.min(want, data.total ?? 0))
        latest = data
        want = data.collections.length
        setSnapshot(data)
        setFailed(false)
      } catch {
        if (active && current === reading) {
          setSnapshot(null)
          setFailed(true)
        }
      }
    }
    const refresh = () => void read()
    const run = async (action: Action) => {
      if (!client) return
      setBusy(true)
      setActionError(null)
      try {
        await client.request({ operation: action, args: { type } })
      } catch (error) {
        if (active && !(error instanceof AndroidSettingsError && error.code === 'cancelled')) setActionError(action)
      } finally {
        if (active) setBusy(false)
      }
    }
    const more = () => {
      if (!latest) return
      want = latest.collections.length + 1
      void read(latest)
    }
    controls.current = { more, run }
    refresh()
    window.addEventListener('focus', refresh)
    window.addEventListener('systemsyncchange', refresh)
    return () => {
      active = false
      controls.current = null
      client?.close()
      window.removeEventListener('focus', refresh)
      window.removeEventListener('systemsyncchange', refresh)
    }
  }, [type, retry])

  if (!snapshot) return (
    <div className="mx-auto max-w-xl p-4 text-sm">
      <p role="status">{failed ? t('loadFailed') : t('status.CHECKING')}</p>
      {failed && <button className={button} onClick={() => setRetry(value => value + 1)}>{settings('retry')}</button>}
    </div>
  )
  return <SystemSyncPage data={snapshot} busy={busy} settingsHref="/settings/android/#system-sync"
    error={actionError ? actionError === 'openSystemApp' ? t('noApp') : settings('changeFailed') : null}
    onSync={() => controls.current?.run('syncSystemType')}
    onOpen={() => controls.current?.run('openSystemApp')}
    onRepair={() => controls.current?.run('openIntegrationPermissions')} onMore={() => controls.current?.more()} />
}

const icons = { calendar: CalendarDays, contacts: Users, tasks: ListChecks }
const button = 'inline-flex min-h-11 items-center justify-center gap-2 rounded-lg px-2 py-2 sm:px-4 text-sm font-medium disabled:opacity-60'
const secondary = button + ' border border-[rgb(var(--border))] hover:bg-[rgb(var(--background))]'
const muted = 'text-sm text-[rgb(var(--muted))]'

const nameLabels = {
  calendar: 'CalendarViewsCalendarList.namePlaceholder', contacts: 'ContactsLists.nameLabel', tasks: 'TasksLists.nameLabel',
} as const

/** One view for a type whose data is maintained by the device. Its collections are created and changed here. */
export function SystemSyncPage({ data, busy, error, settingsHref, onSync, onOpen, onRepair, onMore }: {
  data: Snapshot; busy: boolean; error: string | null; settingsHref: string
  onSync: () => void; onOpen: () => void; onRepair: () => void; onMore: () => void
}) {
  const t = useTranslations('SystemSync')
  const settings = useTranslations('AndroidSettings')
  const locale = useLocale()
  const texts = useTranslations()
  const Icon = icons[data.type]
  const AddIcon = { calendar: CalendarPlus, tasks: ListPlus, contacts: BookPlus }[data.type]
  const offer = useNewCollectionOffer(data.type)
  const createCollection = useEtebaseStore(state => state.createCollection)
  const [adding, setAdding] = useState(false)
  const add = useRef<HTMLButtonElement>(null)
  const openApp = useRef<HTMLButtonElement>(null)
  const [requested, setRequested] = useState(false)
  const intent = useContext(Opening)
  useEffect(() => {
    // A device-only page has no item editor. Point to the system app without
    // opening another application or creating a collection on the user's behalf.
    const tap = intent?.current
    if (!tap || tap.path !== '/' + data.type + '/') return
    intent.current = null
    if (!tap.current()) return
    setRequested(true)
    openApp.current?.focus()
  }, [intent, data.type])
  const active = ['CHECKING', 'SYNCING', 'SETTLING', 'QUEUED', 'REQUESTED'].includes(data.label)
  const calendar = data.type === 'calendar'
  // After granting access the last sync failure can still say permission needed.
  const repair = data.permissionRequired || (!calendar && data.label === 'PERMISSION_NEEDED')
  const action = useCalendarOpen(calendar ? data : undefined, repair, busy, !!error, onOpen, onSync, onRepair)
  const last = data.lastSuccessAt ? new Date(data.lastSuccessAt) : null
  const lastSuccess = last && t('lastSuccess', { time: last.toLocaleString(locale, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) })
  // The header shows a sync in progress. The card keeps the last success, so nothing moves twice.
  const settled = last && (active || data.label === 'SYNCED' || data.label === 'MANUAL')
  const StatusIcon = settled ? CheckCircle2 : active ? RefreshCw : AlertCircle
  const interval = data.interval === -1 ? settings('manual')
    : data.interval % 3600 === 0 ? settings('hours', { count: data.interval / 3600 })
    : settings('minutes', { count: data.interval / 60 })
  const more = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    const button = more.current
    if (!button || typeof ResizeObserver === 'undefined') return
    const fill = () => {
      const row = button.parentElement?.querySelector('li')?.getBoundingClientRect()
      if (!row?.height) return
      const bottom = window.innerHeight
      if (button.getBoundingClientRect().top + row.height <= bottom) onMore()
    }
    const observer = new ResizeObserver(fill)
    observer.observe(button.parentElement!)
    window.addEventListener('resize', fill)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', fill)
    }
  }, [data, onMore])

  return (
    <section className="mx-auto max-w-xl space-y-6 py-2 text-[rgb(var(--foreground))] md:py-6">
      <div className="space-y-4 rounded-2xl border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-4 sm:p-5">
        <div role="status" aria-live={active ? 'off' : undefined} className="space-y-1">
          <p className={`flex items-center gap-2 ${settled ? 'text-sm' : 'font-medium'}`}>
            <StatusIcon aria-hidden className={`h-4 w-4 shrink-0 ${settled ? 'text-emerald-600 dark:text-emerald-400' : ''}`} />
            {settled ? lastSuccess : t(`status.${data.label}`)}
          </p>
          {last && !settled && <p className={muted}>{lastSuccess}</p>}
          {!data.master && data.label !== 'SYNC_PAUSED' && <p className={muted}>{t('status.SYNC_PAUSED')}</p>}
          {data.master && !data.automatic && data.interval > 0 && <p className={muted}>{settings('automaticSyncOff')}</p>}
        </div>
        <div className="flex items-center justify-between gap-2 [overflow-wrap:anywhere]">
          {data.provider && <button ref={openApp} type="button" className={button + ' text-balance bg-[rgb(var(--primary-strong))] text-white hover:bg-[rgb(var(--primary-strong-hover))]'}
            disabled={calendar ? action.disabled || (!repair && !last && !data.canSync) : busy}
            onClick={calendar ? action.onClick : onOpen}>{calendar ? action.label : t(`open.${data.type}`)}
            {(!calendar || (last && !repair)) && <ExternalLink aria-hidden size={16} className="shrink-0" />}</button>}
          <Link href={settingsHref} aria-label={`${settings('syncInterval')} ${interval} ${t('allTypes')}`}
            className="flex min-h-11 max-w-[46%] shrink-0 items-center gap-1 text-sm">
            <span>
              {interval}
              <span className="block text-xs text-[rgb(var(--muted))]">{t('allTypes')}</span>
            </span>
            <ChevronRight aria-hidden size={16} className="shrink-0" />
          </Link>
        </div>
        {repair && (!calendar || !data.provider) && <button type="button" className={secondary} disabled={busy} onClick={onRepair}>{t('permissions')}</button>}
        {requested && !data.provider && !error && <p role="status" className="text-sm">{t('noApp')}</p>}
        {error && <p role="alert" className="text-sm">{error}</p>}
      </div>
      {data.type === 'calendar' && <UpcomingHolidays />}
      <div className="px-1">
        <div className="mb-2 flex items-center justify-between gap-2">
          <h3 className="font-semibold">{t(`collections.${data.type}`)}{data.total !== null && <span className={muted}> · {data.total}</span>}</h3>
          <button ref={add} type="button" className={secondary} aria-expanded={adding} onClick={() => { if (!offer()) setAdding(true) }}><AddIcon aria-hidden size={16} className="shrink-0" />{t(`add.${data.type}`)}</button>
        </div>
        {adding && <NewCollectionForm placeholder={texts(nameLabels[data.type])} initialColor={PRESET_COLORS[(data.total ?? 0) % PRESET_COLORS.length]!}
          onCreate={(name, color) => createCollection(data.type, name, color)}
          onClose={restore => { setAdding(false); if (restore) add.current?.focus() }} />}
        {data.total === null ? <p className={muted}>{data.label === 'CHECKING' ? t('status.CHECKING') : t('loadFailed')}</p>
          : data.total === 0 ? <p className={muted}>{t('empty')}</p> : (
            <ul className="space-y-1">
              {data.collections.map((item, index) => (
                <li key={index} className="relative flex min-h-12 items-center gap-3 py-3 text-sm">
                  <Icon aria-hidden style={{ color: item.color }} size={17} className="shrink-0 text-[rgb(var(--muted))]" />
                  {/* The link covers its row, so the whole row opens the details. */}
                  <bdi className="flex-1 [overflow-wrap:anywhere]">{item.uid
                    ? <Link href={collectionHref({ type: data.type, uid: item.uid })} className="after:absolute after:inset-0 after:rounded-lg focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-[rgb(var(--focus-ring))]">{item.name || t('untitled')}</Link>
                    : item.name || t('untitled')}</bdi>
                  {item.itemCount !== undefined && <span className={muted + ' tabular-nums'}>{item.itemCount.toLocaleString(locale)}</span>}
                  {(item.removed || item.readOnly) && <span className={muted}>{item.removed ? t('removed') : t('readOnly')}</span>}
                  {item.uid && <ChevronRight aria-hidden size={16} className="shrink-0 text-[rgb(var(--muted))]" />}
                </li>
              ))}
            </ul>
          )}
        {data.total !== null && data.collections.length < data.total && <button ref={more} type="button" className="mx-auto flex min-h-11 items-center gap-1 text-sm text-[rgb(var(--primary-text))]" onClick={onMore}>{t('more')}<ChevronDown aria-hidden size={16} /></button>}
      </div>
    </section>
  )
}
