'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import type { AndroidSettingsClient, AndroidSettingsResult } from '@/app/lib/android-settings-channel'
import { useAndroidOverlayBack } from '@/app/lib/use-android-overlay-back'
import { Group, Row } from './rows'

type Domain = 'calendar' | 'contacts'
type Step = Domain | 'tasks' | 'apps' | 'computer'
type Status = AndroidSettingsResult<'readGuideStatus'>
type Page = AndroidSettingsResult<'reviewGuide'>
type Review = Extract<Page, { id: string }>
type Props = { client: AndroidSettingsClient; autoStart: boolean }
const docs = 'https://docs.silentsuite.io/user-guide/'
const steps: Step[] = ['calendar', 'contacts', 'tasks', 'apps', 'computer']

export function AndroidImportGuide({ client, autoStart }: Props) {
  const t = useTranslations('AndroidImportGuide')
  const [open, setOpen] = useState(autoStart)
  const [step, setStep] = useState<Step>()
  const [done, setDone] = useState<Step[]>([])
  const [dismissed] = useState(() => new Set<string>())
  function complete() {
    if (!step) return
    const next = [...done, step]
    setDone(next)
    setStep(undefined)
    if (steps.every(item => next.includes(item))) setOpen(false)
  }
  if (!open) return <Group><Row label={t('title')} onClick={() => setOpen(true)} /></Group>

  const later = () => { setOpen(false); setStep(undefined) }
  const back = () => setStep(undefined)
  return (
    <Group label={t(step ?? 'title')}>
      {!step ? (
        <>
          <Row label={t('intro')} />
          {steps.map(item => <Row key={item} label={done.includes(item) ? t('checked', { label: t(item) }) : t(item)}
            onClick={() => setStep(item)} />)}
          <Row label={t('later')} onClick={later} />
        </>
      ) : step === 'calendar' || step === 'contacts' ? (
        <PhoneImport key={step} type={step} client={client} dismissed={dismissed}
          back={back} later={later} complete={complete} />
      ) : (
        <>
          {step === 'tasks' && <>
            <Row label={t('task_help')} />
            <Row label={t('files')} href={docs + 'tasks#import'} />
          </>}
          {step === 'apps' && <>
            <Row label={t('app_help')} />
            <Row label={t('android')} href={docs + 'apps/android'} />
            <Row label={t('tasks_org')} href={docs + 'apps/tasks-org'} />
          </>}
          {step === 'computer' && <>
            <Row label={t('bridge_help')} />
            <Row label={t('bridge')} href={docs + 'apps/dav-bridge'} />
          </>}
          <Row label={t('done')} onClick={complete} />
          <Row label={t('list')} onClick={back} />
          <Row label={t('later')} onClick={later} />
        </>
      )}
    </Group>
  )
}

type View = Page | Status | { state: 'loading' | 'error' | 'source' }

export function CollectionImport({ client, destination, close }: {
  client: AndroidSettingsClient
  destination: AndroidSettingsResult<'readTransfers'>['collections'][number]
  close: () => void
}) {
  const t = useTranslations('AndroidTransfers')
  const [dismissed] = useState(() => new Set<string>())
  return <Group label={t('import')}>
    <Row label={destination.name.trim() || t('unnamed')} />
    <PhoneImport client={client} type={destination.type} uid={destination.uid} dismissed={dismissed}
      back={close} later={close} complete={close} />
  </Group>
}

