'use client'

import { useTranslations } from 'next-intl'
import { useEffect, useState } from 'react'
import { CalendarDays, CheckSquare, ChevronRight, Users, type LucideIcon } from 'lucide-react'
import { connectAndroidSettings, integrationTypes, setupModes, type AndroidSettingsArgs, type SetupMode } from '@/app/lib/android-settings-channel'

type Modes = AndroidSettingsArgs['saveSetupModes']
type Type = keyof Modes
type Choice = { custom: boolean; modes: Modes }

// Tasks too: on a phone without a task app, Android stores them as webOnly.
const recommended: Modes = { calendar: 'androidOnly', contacts: 'androidOnly', tasks: 'androidOnly' }
const icons: Record<Type, LucideIcon> = { calendar: CalendarDays, contacts: Users, tasks: CheckSquare }
const usingPoints = ['apps', 'save', 'sync', 'add'] as const
const small = 'text-sm leading-5 text-[rgb(var(--muted))]'

export function AndroidSyncSetup() {
  const t = useTranslations('SyncSetup')
  const [{ custom, modes }, setChoice] = useState<Choice>({ custom: false, modes: recommended })
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)
  const chosen = custom ? modes : recommended
  const inApps = integrationTypes.some(type => chosen[type] === 'androidOnly')

  // The history entry holds the choice, because Android can rebuild this page in the middle of setup.
  useEffect(() => {
    const saved = window.history.state?.setup as Choice | undefined
    if (saved) setChoice(saved)
  }, [])

  const choose = (setup: Choice) => {
    window.history.replaceState({ ...window.history.state, setup }, '')
    setChoice(setup)
  }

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

  const option = (value: string, checked: boolean, onChange: () => void, label: string, detail: string, badge?: string) => (
    <label className={`flex cursor-pointer items-start gap-3 rounded-2xl border p-4 focus-within:ring-2 focus-within:ring-[rgb(var(--primary-text))] ${checked
      ? 'border-[rgb(var(--primary-strong))] bg-[rgb(var(--primary)/0.06)]'
      : 'border-[rgb(var(--border))]'}`}>
      <span className="min-w-0 flex-1 space-y-1">
        <span className="flex flex-wrap items-center gap-2">
          <span className="font-semibold">{label}</span>
          {badge && <span id={`${value}-badge`} className="rounded-full bg-[rgb(var(--primary)/0.12)] px-2 py-0.5 text-xs font-medium text-[rgb(var(--primary-text))]">{badge}</span>}
        </span>
        <span id={`${value}-detail`} className={`block ${small}`}>{detail}</span>
      </span>
      <input type="radio" name="setup" value={value} aria-label={label} aria-describedby={`${badge ? `${value}-badge ` : ''}${value}-detail`} checked={checked} onChange={onChange}
        className="mt-0.5 h-5 w-5 shrink-0 accent-[rgb(var(--primary-strong))]" />
    </label>
  )

  const typeOption = (type: Type, mode: SetupMode) => (
    <label key={mode} className="flex min-h-11 cursor-pointer items-center justify-between gap-3">
      <span className="min-w-0">
        <span className="block">{t(mode === 'webOnly' ? 'webOnly' : `${type}App`)}</span>
        {type === 'tasks' && mode === 'androidOnly' && <span id="tasks-detail" className={`block ${small}`}>{t('tasksAppDetail')}</span>}
      </span>
      <input type="radio" name={type} value={mode} aria-label={t(mode === 'webOnly' ? 'webOnly' : `${type}App`)}
        aria-describedby={type === 'tasks' && mode === 'androidOnly' ? 'tasks-detail' : undefined}
        checked={modes[type] === mode} onChange={() => choose({ custom, modes: { ...modes, [type]: mode } })}
        className="h-5 w-5 shrink-0 accent-[rgb(var(--primary-strong))]" />
    </label>
  )

  return (
    <main className="mx-auto flex min-h-screen max-w-md flex-col gap-6 bg-[rgb(var(--background))] px-5 py-6 text-[rgb(var(--foreground))]">
      <header className="space-y-3">
        <span aria-hidden className="block h-14 w-14 rounded-2xl bg-[url('/logo-mark-dark.svg')] bg-cover" />
        <h1 className="text-2xl font-semibold tracking-tight">{t('welcomeTitle')}</h1>
      </header>

      <fieldset disabled={saving} className="min-w-0 space-y-3">
        <legend className="sr-only">{t('welcomeTitle')}</legend>
        {option('recommended', !custom, () => choose({ custom: false, modes }), t('usual'), t('usualDetail'), t('recommended'))}
        {option('custom', custom, () => choose({ custom: true, modes }), t('custom'), t('customDetail'))}
      </fieldset>

      {custom && (
        <div className="divide-y divide-[rgb(var(--border))] rounded-2xl border border-[rgb(var(--border))] px-4">
          {integrationTypes.map(type => {
            const Icon = icons[type]
            return (
              <fieldset key={type} disabled={saving} className="min-w-0 py-3">
                <legend className="sr-only">{t(type)}</legend>
                <span aria-hidden className="flex items-center gap-2 font-semibold"><Icon size={18} className="text-[rgb(var(--primary-text))]" />{t(type)}</span>
                {setupModes.map(mode => typeOption(type, mode))}
              </fieldset>
            )
          })}
        </div>
      )}

      {inApps && (
        <div className="space-y-3">
          <p className={small}>{t('access')}</p>
          <details className="group">
            <summary className="flex min-h-11 cursor-pointer list-none items-center gap-1 text-sm font-medium text-[rgb(var(--primary-text))]">
              <ChevronRight size={16} aria-hidden className="transition-transform group-open:rotate-90" />{t('how')}
            </summary>
            <ul className="space-y-4 pt-1">
              {usingPoints.map(point => (
                <li key={point} className="space-y-0.5">
                  <span className="block font-medium">{t(`using.${point}.title`)}</span>
                  <span className={`block ${small}`}>{t(`using.${point}.detail`)}</span>
                </li>
              ))}
            </ul>
          </details>
        </div>
      )}

      <div className="mt-auto space-y-3">
        {failed && <p role="alert" className="text-sm text-[rgb(var(--danger-text))]">{t('failed')}</p>}
        <p className="text-center text-sm text-[rgb(var(--muted))]">{t('footer')}</p>
        <button type="button" onClick={() => void save()} disabled={saving}
          className="min-h-12 w-full rounded-xl bg-[rgb(var(--primary-strong))] px-4 font-semibold text-white disabled:opacity-60">
          {t('continue')}
        </button>
      </div>
    </main>
  )
}
