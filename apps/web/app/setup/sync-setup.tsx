'use client'

import { useTranslations } from 'next-intl'
import { useEffect, useRef, useState } from 'react'
import { ArrowLeft, CalendarDays, CheckSquare, CirclePlus, CircleUserRound, LockKeyhole, Smartphone, StickyNote, Users, type LucideIcon } from 'lucide-react'
import { connectAndroidSettings, integrationTypes, type AndroidSettingsArgs, type SetupMode } from '@/app/lib/android-settings-channel'

type Modes = AndroidSettingsArgs['saveSetupModes']
type Type = keyof Modes
type Step = 'welcome' | Type | 'notes' | 'using'
type Progress = { step: number; custom: boolean; modes: Modes }

const recommended: Modes = { calendar: 'androidOnly', contacts: 'androidOnly', tasks: 'webOnly' }
const icons: Record<Exclude<Step, 'welcome'>, LucideIcon> = {
  contacts: Users, calendar: CalendarDays, tasks: CheckSquare, notes: StickyNote, using: Smartphone,
}
const usingPoints = [['apps', Smartphone], ['save', CircleUserRound], ['sync', LockKeyhole], ['add', CirclePlus]] as const
const muted = 'leading-6 text-[rgb(var(--muted))]'

function stepsFor(custom: boolean, modes: Modes): Step[] {
  const inApps = !custom || integrationTypes.some(type => modes[type] === 'androidOnly')
  // Both paths show every type: the recommended one explains it, the other one asks.
  return ['welcome', ...(custom ? ['contacts', 'calendar'] as const : ['calendar', 'contacts'] as const), 'tasks', 'notes', ...(inApps ? ['using'] as const : [])]
}

