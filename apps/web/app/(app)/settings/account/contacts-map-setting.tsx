'use client'

import { useAuthStore } from '@/app/stores/use-auth-store'
import { PremiumPrompt } from '@/app/components/premium-prompt'
import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { useContactsMapMode } from '@/app/hooks/use-contacts-map-mode'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useExperimentalStore, type ContactsMapMode } from '@/app/stores/use-experimental-store'

export function ContactsMapSetting() {
  const t = useTranslations('Experiments')
  const free = useAuthStore(s => s.hostedPlan === 'free')
  const mode = useContactsMapMode()
  const fingerprint = useEtebaseStore((state) => state.accountFingerprint)
  const hydrated = useExperimentalStore((state) => state.hydrated)
  const [error, setError] = useState('')
  const disabled = !fingerprint || !hydrated

  if (free) return <PremiumPrompt>The contacts map is available on Premium.</PremiumPrompt>

  const save = (next: ContactsMapMode) => {
    if (disabled) return
    setError('')
    try {
      useExperimentalStore.getState().setContactsMapMode(fingerprint!, next)
    } catch {
      setError('Could not save this setting. Check that browser storage is available and try again.')
    }
  }

  return (
    <div className="space-y-3 rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-4">
      <div className="flex items-center justify-between gap-4">
        <label htmlFor="enable-contacts-map" className="font-medium text-[rgb(var(--foreground))]">{t('mapTitle')}</label>
        <input
          id="enable-contacts-map"
          type="checkbox"
          role="switch"
          checked={mode !== 'off'}
          disabled={disabled}
          onChange={() => save(mode === 'off' ? 'countries' : 'off')}
          aria-describedby="contacts-map-description"
          className="h-5 w-5 shrink-0 accent-emerald-600 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[rgb(var(--focus-ring))]"
        />
      </div>
      <p id="contacts-map-description" className="text-sm text-[rgb(var(--muted))]">
        {t('map')}
      </p>
      {mode !== 'off' && (
        <div className="space-y-1 border-t border-[rgb(var(--border))] pt-3">
          <div className="flex items-center justify-between gap-4">
            <label htmlFor="enable-contacts-map-cities" className="text-sm font-medium text-[rgb(var(--foreground))]">{t('showCities')}</label>
            <input
              id="enable-contacts-map-cities"
              type="checkbox"
              role="switch"
              checked={mode === 'cities'}
              disabled={disabled}
              onChange={() => save(mode === 'cities' ? 'countries' : 'cities')}
              aria-describedby="contacts-map-cities-description"
              className="h-5 w-5 shrink-0 accent-emerald-600 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[rgb(var(--focus-ring))]"
            />
          </div>
          <p id="contacts-map-cities-description" className="text-sm text-[rgb(var(--muted))]">
            {t('cities')}
          </p>
        </div>
      )}
      {error && <p role="alert" className="text-sm text-[rgb(var(--foreground))]">{error}</p>}
    </div>
  )
}