function PhoneImport({ client, type, uid, dismissed, back, later, complete }: {
  client: AndroidSettingsClient; type: Domain | 'tasks'; uid?: string; dismissed: Set<string>
  back: () => void; later: () => void; complete: () => void
}) {
  const t = useTranslations('AndroidImportGuide')
  const transfers = useTranslations('AndroidTransfers')
  const [offset, setOffset] = useState(0)
  const [view, setView] = useState<View>({ state: 'loading' })
  const revision = useRef(0)
  const active = useRef('')
  const copying = useRef(false)
  const poll = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  // A lost write reply must only trigger a status read, never another write.
  const refresh = useCallback(async function read(action?: () => Promise<Status>, retry = false): Promise<void> {
    const current = ++revision.current
    if (action) copying.current = true
    clearTimeout(poll.current)
    try {
      const status = await (action ? action() : client.request({ operation: 'readGuideStatus', args: { type, uid } }))
      if (current !== revision.current) return
      if (status.state === 'running' || status.state === 'choice') {
        active.current = status.id
        copying.current = true
        setView(status)
        if (status.state === 'running') poll.current = setTimeout(() => void read(), 1000)
        return
      }
      const stopped = copying.current
      copying.current = false
      active.current = ''
      if ((status.state === 'finished' || status.state === 'nothing') && !dismissed.has(status.id)) {
        setView(status)
        return
      }
      if (!retry && (status.state === 'interrupted' || (stopped && status.state === 'idle'))) {
        setView({ state: 'interrupted' })
        return
      }
      if (uid) return setView({ state: 'source' })
      let review: Review | undefined
      for (let offset = 0; ; offset += 6) {
        const page: Page = await client.request({ operation: 'reviewGuide', args: { type, offset, id: review?.id ?? '' } })
        if (current !== revision.current) return
        if ('reason' in page) return setView(page)
        if (!review) review = { ...page, sources: [...page.sources], targets: [...page.targets] }
        else {
          if (review.id !== page.id) throw new Error()
          review.sources.push(...page.sources)
          review.targets.push(...page.targets)
        }
        active.current = review.id
        if (review.sources.length > 512 || review.targets.length > 512 || (page.more && offset >= 510)) {
          return setView({ reason: 'overflow' })
        }
        if (!page.more) return setView(review)
      }
    } catch {
      if (current !== revision.current) return
      if (action) return read()
      setView({ state: 'error' })
    }
  }, [client, type, uid, dismissed])

  const invalidate = useCallback(() => {
    revision.current++
    clearTimeout(poll.current)
  }, [])

  useEffect(() => {
    const resume = () => { setView({ state: 'loading' }); void refresh() }
    resume()
    window.addEventListener('focus', resume)
    return () => {
      invalidate()
      window.removeEventListener('focus', resume)
    }
  }, [refresh, invalidate])

  function cancelOrDismiss(id: string) {
    void client.request({ operation: 'decideGuide', args: { type, uid, id, choice: 'cancel' } }).catch(() => {})
  }

  function leave(exit: () => void) {
    invalidate()
    if (active.current) cancelOrDismiss(active.current)
    else if (uid && 'state' in view && (view.state === 'finished' || view.state === 'nothing')) cancelOrDismiss(view.id)
    exit()
  }

  useAndroidOverlayBack(!!uid, () => leave(back))

  function retry() {
    if ('state' in view && (view.state === 'finished' || view.state === 'nothing')) {
      dismissed.add(view.id)
      if (uid) cancelOrDismiss(view.id)
    }
    setView({ state: 'loading' })
    void refresh(undefined, true)
  }

  function start(id: string, sources: string, target: number) {
    if (copying.current) return
    setView({ state: 'loading' })
    void refresh(() => client.request({ operation: 'startGuide', args: { type, uid, id, sources, target } }))
  }

  async function reviewCollection(file: boolean, id = '', next = 0) {
    if (!uid) return
    const current = ++revision.current
    setView({ state: 'loading' })
    try {
      const page = await client.request({ operation: 'importCollection', args: { type, uid, file, id, offset: next } })
      if (current !== revision.current) return
      if ('reason' in page) return setView(page)
      if (id && id !== page.id) throw new Error()
      active.current = page.id
      if (file) return start(page.id, 'file', 0)
      setOffset(next)
      setView(page)
    } catch {
      if (current === revision.current) setView({ state: 'error' })
    }
  }

  function content() {
    if ('reason' in view) return <>
      <Row label={uid && view.reason === 'unavailable' ? transfers('unavailable') : t(view.reason)} />
      {(view.reason === 'permission' || view.reason === 'appOnly' || view.reason === 'sync') &&
        <Row label={t('settings')} href="/settings/android/#system-sync" />}
      {!uid && <Row label={t(type === 'calendar' ? 'calendar_file' : 'contacts_file')} />}
      <Row label={t('retry')} onClick={retry} />
    </>
    if ('sources' in view) {
      if (!uid && type !== 'tasks') return <Picker review={view} type={type}
        start={(sources, target) => start(view.id, sources, target)} />
      return <>
        <Row label={t('copy')} />
        {view.phoneOnly > 0 && <Row label={t('phoneOnly', { count: view.phoneOnly })} />}
        {!view.sources.length && <>
          <Row label={transfers('empty')} />
          <Row label={transfers('file', { format: type === 'contacts' ? 'VCF' : 'ICS' })}
            onClick={() => void reviewCollection(true)} />
        </>}
        {view.sources.map((item, index) => <Row key={index} label={item.label}
          onClick={() => start(view.id, String(offset + index), 0)} />)}
        {offset > 0 && <Row label={transfers('previous')} onClick={() => void reviewCollection(false,
          offset === 6 ? '' : view.id, offset - 6)} />}
        {view.more && <Row label={transfers('next')} onClick={() => void reviewCollection(false, view.id, offset + 6)} />}
      </>
    }
    switch (view.state) {
      case 'source': return <>
        <Row label={transfers('file', { format: type === 'contacts' ? 'VCF' : 'ICS' })}
          onClick={() => void reviewCollection(true)} />
        {type !== 'tasks' && <Row label={transfers('device')} onClick={() => void reviewCollection(false)} />}
      </>
      case 'loading': return <Row label={t('loading')} />
      case 'running': return <div role="status"><Row label={view.total
        ? t('progress', { done: view.done, total: view.total }) : t('loading')} /></div>
      case 'choice': return <>
        <Row label={t('duplicates')} />
        {(['skip', 'copy', 'update'] as const).map(choice =>
          <Row key={choice} label={t(choice === 'copy' ? 'copies' : choice)} onClick={() => {
            setView({ state: 'loading' })
            void refresh(() => client.request({ operation: 'decideGuide', args: { type, uid, id: view.id, choice } }))
          }} />)}
      </>
      case 'nothing': return <>
        <div role="alert"><Row label={transfers(view.problem)} /></div>
        <Row label={t('retry')} onClick={retry} />
      </>
      case 'finished': return <>
        <div role="status"><Row label={t('counts', { total: view.total, added: view.added, updated: view.updated,
          skipped: Math.max(0, view.total - view.added - view.updated - view.failed), failed: view.failed })} /></div>
        {view.ambiguous && <Row label={t('ambiguous')} />}
        {view.added + view.updated > 0 && <Row label={t('verify')} />}
        {view.failed > 0 && <Row label={t('failedRows')} />}
        <Row label={t('another')} onClick={retry} />
        {!uid && !view.failed && view.total > 0 && <Row label={t('done')} onClick={() => { dismissed.add(view.id); complete() }} />}
      </>
      default: return <>
        <Row label={view.state === 'interrupted' ? t('interrupted') : uid ? transfers('unavailable') : t('unavailable')} />
        <Row label={t('retry')} onClick={retry} />
      </>
    }
  }

  return <>
    {content()}
    <Row label={uid ? transfers('back') : t('list')} onClick={() => leave(back)} />
    {!uid && <Row label={t('later')} onClick={() => leave(later)} />}
  </>
}

