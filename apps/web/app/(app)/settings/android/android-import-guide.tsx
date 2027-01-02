'use client'

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { CalendarDays, ContactRound, FileUp, ListChecks, Monitor, Smartphone, Users } from 'lucide-react'
import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import type { AndroidSettingsClient, AndroidSettingsResult } from '@/app/lib/android-settings-channel'
import { afterAndroidOverlays, useAndroidOverlayBack } from '@/app/lib/use-android-overlay-back'
import { Group, Row } from './rows'

type Domain = 'calendar' | 'contacts'
type Step = Domain | 'tasks' | 'apps' | 'computer'
type Status = AndroidSettingsResult<'readGuideStatus'>
type Page = AndroidSettingsResult<'reviewGuide'>
type Review = Extract<Page, { id: string }>
type Props = { client: AndroidSettingsClient; autoStart: boolean }
const docs = 'https://docs.silentsuite.io/user-guide/'
const steps: Step[] = ['calendar', 'contacts', 'tasks', 'apps', 'computer']

const icons = { calendar: CalendarDays, contacts: ContactRound, tasks: ListChecks, apps: Smartphone, computer: Monitor }
const icon = 'h-5 w-5 shrink-0 text-[rgb(var(--primary-text))]'

function GuideActions({ back, later, finish = false, steps = false }: {
  back?: () => void; later: () => void; finish?: boolean; steps?: boolean
}) {
  const t = useTranslations('AndroidImportGuide')
  const action = 'min-h-12 rounded-lg px-4 text-sm font-medium text-[rgb(var(--primary-text))] focus-visible:outline-2 focus-visible:outline-[rgb(var(--focus-ring))]'
  return <>
    {back && <button type="button" className={action} onClick={back}>{t(steps ? 'list' : 'back')}</button>}
    <button type="button" className={action + ' mt-auto'} onClick={later}>{t(finish ? 'finish' : 'later')}</button>
  </>
}

export function AndroidImportGuide({ client, autoStart }: Props) {
  const t = useTranslations('AndroidImportGuide')
  const transfers = useTranslations('AndroidTransfers')
  const router = useRouter()
  const dialog = useRef<HTMLDialogElement>(null)
  const leaveImport = useRef<(() => void) | null>(null)
  const [source, setSource] = useState<'account' | 'file'>()
  const [open, setOpen] = useState(autoStart)
  const [step, setStep] = useState<Step>()
  const [done, setDone] = useState<Step[]>([])
  const [dismissed] = useState(() => new Set<string>())
  function complete() {
    if (!step) return
    const next = [...done, step]
    setDone(next)
    setStep(undefined)
    if (steps.every(item => next.includes(item))) later()
  }
  useLayoutEffect(() => {
    const node = dialog.current
    if (!node) return
    if (node.showModal) node.showModal()
    else node.open = true
    return () => node.close?.()
  }, [open])

  const later = () => {
    setOpen(false)
    setStep(undefined)
    setSource(undefined)
    // After signup the guide came up by itself, so it ends in the app and not in Settings.
    if (autoStart) afterAndroidOverlays(() => router.replace('/calendar/'))
  }
  const back = () => setStep(undefined)
  function previous() {
    if (leaveImport.current) leaveImport.current()
    else if (step) back()
    else if (source) setSource(undefined)
    else later()
  }
  // Each system Back consumes one history entry, even when the dialog stays open.
  useAndroidOverlayBack(open, later)
  useAndroidOverlayBack(open && !!source, () => setSource(undefined))
  useAndroidOverlayBack(open && !!step, previous)

  if (!open) return <Group><Row label={t('title')} onClick={() => setOpen(true)} /></Group>
  const file = source === 'file' || step === 'tasks'
  return (
    <dialog ref={dialog} aria-labelledby="bring-title" onCancel={event => {
      event.preventDefault()
      previous()
    }} className="m-0 h-dvh max-h-none w-full max-w-none overflow-y-auto bg-[rgb(var(--background))] p-4 pb-[calc(1rem+var(--android-bottom,env(safe-area-inset-bottom,0px)))] text-[rgb(var(--foreground))]">
      <div key={step ?? source ?? 'start'} className="mx-auto flex min-h-full max-w-xl flex-col gap-3 py-2">
        <h2 id="bring-title" className="text-xl font-semibold">{step ? t(step) : t('bring')}</h2>
        {!source ? <>
          <p className="text-sm">{t('intro')}</p>
          <Group>
            <Row icon={<Users aria-hidden className={icon} />} label={transfers('device')} onClick={() => setSource('account')} />
            <Row icon={<FileUp aria-hidden className={icon} />} label={t('file')} onClick={() => setSource('file')} />
          </Group>
          <GuideActions later={later} />
        </> : !step ? <>
          <Group label={file ? t('file') : transfers('device')}>
            {steps.map(item => {
              const Icon = icons[item]
              const format = item === 'tasks' ? 'ICS / Todoist CSV'
                : file && item === 'calendar' ? 'ICS' : file && item === 'contacts' ? 'VCF' : ''
              const label = format ? `${t(item)} · ${format}` : t(item)
              return <Row key={item} icon={<Icon aria-hidden className={icon} />} label={done.includes(item) ? t('checked', { label }) : label}
                onClick={() => setStep(item)} />
            })}
          </Group>
          <GuideActions back={previous} later={later} finish={done.length > 0} />
        </> : step === 'calendar' || step === 'contacts' || step === 'tasks' ? (
          <PhoneImport key={step} type={step} client={client} dismissed={dismissed} guideFile={file} leaveImport={leaveImport}
            back={back} later={later} complete={complete} />
        ) : <>
          <Group>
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
          </Group>
          <GuideActions steps back={back} later={later} />
        </>}
      </div>
    </dialog>
  )
}