export function AndroidSyncSetup() {
  const t = useTranslations('SyncSetup')
  const settings = useTranslations('AndroidSettings')
  const [{ step: index, custom, modes }, setProgress] = useState<Progress>({ step: 0, custom: false, modes: recommended })
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)
  const heading = useRef<HTMLHeadingElement>(null)
  const chosen = custom ? modes : recommended
  const steps = stepsFor(custom, modes)
  const step = steps[index] ?? 'welcome'

  // Each screen is a history entry, so Android's Back returns to the previous one. The entry also
  // holds the choices, because Android can rebuild this page in the middle of setup.
  useEffect(() => {
    const saved = window.history.state?.setup as Progress | undefined
    if (saved) setProgress(saved)
    const onPopState = (event: PopStateEvent) => {
      setFailed(false)
      setProgress(current => ({ ...current, step: (event.state?.setup as Progress | undefined)?.step ?? 0 }))
    }
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [])

  useEffect(() => {
    if (index > 0) heading.current?.focus()
  }, [index])

  const save = async () => {
    const client = connectAndroidSettings()
    setSaving(true)
    setFailed(false)
    try {
      if (!client) throw new Error()
      // Android closes this page once the choice is stored.
      await client.request({ operation: 'saveSetupModes', args: chosen })
    } catch {
      setFailed(true)
      setSaving(false)
    } finally {
      client?.close()
    }
  }

  const next = () => {
    if (index === steps.length - 1) return void save()
    const setup = { step: index, custom, modes }
    window.history.replaceState({ ...window.history.state, setup }, '')
    window.history.pushState({ ...window.history.state, setup: { ...setup, step: index + 1 } }, '')
    setProgress({ ...setup, step: index + 1 })
  }

  const option = (name: string, value: string, checked: boolean, choose: () => void, label: string, detail: string, badge?: string, warn = false) => (
    <label key={value} className={`flex cursor-pointer items-start gap-3 rounded-2xl border p-4 focus-within:ring-2 focus-within:ring-[rgb(var(--primary-text))] ${checked
      ? 'border-[rgb(var(--primary-strong))] bg-[rgb(var(--primary)/0.06)]'
      : 'border-[rgb(var(--border))]'}`}>
      <span className="min-w-0 flex-1 space-y-1">
        <span className="flex flex-wrap items-center gap-2">
          <span className="font-semibold">{label}</span>
          {badge && <span id={`${value}-badge`} className={`rounded-full px-2 py-0.5 text-xs font-medium ${warn
            ? 'border border-[rgb(var(--border))] text-[rgb(var(--muted))]'
            : 'bg-[rgb(var(--primary)/0.12)] text-[rgb(var(--primary-text))]'}`}>{badge}</span>}
        </span>
        <span id={`${value}-detail`} className="block text-sm leading-5 text-[rgb(var(--muted))]">{detail}</span>
      </span>
      <input type="radio" name={name} value={value} aria-label={label} aria-describedby={`${badge ? `${value}-badge ` : ''}${value}-detail`} checked={checked} onChange={choose}
        className="mt-0.5 h-5 w-5 shrink-0 accent-[rgb(var(--primary-strong))]" />
    </label>
  )

  const typeOption = (type: Type, mode: SetupMode) => option(type, `${type}-${mode}`, modes[type] === mode,
    () => setProgress({ step: index, custom, modes: { ...modes, [type]: mode } }),
    mode === 'webOnly' ? t('webOnly') : t(`${type}App`),
    mode === 'webOnly' ? t('webOnlyDetail') : t(`${type}AppDetail`),
    recommended[type] === mode ? t('recommended') : type === 'tasks' ? settings('notRecommended') : undefined,
    recommended[type] !== mode)

  const Icon = step === 'welcome' ? null : icons[step]
  const isType = step === 'contacts' || step === 'calendar' || step === 'tasks'
  const asks = custom && isType
  const explains = !asks && step !== 'welcome' && step !== 'using'

  return (
    <main className="mx-auto flex min-h-screen max-w-md flex-col gap-6 bg-[rgb(var(--background))] px-5 py-6 text-[rgb(var(--foreground))]">
      {index > 0 && (
        <div className="flex items-center gap-3">
          <button type="button" onClick={() => window.history.back()} disabled={saving} aria-label={t('back')}
            className="-ml-3 flex h-11 w-11 shrink-0 items-center justify-center rounded-full"><ArrowLeft size={22} aria-hidden /></button>
          <div role="progressbar" aria-label={t('progress')} aria-valuemin={1} aria-valuemax={steps.length - 1} aria-valuenow={index} className="flex flex-1 gap-1.5">
            {steps.slice(1).map((name, position) => (
              <span key={name} className={`h-1 flex-1 rounded-full ${position < index ? 'bg-[rgb(var(--primary-strong))]' : 'bg-[rgb(var(--border))]'}`} />
            ))}
          </div>
        </div>
      )}

      <header className="space-y-3">
        {Icon
          ? <span aria-hidden className="flex h-14 w-14 items-center justify-center rounded-2xl bg-[rgb(var(--primary)/0.12)] text-[rgb(var(--primary-text))]"><Icon size={28} /></span>
          : <span aria-hidden className="block h-14 w-14 rounded-2xl bg-[url('/logo-mark-dark.svg')] bg-cover" />}
        <h1 ref={heading} tabIndex={-1} className="text-2xl font-semibold tracking-tight outline-none">{t(step === 'welcome' || step === 'using' ? `${step}Title` : step)}</h1>
        {explains && (
          <div className="space-y-3">
            <p className="font-medium">{t(`info.${step}.lead`)}</p>
            <p className={muted}>{t(`info.${step}.detail`)}</p>
            {step !== 'notes' && <p className={muted}>{t('infoSync')}</p>}
          </div>
        )}
      </header>

      {step === 'welcome' && (
        <fieldset disabled={saving} className="min-w-0 space-y-3">
          <legend className="sr-only">{t('welcomeTitle')}</legend>
          {option('setup', 'recommended', !custom, () => setProgress({ step: 0, custom: false, modes }), t('usual'), t('usualDetail'))}
          {option('setup', 'custom', custom, () => setProgress({ step: 0, custom: true, modes }), t('custom'), t('customDetail'))}
        </fieldset>
      )}
      {asks && (
        <fieldset disabled={saving} className="min-w-0 space-y-3">
          <legend className="sr-only">{t(step)}</legend>
          {(step === 'tasks' ? ['webOnly', 'androidOnly'] as const : ['androidOnly', 'webOnly'] as const).map(mode => typeOption(step, mode))}
        </fieldset>
      )}

      {step === 'using' && (
        <ul className="space-y-5">
          {usingPoints.map(([point, PointIcon]) => (
            <li key={point} className="flex gap-3">
              <PointIcon aria-hidden size={20} className="mt-0.5 shrink-0 text-[rgb(var(--primary-text))]" />
              <span className="min-w-0 space-y-0.5">
                <span className="block font-medium">{t(`using.${point}.title`)}</span>
                <span className="block text-sm leading-5 text-[rgb(var(--muted))]">{t(`using.${point}.detail`)}</span>
              </span>
            </li>
          ))}
        </ul>
      )}

      <div className="mt-auto space-y-3">
        {failed && <p role="alert" className="text-sm text-[rgb(var(--danger-text))]">{t('failed')}</p>}
        {index === steps.length - 1 && <p className="text-center text-sm text-[rgb(var(--muted))]">{t('footer')}</p>}
        {/* The button stays in place, so the second tap of a double tap would skip the next screen. */}
        <button type="button" onClick={event => { if (event.detail < 2 || failed) next() }} disabled={saving}
          className="min-h-12 w-full rounded-xl bg-[rgb(var(--primary-strong))] px-4 font-semibold text-white disabled:opacity-60">
          {t('continue')}
        </button>
      </div>
    </main>
  )
}
