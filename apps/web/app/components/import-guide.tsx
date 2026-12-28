'use client'

import Link from 'next/link'
import { useEffect, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import { QRCodeSVG } from 'qrcode.react'
import { getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import type { GuideStatus } from '@/app/lib/import-guide'
import { recordImport } from '@/app/lib/onboarding-import'
import CalendarImport from './import/CalendarImport'
import ContactImport from './import/ContactImport'
import TaskImport from './import/TaskImport'

const android = 'https://docs.silentsuite.io/user-guide/apps/android'
const sources = ['google', 'apple', 'outlook', 'file'] as const
export type GuideStep = 'source' | 'android' | 'calendar' | 'contacts' | 'tasks' | 'apps'
const next = { calendar: 'contacts', contacts: 'tasks', tasks: 'apps' } as const
const choice = 'block w-full rounded-lg border border-[rgb(var(--border))] px-4 py-3 text-left hover:bg-[rgb(var(--background))]'
const action = 'min-h-11 rounded-lg bg-[rgb(var(--primary-strong))] px-4 py-2 font-medium text-white'
const link = 'inline-flex min-h-11 items-center text-[rgb(var(--primary-text))] underline'

export function ImportGuide({ initial, onExit }: { initial: GuideStep; onExit: (status: GuideStatus) => void }) {
  const t = useTranslations('ImportGuide')
  const [step, setStep] = useState(initial)
  const [source, setSource] = useState<typeof sources[number]>('file')
  const [saved, setSaved] = useState(false)
  const [epoch] = useState(getAccountEpoch)
  const title = useRef<HTMLHeadingElement>(null)
  useEffect(() => { title.current?.focus() }, [step, saved])

  function show(target: GuideStep) {
    setSaved(false)
    setStep(target)
  }

  const importing = step === 'calendar' || step === 'contacts' || step === 'tasks'
  const complete = (count: number) => {
    if (!importing || count <= 0 || !isCurrentAccountEpoch(epoch)) return
    recordImport(epoch, step, count)
    setSaved(true)
  }

  return (
    <section aria-labelledby="guide-title" className="mx-auto max-w-xl space-y-4 rounded-xl border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-4 text-sm text-[rgb(var(--foreground))] md:p-6">
      <div className="flex items-center justify-between gap-3">
        <span className="font-medium text-[rgb(var(--primary-text))]">{t('title')}</span>
        <button type="button" className="min-h-11 underline" onClick={() => onExit('pending')}>{t('later')}</button>
      </div>
      <h2 id="guide-title" ref={title} tabIndex={-1} className="text-xl font-semibold focus:outline-none">{t(step)}</h2>
      {step === 'source' && <>
        <p>{t('intro')}</p>
        <div className="space-y-2">
          <button type="button" className={choice} onClick={() => show('android')}>{t('phone')}</button>
          {sources.map(value => (
            <button type="button" key={value} className={choice} onClick={() => { setSource(value); show('calendar') }}>
              {t(value)}
            </button>
          ))}
        </div>
        <button type="button" className={link} onClick={() => show('apps')}>{t('empty')}</button>
      </>}
      {step === 'android' && <>
        <p>{t('scan')}</p>
        <a href={android} className="block text-center" target="_blank" rel="noopener noreferrer">
          <QRCodeSVG value={android} size={180} marginSize={4} className="mx-auto" aria-hidden="true" />
          <span className={link}>{t('install')}</span>
        </a>
        <button type="button" className={link} onClick={() => show('source')}>{t('back')}</button>
      </>}
      {importing && <>
        {saved ? (
          <div role="status" className="space-y-2">
            <p>{t(`saved.${step}`)}</p>
            {step === 'calendar' && <Link className={link} href="/calendar" onClick={() => onExit('pending')}>{t('view')}</Link>}
          </div>
        ) : <>
          <p>{step === 'tasks' ? t('taskHelp') : t(`${step}Help.${source}`)}</p>
          <p className="text-[rgb(var(--muted))]">{t('copy')}</p>
          {step === 'calendar' && <CalendarImport guided onImportComplete={complete} />}
          {step === 'contacts' && <ContactImport guided onImportComplete={complete} />}
          {step === 'tasks' && <TaskImport guided onImportComplete={complete} />}
        </>}
        <div className="flex flex-wrap items-center justify-between gap-3">
          {!saved && <button type="button" className={link} onClick={() => show('source')}>{t('back')}</button>}
          <button type="button" className={saved ? action : link} onClick={() => show(next[step])}>
            {saved ? t(`continue.${step}`) : t(`skip.${step}`)}
          </button>
        </div>
      </>}
      {step === 'apps' && <>
        <p>{t('appsHelp')}</p>
        <a className={choice} target="_blank" rel="noopener noreferrer" href={android}>{t('phoneApps')}</a>
        <a className={choice} target="_blank" rel="noopener noreferrer" href="https://docs.silentsuite.io/user-guide/apps/tasks-org">{t('taskApps')}</a>
        <a className={choice} target="_blank" rel="noopener noreferrer" href="https://docs.silentsuite.io/user-guide/apps/dav-bridge">
          <strong>{t('computer')}</strong><span className="mt-1 block">{t('bridge')}</span>
        </a>
        <button type="button" className={action} onClick={() => onExit('closed')}>{t('finish')}</button>
      </>}
    </section>
  )
}