function Picker({ review, type, start }: {
  review: Review; type: Domain; start: (sources: string, target: number) => void
}) {
  const t = useTranslations('AndroidImportGuide')
  const merge = type === 'calendar' && review.free
  const [checked, setChecked] = useState(() => review.sources.map(item => merge && item.checked))
  const [only, setOnly] = useState<number>()
  const [target, setTarget] = useState(review.targets.length === 1 ? 0 : undefined)
  const selected = checked.flatMap((on, index) => on ? [index] : [])
  const sources = only === undefined ? selected.join(',') : String(only)
  const option = 'flex min-h-11 items-center gap-3 [overflow-wrap:anywhere]'
  return <>
    <Row label={t('copy')} />
    {review.phoneOnly > 0 && <Row label={t('phoneOnly', { count: review.phoneOnly })} />}
    {!review.sources.length ? <Row label={t('empty')} /> : !review.targets.length ? <Row label={t('unavailable')} /> :
      <div className="space-y-3 px-4 py-3 text-sm text-[rgb(var(--foreground))]">
        {type === 'calendar' && !merge && <p>{t('separate')}</p>}
        <div>
          {review.sources.map((item, index) => (
            <label key={index} className={option}>
              <input type={merge ? 'checkbox' : 'radio'} name="source" checked={checked[index]} onChange={() => {
                setChecked(checked.map((on, i) => i === index ? !merge || !on : merge && on))
                setOnly(undefined)
              }} />
              <bdi>{item.label}</bdi>
            </label>
          ))}
        </div>
        {merge && selected.length > 1 && <div>
          <p className="font-medium">{t('freeCalendar')}</p>
          <label className={option}><input type="radio" name="merge" checked={only === undefined}
            onChange={() => setOnly(undefined)} />{t('merge')}</label>
          <label className={option}><input type="radio" name="merge" checked={only !== undefined}
            onChange={() => setOnly(selected[0])} />{t('one')}</label>
          {only !== undefined && selected.map(index => (
            <label className={option} key={index}>
              <input type="radio" name="only" checked={only === index} onChange={() => setOnly(index)} />
              <bdi>{review.sources[index].label}</bdi>
            </label>
          ))}
        </div>}
        <fieldset>
          <legend className="font-medium">{t('into')}</legend>
          {review.targets.map((label, index) => (
            <label key={index} className={option}>
              <input type="radio" name="target" checked={target === index} onChange={() => setTarget(index)} />
              <bdi>{label}</bdi>
            </label>
          ))}
        </fieldset>
        <button type="button" className="min-h-11 w-full rounded-xl bg-[rgb(var(--primary-strong))] px-4 font-medium text-white disabled:opacity-50" disabled={!sources || target === undefined} onClick={() => {
          if (target !== undefined) start(sources, target)
        }}>{t('import')}</button>
      </div>}
  </>
}
