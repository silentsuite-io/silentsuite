'use client'

import { lazy, useState } from 'react'
import { useTranslations } from 'next-intl'
import { QRCodeSVG } from 'qrcode.react'
import { ArrowLeft, CalendarDays, CalendarPlus, Check, ChevronRight, FileUp, Monitor, Smartphone, X } from 'lucide-react'
import { useCalendarStore } from '@/app/stores/use-calendar-store'
import { useCalendarListStore } from '@/app/stores/use-calendar-list-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { isDesktopBundle } from '@/app/lib/desktop-bundle'
import { getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import { recordImport } from '@/app/lib/onboarding-import'
import { NewCollectionForm } from './NewCollectionForm'
import CalendarImport from './import/CalendarImport'

const EventDialog = lazy(() => import('@/app/(app)/calendar/components/EventDialog').then(m => ({ default: m.EventDialog })))
const sources = ['google', 'apple', 'outlook', 'other', 'ics'] as const
type Source = typeof sources[number]
type Step = 'device' | 'phone' | 'sources' | 'create' | 'ready' | Source
const logos = { google: 'google.svg', apple: 'apple-calendar.png', outlook: 'outlook.svg' }
const row = 'flex min-h-12 w-full items-center gap-3 rounded-xl border border-[rgb(var(--border))] bg-[rgb(var(--background))] px-4 py-3 text-left font-medium hover:border-[rgb(var(--primary-text))]'
const primary = 'flex min-h-12 w-full items-center justify-center gap-2 rounded-xl bg-[rgb(var(--primary-strong))] px-3 py-3 font-semibold text-white'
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
  const [before] = useState(() => new Set(useCalendarStore.getState().events.map(e => e.id)))
  const calendars = useCalendarListStore(s => s.calendars)
  const arrived = useCalendarStore(s => s.events.find(e => !before.has(e.id)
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

export default function FirstCalendar({ close, fromDesktop = false }: { close: () => void; fromDesktop?: boolean }) {
  const t = useTranslations('FirstCalendar')
  const guide = useTranslations('ImportGuide')
  const list = useTranslations('CalendarViewsCalendarList')
  const [epoch] = useState(getAccountEpoch)
  const [sourcesFirst] = useState(() => fromDesktop || isDesktopBundle || /Android|iPhone|iPad|iPod/.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1))
  const [step, setStep] = useState<Step>(sourcesFirst ? 'sources' : 'device')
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
      <h2 id="guide-title" className="flex-1 text-xl font-semibold">{title}</h2>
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
        const id = await createCollection('calendar', name, color)
        if (id && isCurrentAccountEpoch(epoch)) {
          useCalendarListStore.getState().setDefaultCalendar(id)
          setStep('ready')
        }
        return id
      }} onClose={() => setStep(current => current === 'create' ? 'sources' : current)} />}
    {source && <>
      <p>{source === 'google' ? t('google') : guide('copy')}</p>
      <p>{guide(`calendarHelp.${source === 'other' || source === 'ics' ? 'file' : source}`)}</p>
      <CalendarImport guided source="file" onImportComplete={count => {
        if (count > 0 && isCurrentAccountEpoch(epoch)) {
          recordImport(epoch, 'calendar', count)
          setStep('ready')
        }
      }} />
    </>}
    {step === 'ready' && <button type="button" className={primary} onClick={() => setEditing(true)}><CalendarPlus size={19} aria-hidden />{t('add')}</button>}
  </section>
}
