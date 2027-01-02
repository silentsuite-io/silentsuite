'use client'

import { lazy, useEffect, useRef, useState, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import { QRCodeSVG } from 'qrcode.react'
import { ArrowLeft, CalendarDays, CalendarPlus, Check, ChevronRight, FileUp, Monitor, Smartphone, X } from 'lucide-react'
import { useCalendarStore } from '@/app/stores/use-calendar-store'
import { useCalendarListStore } from '@/app/stores/use-calendar-list-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { androidDomainVisible } from '@/app/lib/android-presentation'
import { isDesktopBundle } from '@/app/lib/desktop-bundle'
import { getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import { recordImport } from '@/app/lib/onboarding-import'
import { NewCollectionForm } from './NewCollectionForm'
import CalendarImport, { guideDestination } from './import/CalendarImport'

const EventDialog = lazy(() => import('@/app/(app)/calendar/components/EventDialog').then(m => ({ default: m.EventDialog })))
const sources = ['google', 'apple', 'outlook', 'other', 'ics'] as const
type Source = typeof sources[number]
type Step = 'device' | 'phone' | 'sources' | 'create' | 'ready' | Source
const logos = { google: 'google.svg', apple: 'apple-calendar.png', outlook: 'outlook.svg' }
const row = 'flex min-h-12 w-full items-center gap-3 rounded-xl border border-[rgb(var(--border))] bg-[rgb(var(--background))] px-4 py-3 text-left font-medium hover:border-[rgb(var(--primary-text))]'
export const primary = 'flex min-h-12 w-full items-center justify-center gap-2 rounded-xl bg-[rgb(var(--primary-strong))] px-3 py-3 font-semibold text-white'
const android = 'https://docs.silentsuite.io/user-guide/apps/android'

export function CalendarSources({ choose, create }: { choose: (source: Source) => void; create: () => void }) {
  const t = useTranslations('FirstCalendar')
  const guide = useTranslations('ImportGuide')
  return <>
    <div className="space-y-2">{sources.map(source =>
      <button key={source} type="button" className={row} onClick={() => choose(source)}>
        {source === 'ics' ? <FileUp size={22} aria-hidden /> : source === 'other' ? <CalendarDays size={22} aria-hidden /> :
          <span aria-hidden className="size-6 shrink-0 rounded-md bg-white bg-[length:20px] bg-center bg-no-repeat"
            style={{ backgroundImage: 'url(/calendar-sources/' + logos[source] + ')' }} />}
        {source === 'other' || source === 'ics' ? t(source) : guide(source)}
        <ChevronRight className="ml-auto" size={17} aria-hidden />
      </button>)}</div>
    <button type="button" className={primary} onClick={create}><CalendarPlus size={19} aria-hidden />{t('create')}</button>
  </>
}

function PhoneSetup() {
  const t = useTranslations('FirstCalendar')
  const [before] = useState(() => new Set([
    ...useEtebaseStore.getState().itemCollectionMap.keys(), ...useCalendarStore.getState().events.map(e => e.id),
  ]))
  const calendars = useCalendarListStore(s => s.calendars)
  const synced = useEtebaseStore(s => s.itemCollectionMap)
  const arrived = useCalendarStore(s => s.events.find(e => !before.has(e.id) && synced.get(e.id) === e.calendarId
    && calendars.some(c => c.id === e.calendarId && c.accessLevel === 1 && (!c.birthdayMarker || c.birthdayMarker === 'none'))))
  return <>
    <p>{t('scan')}</p>
    <a className="block" href={android} target="_blank" rel="noopener noreferrer" aria-label={t('phone')}>
      <QRCodeSVG value={android} size={180} marginSize={4} className="mx-auto" />
    </a>
    <div className="flex justify-center gap-5 text-[rgb(var(--primary-text))]">
      <a href="https://play.google.com/store/apps/details?id=io.silentsuite.android" target="_blank" rel="noopener noreferrer">Google Play</a>
      <a href="https://f-droid.org/packages/io.silentsuite.android" target="_blank" rel="noopener noreferrer">F-Droid</a>
    </div>
    <p role="status" className="flex items-center gap-2">{arrived ? <><Check aria-hidden size={18} />{arrived.title}</> : t('waiting')}</p>
  </>
}

type Props = {
  close: () => void
  fromDesktop?: boolean
  initialId?: string
  renderReady?: (id: string, add: () => void) => ReactNode
  renderImport?: (done: (id: string) => void) => ReactNode
}

export default function FirstCalendar({ close, fromDesktop = false, initialId, renderReady, renderImport }: Props) {
  const t = useTranslations('FirstCalendar')
  const guide = useTranslations('ImportGuide')
  const list = useTranslations('CalendarViewsCalendarList')
  const [epoch] = useState(getAccountEpoch)
  const [sourcesFirst] = useState(() => !!renderReady || fromDesktop || isDesktopBundle || /Android|iPhone|iPad|iPod/.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1))
  const [step, setStep] = useState<Step>(initialId ? 'ready' : sourcesFirst ? 'sources' : 'device')
  const [target, setTarget] = useState(initialId)
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    if (step !== 'create') heading.current?.focus()
  }, [step])
  function ready(id: string) {
    if (!isCurrentAccountEpoch(epoch)) return
    setTarget(id)
    setStep('ready')
  }
  function add() {
    if (!target || !isCurrentAccountEpoch(epoch)) return
    useCalendarListStore.getState().setDefaultCalendar(target)
    setEditing(true)
  }
  const [editing, setEditing] = useState(false)
  const createCollection = useEtebaseStore(s => s.createCollection)
  const back = step === 'device' || step === 'ready' || (sourcesFirst && step === 'sources') ? null
    : step === 'phone' || step === 'sources' ? 'device' : 'sources'
  const source = sources.find(name => name === step)
  const title = source ? source === 'other' || source === 'ics' ? t(source) : guide(source)
    : step === 'create' || step === 'phone' || step === 'ready' ? t(step) : t('title')
  if (editing) return <EventDialog mode="create" onClose={close} />
  return <section aria-labelledby="guide-title" className="mx-auto max-w-lg space-y-4 rounded-2xl border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-5 text-sm md:p-8">
    <div className="flex items-center gap-2">
      {back && <button type="button" className="grid size-11 place-items-center" aria-label={guide('back')} onClick={() => setStep(back)}><ArrowLeft size={18} /></button>}
      <h2 ref={heading} tabIndex={-1} id="guide-title" className="flex-1 text-xl font-semibold">{title}</h2>
      <button type="button" className="grid size-11 place-items-center" aria-label={guide('close')} onClick={close}><X size={18} /></button>
    </div>
    {step === 'device' && <>
      <button type="button" className={row} onClick={() => setStep('phone')}><Smartphone size={20} aria-hidden />{t('phone')}</button>
      <button type="button" className={row} onClick={() => setStep('sources')}><Monitor size={20} aria-hidden />{t('computer')}</button>
    </>}
    {step === 'phone' && <PhoneSetup />}
    {step === 'sources' && <CalendarSources choose={setStep} create={() => setStep('create')} />}
    {step === 'create' && <NewCollectionForm placeholder={list('namePlaceholder')} initialColor="#10b981"
      onCreate={async (name, color) => {
        const store = useEtebaseStore.getState()
        const free = guideDestination()
        const calendar = useCalendarListStore.getState().calendars.find(c => c.id === free)
        // Free already has its one calendar. Only name the untouched signup default.
        let reuse = !!free && !!calendar && ['Personal Calendar', 'My Calendar'].includes(calendar.name)
          && calendar.birthdayMarker === 'none' && !Array.from(store.itemCollectionMap.values()).includes(free)
          && !useCalendarStore.getState().events.some(e => e.calendarId === free)
        if (free && reuse && !androidDomainVisible('calendar')) {
          // Android-only events are deliberately absent from the web store.
          const collection = store.collections.calendar.find(c => c.uid === free && c.accessLevel === 1)
          if (!collection || !store.account) return null
          const core = await import('@silentsuite/core')
          const page = await core.listItems(store.account, collection, null).catch(() => null)
          if (!isCurrentAccountEpoch(epoch) || guideDestination() !== free) return null
          reuse = !!page?.done && !page.items.length
        } else reuse = reuse && store.domainLoadState.calendar === 'loaded'
        const id = free && reuse ? await store.updateCollectionMeta('calendar', free, { name, color }) ? free : null
          : await createCollection('calendar', name, color)
        if (id) ready(id)
        return id
      }} onClose={() => setStep(current => current === 'create' ? 'sources' : current)} />}
    {source && <>
      <p>{source === 'google' ? t('google') : guide('copy')}</p>
      <p>{guide(`calendarHelp.${source === 'other' || source === 'ics' ? 'file' : source}`)}</p>
      {renderImport ? renderImport(ready) : <CalendarImport guided source="file" onDestination={ready} onImportComplete={count => {
        if (count > 0 && isCurrentAccountEpoch(epoch)) {
          recordImport(epoch, 'calendar', count)
        }
      }} />}
    </>}
    {step === 'ready' && target && (renderReady ? renderReady(target, add) : <button type="button" className={primary} onClick={add}><CalendarPlus size={19} aria-hidden />{t('add')}</button>)}
  </section>
}
