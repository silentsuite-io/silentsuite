'use client'

import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import { useEffect, useRef, useState } from 'react'
import { AlertCircle, CalendarDays, CheckCircle2, ChevronDown, ChevronRight, ExternalLink, ListChecks, Plus, RefreshCw, Users } from 'lucide-react'
import { AndroidSettingsError, connectAndroidSettings, type AndroidSettingsResult } from '@/app/lib/android-settings-channel'

type Snapshot = AndroidSettingsResult<'readSystemSync'>
type Action = 'openSystemApp' | 'openIntegrationPermissions' | 'createCollection'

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
    onOpen={() => controls.current?.run('openSystemApp')} onAdd={() => controls.current?.run('createCollection')}
    onRepair={() => controls.current?.run('openIntegrationPermissions')} onMore={() => controls.current?.more()} />
}

const icons = { calendar: CalendarDays, contacts: Users, tasks: ListChecks }
const button = 'inline-flex min-h-12 items-center justify-center gap-2 rounded-xl px-4 py-2 text-sm font-medium transition-colors motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--focus-ring))] disabled:opacity-60'
const secondary = button + ' border border-[rgb(var(--border))] hover:bg-[rgb(var(--background))]'
const muted = 'text-sm text-[rgb(var(--muted))]'

/** One read-only view for a type whose data is maintained by the device. */
export function SystemSyncPage({ data, busy, error, settingsHref, onOpen, onAdd, onRepair, onMore }: {
  data: Snapshot; busy: boolean; error: string | null; settingsHref: string
  onOpen: () => void; onAdd: () => void; onRepair: () => void; onMore: () => void
}) {
  const t = useTranslations('SystemSync')
  const settings = useTranslations('AndroidSettings')
  const locale = useLocale()
  const Icon = icons[data.type]
  const active = ['CHECKING', 'SYNCING', 'SETTLING', 'QUEUED', 'REQUESTED'].includes(data.label)
  const repair = data.permissionRequired || data.label === 'PERMISSION_NEEDED'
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
    <section className="mx-auto w-full max-w-xl space-y-6 px-4 py-3 text-[rgb(var(--foreground))] md:py-6 lg:grid lg:max-w-5xl lg:grid-cols-[minmax(280px,380px)_minmax(0,1fr)] lg:items-start lg:gap-6 lg:space-y-0">
      <div className="space-y-3 rounded-2xl border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-4">
        <div role="status" aria-live={active ? 'off' : undefined} className="space-y-1">
          <p className={`flex items-center gap-2 ${settled ? 'text-sm' : 'font-medium'}`}>
            <StatusIcon aria-hidden className={`h-4 w-4 shrink-0 ${settled ? 'text-emerald-600 dark:text-emerald-400' : ''}`} />
            {settled ? lastSuccess : t(`status.${data.label}`)}
          </p>
          {last && !settled && <p className={muted}>{lastSuccess}</p>}
          {!data.master && data.label !== 'SYNC_PAUSED' && <p className={muted}>{t('status.SYNC_PAUSED')}</p>}
          {data.master && !data.automatic && data.interval > 0 && <p className={muted}>{settings('automaticSyncOff')}</p>}
        </div>
        {data.provider && (
          <button type="button" className={button + ' w-full text-balance bg-[rgb(var(--primary-strong))] text-white hover:bg-[rgb(var(--primary-strong-hover))]'}
            disabled={busy} onClick={onOpen}>{t(`open.${data.type}`)}<ExternalLink aria-hidden size={16} className="shrink-0" /></button>
        )}
        <Link href={settingsHref} aria-label={`${settings('syncInterval')} ${interval} ${t('allTypes')}`}
          className="flex min-h-12 w-full items-center justify-between gap-2 rounded-xl border-t border-[rgb(var(--border))] px-1 pt-3 text-sm transition-colors motion-reduce:transition-none hover:bg-[rgb(var(--background))]/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--focus-ring))]">
          <span className="min-w-0">
            <span className="block font-medium text-[rgb(var(--foreground))]">{interval}</span>
            <span className="block text-xs text-[rgb(var(--muted))]">{t('allTypes')}</span>
          </span>
          <ChevronRight aria-hidden size={16} className="shrink-0 text-[rgb(var(--muted))]" />
        </Link>
        {repair && <button type="button" className={secondary + ' w-full'} disabled={busy} onClick={onRepair}>{t('permissions')}</button>}
        {error && <p role="alert" className="text-sm">{error}</p>}
      </div>
      <div className="min-w-0 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-base font-semibold">{t(`collections.${data.type}`)}{data.total !== null && <span className={muted}> · {data.total}</span>}</h3>
          <button type="button" className={secondary} disabled={busy} onClick={onAdd}><Plus aria-hidden size={16} className="shrink-0" />{t(`add.${data.type}`)}</button>
        </div>
        {data.total === null ? <p className={muted}>{data.label === 'CHECKING' ? t('status.CHECKING') : t('loadFailed')}</p>
          : data.total === 0 ? <p className={muted}>{t('empty')}</p> : (
            <ul className="divide-y divide-[rgb(var(--border))] overflow-hidden rounded-2xl border border-[rgb(var(--border))] bg-[rgb(var(--surface))]">
              {data.collections.map((item, index) => (
                <li key={index} className="flex min-h-14 items-center gap-3 px-4 py-3 text-sm">
                  <span className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-[rgb(var(--background))]/60">
                    <Icon aria-hidden style={{ color: item.color }} size={18} className="shrink-0 text-[rgb(var(--muted))]" />
                  </span>
                  <bdi className="flex-1 font-medium [overflow-wrap:anywhere]">{item.name || t('untitled')}</bdi>
                  {item.itemCount !== undefined && <span className={muted + ' tabular-nums'}>{item.itemCount.toLocaleString(locale)}</span>}
                  {(item.removed || item.readOnly) && <span className={muted}>{item.removed ? t('removed') : t('readOnly')}</span>}
                </li>
              ))}
            </ul>
          )}
        {data.total !== null && data.collections.length < data.total && <button ref={more} type="button" className="mx-auto flex min-h-12 items-center gap-1 rounded-xl px-4 text-sm font-medium text-[rgb(var(--primary-text))] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--focus-ring))]" onClick={onMore}>{t('more')}<ChevronDown aria-hidden size={16} /></button>}
      </div>
    </section>
  )
}
