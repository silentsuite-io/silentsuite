'use client'

import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import { useEffect, useRef, useState } from 'react'
import { AlertCircle, CalendarDays, CheckCircle2, ChevronRight, ExternalLink, ListChecks, RefreshCw, Users } from 'lucide-react'
import { AndroidSettingsError, connectAndroidSettings, type AndroidSettingsResult } from '@/app/lib/android-settings-channel'

type Snapshot = AndroidSettingsResult<'readSystemSync'>
type Action = 'syncSystemType' | 'openSystemApp' | 'openIntegrationPermissions'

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
        if (active && action === 'syncSystemType') refresh()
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
    onOpen={() => controls.current?.run('openSystemApp')} onSync={() => controls.current?.run('syncSystemType')}
    onRepair={() => controls.current?.run('openIntegrationPermissions')} onMore={() => controls.current?.more()} />
}

const icons = { calendar: CalendarDays, contacts: Users, tasks: ListChecks }
const button = 'inline-flex min-h-11 items-center justify-center gap-2 rounded-lg px-4 py-2 text-sm font-medium disabled:opacity-60'
const secondary = button + ' border border-[rgb(var(--border))] hover:bg-[rgb(var(--background))]'
const muted = 'text-sm text-[rgb(var(--muted))]'

/** One read-only view for a type whose data is maintained by the device. */
export function SystemSyncPage({ data, busy, error, settingsHref, onOpen, onSync, onRepair, onMore }: {
  data: Snapshot; busy: boolean; error: string | null; settingsHref: string
  onOpen: () => void; onSync: () => void; onRepair: () => void; onMore: () => void
}) {
  const t = useTranslations('SystemSync')
  const settings = useTranslations('AndroidSettings')
  const locale = useLocale()
  const Icon = icons[data.type]
  const active = ['CHECKING', 'SYNCING', 'SETTLING', 'QUEUED', 'REQUESTED'].includes(data.label)
  const repair = data.permissionRequired || data.label === 'PERMISSION_NEEDED'
  const StatusIcon = active ? RefreshCw : data.label === 'SYNCED' ? CheckCircle2 : AlertCircle
  const interval = data.interval === -1 ? settings('manual')
    : data.interval % 3600 === 0 ? settings('hours', { count: data.interval / 3600 })
    : settings('minutes', { count: data.interval / 60 })
  const last = data.lastSuccessAt ? new Date(data.lastSuccessAt) : null

  return (
    <section className="mx-auto max-w-xl space-y-6 py-2 text-[rgb(var(--foreground))] md:py-6">
      <div className="space-y-4 rounded-2xl border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-4 sm:p-5">
        <h2 className="flex items-center gap-2 text-lg font-semibold">
          <Icon aria-hidden className="h-5 w-5 shrink-0" />{t(`title.${data.type}`)}
        </h2>
        <div role="status" className="space-y-1">
          <p className="flex items-center gap-2 font-medium">
            <StatusIcon aria-hidden className={`h-4 w-4 shrink-0 ${active ? 'motion-safe:animate-spin' : data.label === 'SYNCED' ? 'text-emerald-600 dark:text-emerald-400' : ''}`} />
            {t(`status.${data.label}`)}
          </p>
          {last && <p className={muted}>{t('lastSuccess', { time: last.toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' }) })}</p>}
          {!data.master && data.label !== 'SYNC_PAUSED' && <p className={muted}>{t('status.SYNC_PAUSED')}</p>}
          {data.master && !data.automatic && data.interval > 0 && <p className={muted}>{settings('automaticSyncOff')}</p>}
        </div>
        <div className="flex flex-wrap gap-2">
          {data.provider && <button type="button" className={button + ' bg-[rgb(var(--primary-strong))] text-white hover:bg-[rgb(var(--primary-strong-hover))]'}
            disabled={busy} onClick={onOpen}>{t(`open.${data.type}`)}<ExternalLink aria-hidden size={16} /></button>}
          {repair && <button type="button" className={secondary} disabled={busy} onClick={onRepair}>{t('permissions')}</button>}
          <button type="button" className={secondary} disabled={busy || !data.canSync || active} onClick={onSync}>
            <RefreshCw aria-hidden size={16} />{t('syncNow')}
          </button>
        </div>
        {error && <p role="alert" className="text-sm">{error}</p>}
        <Link href={settingsHref} className="flex min-h-11 items-center gap-2 border-t border-[rgb(var(--border))] pt-3 text-sm">
          <span className="flex-1">{settings('syncInterval')}<span className={muted + ' block'}>{t('allTypes')}</span></span>
          {interval}<ChevronRight aria-hidden size={16} />
        </Link>
      </div>
      <div className="px-1">
        <h3 className="mb-2 font-semibold">{t(`collections.${data.type}`)}{data.total !== null && <span className={muted}> · {data.total}</span>}</h3>
        {data.total === null ? <p className={muted}>{data.label === 'CHECKING' ? t('status.CHECKING') : t('loadFailed')}</p>
          : data.total === 0 ? <p className={muted}>{t('empty')}</p> : (
            <ul className="divide-y divide-[rgb(var(--border))]">
              {data.collections.map((item, index) => (
                <li key={index} className="flex min-h-12 items-center gap-3 py-3 text-sm">
                  <Icon aria-hidden size={17} className="shrink-0 text-[rgb(var(--muted))]" />
                  <bdi className="flex-1 [overflow-wrap:anywhere]">{item.name || t('untitled')}</bdi>
                  {(item.removed || item.readOnly) && <span className={muted}>{item.removed ? t('removed') : t('readOnly')}</span>}
                </li>
              ))}
            </ul>
          )}
        {data.total !== null && data.collections.length < data.total && <button type="button" className={secondary} onClick={onMore}>{t('more')}</button>}
      </div>
    </section>
  )
}
