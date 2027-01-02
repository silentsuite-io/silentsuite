'use client'

import { useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import { Check } from 'lucide-react'
import FirstCalendar, { primary } from '@/app/components/first-calendar'
import { calendarSyncComplete, useCalendarOpen } from '@/app/components/use-calendar-open'
import { useCalendarListStore } from '@/app/stores/use-calendar-list-store'
import { useAndroidOverlayBack } from '@/app/lib/use-android-overlay-back'
import { AndroidSettingsError, type AndroidAccountSettings, type AndroidSettingsClient } from '@/app/lib/android-settings-channel'
import { CollectionImport } from './android-import-guide'

type Props = {
  client: AndroidSettingsClient
  calendar: AndroidAccountSettings['integrations']['calendar']
  busy: boolean
  error: string
  sync: () => void
  repair: () => void
  enableApp: () => void
}

export function AndroidCalendarSetup({ close, repeat, ...props }: Props & { close: () => void; repeat: boolean }) {
  const calendars = useCalendarListStore(s => s.calendars)
  const eligible = calendars.filter(c => c.accessLevel === 1 && (!c.birthdayMarker || c.birthdayMarker === 'none'))
  const [selected, select] = useState<string>()
  const [initial] = useState(() => repeat && eligible.length === 1 ? eligible[0]?.id : undefined)
  const t = useTranslations('FirstCalendar')
  const guide = useTranslations('ImportGuide')
  useAndroidOverlayBack(true, close)
  function pick(done: (id: string) => void) {
    return eligible.map(c => <button key={c.id} className={primary} onClick={() => done(c.id)}>{c.name}</button>)
  }
  if (repeat && !initial && !selected && eligible.length) return <div className="space-y-3">
    {pick(select)}
    <button className={primary} onClick={close}>{guide('close')}</button>
  </div>
  const destination = eligible.find(c => c.id === selected)
  return <FirstCalendar initialId={initial ?? (repeat ? selected : undefined)} close={close}
    renderImport={props.calendar.mode !== 'androidOnly' ? undefined : done => destination ?
      <CollectionImport client={props.client} destination={{ type: 'calendar', uid: destination.id, name: destination.name, writable: true }}
        close={() => select(undefined)} onImported={() => done(destination.id)} /> :
      eligible.length ? pick(select) : <button className={primary} onClick={props.sync}>{t('waiting')}</button>}
    renderReady={(id, add) => <CalendarCheck key={id} {...props} id={id} add={add} />} />
}

function CalendarCheck({ client, calendar, busy, error, sync, repair, enableApp, id, add }: Props & { id: string; add: () => void }) {
  const t = useTranslations('FirstCalendar')
  const system = useTranslations('SystemSync')
  const item = useCalendarListStore(s => s.calendars.find(c => c.id === id))
  const [token] = useState(() => crypto.randomUUID())
  const [phoneName, setPhoneName] = useState<string>()
  // A Free rename keeps the same UID. Check what the phone actually lists.
  const expectedName = item?.name.slice(0, 240).replace(/[\uD800-\uDBFF]$/, '')
  const ready = phoneName !== undefined && phoneName === expectedName
  const [opened, setOpened] = useState(false)
  const [returned, setReturned] = useState(false)
  const settings = useTranslations('AndroidSettings')
  const [launchError, setLaunchError] = useState<'missing' | 'retry'>()
  const [title, setTitle] = useState<string>()
  const fixing = calendar.availability === 'permissionRequired'
  const active = calendar.mode !== 'webOnly' && calendar.availability === 'ready'
  // Calendar rows exist before the first download has populated them.
  const settled = calendarSyncComplete(calendar.status)
  useEffect(() => {
    if (!settled || !active || title !== undefined) return
    let stopped = false
    let pending = false
    async function read(event?: Event) {
      if (pending || document.hidden) return
      pending = true
      try {
        const result = await client.request({ operation: 'readFirstCalendarEvent', args: { uid: id, token } })
        if (stopped) return
        setPhoneName(result.ready ? result.name : undefined)
        if (opened && result.ready && result.name === expectedName) {
          if (result.title !== undefined) setTitle(result.title)
          else if (event) setReturned(true)
        }
      } catch {
        if (!stopped) setPhoneName(undefined)
      } finally { pending = false }
    }
    void read()
    const timer = setInterval(read, 3000)
    window.addEventListener('focus', read)
    document.addEventListener('visibilitychange', read)
    return () => {
      stopped = true
      clearInterval(timer)
      window.removeEventListener('focus', read)
      document.removeEventListener('visibilitychange', read)
    }
  }, [client, id, token, active, settled, opened, title, expectedName])
  const action = useCalendarOpen(calendar.status, fixing, busy, !!error, () => {
    if (!active || !ready) return
    setReturned(false)
    setLaunchError(undefined)
    void client.request({ operation: 'openSystemApp', args: { type: 'calendar' } }).then(
      () => setOpened(true),
      failure => setLaunchError(failure instanceof AndroidSettingsError && failure.code === 'unavailable' ? 'missing' : 'retry'),
    )
  }, sync, repair, ready)
  const canOpen = settled && ready
  const name = item?.name || system('untitled')
  return <>
    <p className="flex items-center gap-2"><span className="size-4 rounded-full" style={{ backgroundColor: item?.color }} />
      <bdi>{name}</bdi> · SilentSuite</p>
    {calendar.mode === 'webOnly' || launchError === 'missing' || calendar.availability === 'unavailable' ? <>
      {calendar.mode !== 'webOnly' && <p>{system('noApp')}</p>}
      {calendar.mode === 'androidOnly' ? <button className={primary} disabled={busy} onClick={enableApp}>{t('inApp')}</button>
        : <button className={primary} onClick={add}>{t('add')}</button>}
    </> : title !== undefined ? <p role="status" className="flex items-center gap-2"><Check aria-hidden />{title || system('untitled')}</p> : <>
      <button className={primary} disabled={action.disabled || (!fixing && (!active || action.syncing))}
        onClick={!fixing && !canOpen && !!calendar.status?.lastSuccessAt ? sync : action.onClick}>
        {fixing ? action.label : canOpen ? t('open') : system('syncNow')}
      </button>
      {canOpen && <p>{t('pick', { name })}</p>}
      <p role="status">{t('waiting')}</p>
      {opened && canOpen && <p>{t('hint', { name })}</p>}
      {returned && canOpen && <p>{t('noPlus')}</p>}
    </>}
    {launchError === 'retry' && <p role="alert">{settings('changeFailed')}</p>}
    {error && <p role="alert">{error}</p>}
  </>
}
