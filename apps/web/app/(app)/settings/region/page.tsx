'use client'

import { useMemo, useState } from 'react'
import { useTranslations } from 'next-intl'
import { SYSTEM_TIMEZONE, type DateFormat } from '@silentsuite/core'
import { LanguageSetting } from '../account/language-setting'
import { deviceTimezone, timezoneOptions } from '@/app/lib/tz'
import { usePreferencesSyncStore } from '@/app/stores/use-preferences-sync-store'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'

export default function RegionPage() {
  const t = useTranslations('SettingsNavigation')
  const [preferencesSyncStatus, setPreferencesSyncStatus] = useState<'idle' | 'syncing' | 'synced' | 'failed'>('idle')

  const timeFormat = usePreferencesStore((s) => s.timeFormat)
  const defaultTimezone = usePreferencesStore((s) => s.defaultTimezone)
  const dateFormat = usePreferencesStore((s) => s.dateFormat)
  const setDateFormat = usePreferencesStore((s) => s.setDateFormat)
  const setTimeFormat = usePreferencesStore((s) => s.setTimeFormat)
  const setDefaultTimezone = usePreferencesStore((s) => s.setDefaultTimezone)
  const pushPreferencesNow = usePreferencesSyncStore((s) => s.pushNow)

  const allTimezones = useMemo(() => timezoneOptions(defaultTimezone === SYSTEM_TIMEZONE ? undefined : defaultTimezone), [defaultTimezone])

  const syncPreferencesNow = async () => {
    setPreferencesSyncStatus('syncing')
    try {
      const synced = await pushPreferencesNow()
      setPreferencesSyncStatus(synced ? 'synced' : 'failed')
    } catch {
      setPreferencesSyncStatus('failed')
    }
  }

  return (
    <section className="rounded-lg border border-[rgb(var(--border))] p-4 space-y-4">
      <h2 className="text-base font-semibold text-[rgb(var(--foreground))]">{t('region')}</h2>
      <LanguageSetting />

      {/* Time Format */}
      <div className="space-y-2">
        <p className="text-xs text-[rgb(var(--muted))]">Time format</p>
        <div className="flex gap-2">
          <button
            type="button"
            onClick={() => setTimeFormat('12h')}
            className={`flex-1 rounded-md border px-3 py-2 text-sm transition-colors ${
              timeFormat === '12h'
                ? 'border-emerald-700 bg-emerald-700 text-white'
                : 'border-[rgb(var(--border))] bg-[rgb(var(--surface))] text-[rgb(var(--foreground))] hover:border-[rgb(var(--muted))]'
            }`}
          >
            <span className="font-medium">12-hour</span>
            <span className="ml-2 text-xs opacity-90">7:00 PM</span>
          </button>
          <button
            type="button"
            onClick={() => setTimeFormat('24h')}
            className={`flex-1 rounded-md border px-3 py-2 text-sm transition-colors ${
              timeFormat === '24h'
                ? 'border-emerald-700 bg-emerald-700 text-white'
                : 'border-[rgb(var(--border))] bg-[rgb(var(--surface))] text-[rgb(var(--foreground))] hover:border-[rgb(var(--muted))]'
            }`}
          >
            <span className="font-medium">24-hour</span>
            <span className="ml-2 text-xs opacity-90">19:00</span>
          </button>
        </div>
      </div>

      {/* Date Format */}
      <div className="space-y-2">
        <p className="text-xs text-[rgb(var(--muted))]">Date format</p>
        <select
          aria-label="Date format"
          value={dateFormat}
          onChange={(e) => setDateFormat(e.target.value as DateFormat)}
          className="w-full rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--surface))] px-3 py-2 text-sm text-[rgb(var(--foreground))] focus:outline-none focus:ring-2 focus:ring-emerald-500"
        >
          <option value="system">System locale</option>
          <option value="DD/MM/YYYY">DD/MM/YYYY</option>
          <option value="MM/DD/YYYY">MM/DD/YYYY</option>
          <option value="DD.MM.YYYY">DD.MM.YYYY</option>
          <option value="YYYY/MM/DD">YYYY/MM/DD</option>
          <option value="YYYY-MM-DD">YYYY-MM-DD</option>
        </select>
      </div>

      {/* Default Timezone */}
      <div className="space-y-2">
        <p className="text-xs text-[rgb(var(--muted))]">Default timezone</p>
        <select
          aria-label="Default timezone"
          value={defaultTimezone}
          onChange={(e) => setDefaultTimezone(e.target.value)}
          className="w-full rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--surface))] px-3 py-2 text-sm text-[rgb(var(--foreground))] focus:outline-none focus:ring-2 focus:ring-emerald-500"
        >
          <option value={SYSTEM_TIMEZONE}>System default ({deviceTimezone().replace(/_/g, ' ')})</option>
          {allTimezones.map((tz) => (
            <option key={tz} value={tz}>{tz.replace(/_/g, ' ')}</option>
          ))}
        </select>
      </div>

      <div className="rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-3 space-y-3">
        <div className="space-y-1">
          <p className="text-xs font-medium text-[rgb(var(--foreground))]">Account preference sync</p>
          <p className="text-xs text-[rgb(var(--muted))]">
            Save your account preferences to your encrypted vault so your other SilentSuite web sessions can use them. Notification sound stays local to this device.
          </p>
        </div>
        <button
          type="button"
          onClick={syncPreferencesNow}
          disabled={preferencesSyncStatus === 'syncing'}
          className="rounded-md border border-emerald-500/60 px-3 py-2 text-sm font-medium text-emerald-700 transition-colors hover:border-emerald-400 hover:text-emerald-800 dark:text-emerald-300 dark:hover:text-emerald-200 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {preferencesSyncStatus === 'syncing' ? 'Syncing preferences...' : 'Sync account preferences'}
        </button>
        {preferencesSyncStatus === 'synced' && (
          <p className="text-xs text-success-700 dark:text-success-300">Preferences synced.</p>
        )}
        {preferencesSyncStatus === 'failed' && (
          <p className="text-xs text-rose-300">Could not sync preferences. Check your connection and try again.</p>
        )}
      </div>
    </section>
  )
}