type View = Page | Status | { state: 'loading' | 'error' | 'source' }

export function CollectionImport({ client, destination, close, onImported }: {
  client: AndroidSettingsClient
  onImported?: () => void
  destination: AndroidSettingsResult<'readTransfers'>['collections'][number]
  close: () => void
}) {
  const t = useTranslations('AndroidTransfers')
  const [dismissed] = useState(() => new Set<string>())
  return <Group label={t('import')}>
    <Row label={destination.name.trim() || t('unnamed')} />
    <PhoneImport client={client} type={destination.type} uid={destination.uid} dismissed={dismissed}
      back={close} later={close} complete={onImported ?? close} firstCalendar={!!onImported} />
  </Group>
}

function PhoneImport({ client, type, uid, dismissed, back, later, complete, guideFile, leaveImport, firstCalendar }: {
  firstCalendar?: boolean
  leaveImport?: { current: (() => void) | null }
  guideFile?: boolean
  client: AndroidSettingsClient; type: Domain | 'tasks'; uid?: string; dismissed: Set<string>
  back: () => void; later: () => void; complete: () => void
}) {
  const t = useTranslations('AndroidImportGuide')
  const transfers = useTranslations('AndroidTransfers')
  const file = guideFile ? true : undefined
  const [requesting, setRequesting] = useState(false)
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
      const status = await (action ? action() : client.request({ operation: 'readGuideStatus', args: { type, uid, file } }))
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
        const page: Page = await client.request({ operation: 'reviewGuide', args: { type, file, offset, id: review?.id ?? '' } })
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
  }, [client, type, uid, dismissed, file])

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

  // The first sync after a granted permission takes a moment. Go on by itself when it is done.
  const waiting = !uid && 'reason' in view && view.reason === 'sync'
  useEffect(() => {
    if (!waiting) return
    const timer = setInterval(() => void refresh(), 3000)
    return () => clearInterval(timer)
  }, [waiting, refresh])

  function cancelOrDismiss(id: string) {
    void client.request({ operation: 'decideGuide', args: { type, uid, file, id, choice: 'cancel' } }).catch(() => {})
  }

  function leave(exit: () => void) {
    invalidate()
    if (active.current) cancelOrDismiss(active.current)
    else if ((uid || guideFile) && 'state' in view && (view.state === 'finished' || view.state === 'nothing')) cancelOrDismiss(view.id)
    exit()
  }

  useAndroidOverlayBack(!!uid, () => leave(back))
  useLayoutEffect(() => {
    if (!leaveImport) return
    leaveImport.current = () => leave(back)
    return () => { leaveImport.current = null }
  })

  function retry() {
    if ('state' in view && (view.state === 'finished' || view.state === 'nothing')) {
      dismissed.add(view.id)
      if (uid || guideFile) cancelOrDismiss(view.id)
    }
    setView({ state: 'loading' })
    void refresh(undefined, true)
  }

  function start(id: string, sources: string, target: number) {
    if (copying.current) return
    setView({ state: 'loading' })
    void refresh(() => client.request({ operation: 'startGuide', args: { type, uid, file, id, sources, target } }))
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
      {view.reason === 'permission' && <Row label={t('allow')} disabled={requesting} onClick={() => {
        setRequesting(true)
        const current = revision.current
        void client.request({ operation: 'openIntegrationPermissions', args: { type } })
          .catch(() => { if (current === revision.current) retry() })
          .finally(() => setRequesting(false))
      }} />}
      {(view.reason === 'taskApp' || view.reason === 'permission' || view.reason === 'appOnly' || view.reason === 'sync') &&
        <Row label={t('settings')} href="/settings/android/#system-sync" />}
      {view.reason === 'overflow' && <Row label={transfers('back')} onClick={() => leave(later)} />}
      <Row label={t('retry')} onClick={retry} />
    </>
    if ('sources' in view) {
      if (guideFile) return <>
        <Row label={t('into')} />
        {view.targets.map((name, index) => <Row key={index} label={name || transfers('unnamed')}
          onClick={() => start(view.id, 'file', index)} />)}
        {!view.targets.length && <Row label={t('unavailable')} />}
      </>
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
            void refresh(() => client.request({ operation: 'decideGuide', args: { type, uid, file, id: view.id, choice } }))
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
        {firstCalendar && !view.failed && view.added + view.updated > 0 && <Row label={t('done')} onClick={() => leave(complete)} />}
        {!uid && !view.failed && view.total > 0 && <Row label={t('done')} onClick={() => { dismissed.add(view.id); leave(complete) }} />}
      </>
      default: return <>
        <Row label={view.state === 'interrupted' ? t('interrupted') : uid ? transfers('unavailable') : t('unavailable')} />
        <Row label={t('retry')} onClick={retry} />
      </>
    }
  }

  if (uid) return <>
    {content()}
    <Row label={transfers('back')} onClick={() => leave(back)} />
  </>
  return <>
    <Group>{content()}</Group>
    <GuideActions steps back={() => leave(back)} later={() => leave(later)} />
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
