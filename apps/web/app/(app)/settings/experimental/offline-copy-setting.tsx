'use client'

import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { isIOSStore } from '@/app/lib/ios-store'
import { useLocale, useTranslations } from 'next-intl'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { useAndroidPresentation } from '@/app/lib/android-presentation'
import { getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import { getSessionScope, registerScopedStore } from '@/app/lib/session-scope'
import { canOfferOfflineCopy } from '@/app/lib/offline-admission'
import { rememberOfflineCopyChoice } from '@/app/lib/offline-default'
import { offlineGeneration, OFFLINE_GENERATION } from '@/app/lib/offline-generation'
import { useNotesEnabled } from '@/app/hooks/use-notes-enabled'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useSyncStore } from '@/app/stores/use-sync-store'

export function OfflineCopySetting() {
  const t = useTranslations('SettingsExperimental.OfflineCopy')
  const locale = useLocale()
  const scope = useSyncExternalStore(registerScopedStore, getSessionScope, () => null)
  const account = useEtebaseStore(state => state.isInitialized && !state.restoreBlocked ? state.account : null)
  const copy = useEtebaseStore(state => state.offlineCopy)
  const visible = useAndroidPresentation()
  const notes = useNotesEnabled()
  const online = useSyncStore(state => state.isOnline)
  const syncing = useSyncStore(state => state.syncStatus === 'syncing')
  const [verified, setVerified] = useState<unknown>(null)
  const [busy, setBusy] = useState<'saving' | 'removing' | null>(null)
  const [error, setError] = useState<'removeError' | 'saveError' | null>(null)
  const [changed, setChanged] = useState<'changed' | 'unavailable' | null>(null)
  const inFlight = useRef(false)

  useEffect(() => {
    setVerified(null)
    if (scope !== 'device' || !account) return
    let active = true
    const check = (external = false) => {
      if (!active) return
      const generation = useEtebaseStore.getState().offlineCopy?.generation ?? null
      setChanged(offlineGeneration() === generation ? null : external || generation ? 'changed' : 'unavailable')
    }
    const storage = (event: StorageEvent) => {
      if (!event.key || event.key === OFFLINE_GENERATION) check(true)
    }
    void canOfferOfflineCopy().then(eligible => {
      if (!active || !eligible) return
      check()
      setVerified(account)
    }).catch(() => {})
    window.addEventListener('storage', storage)
    return () => {
      active = false
      window.removeEventListener('storage', storage)
    }
  }, [scope, account])

  // The Android app can start the copy itself while this page is open.
  useEffect(() => {
    if (!copy) return
    try { if (offlineGeneration() === copy.generation) setChanged(null) } catch { /* The check above reports it. */ }
  }, [copy])

  if (!account || scope !== 'device' || verified !== account) return null

  const toggle = async () => {
    if (inFlight.current || changed) return
    const epoch = getAccountEpoch()
    inFlight.current = true
    setBusy(copy ? 'removing' : 'saving')
    setError(null)
    let saved = false
    try {
      const { accountFingerprint } = useEtebaseStore.getState()
      if (accountFingerprint) rememberOfflineCopyChoice(accountFingerprint, !copy)
      saved = await useEtebaseStore.getState().setOfflineCopy(!copy)
    } catch { /* Report storage refusal without exposing session details. */ }
    finally {
      inFlight.current = false
      if (isCurrentAccountEpoch(epoch) && useEtebaseStore.getState().account === account) {
        setBusy(null)
        if (!saved) setError(copy ? 'removeError' : 'saveError')
      }
    }
  }

  const domains = []
  if (visible.calendar) domains.push('etebase.vevent')
  if (visible.tasks) domains.push('etebase.vtodo')
  if (visible.contacts) domains.push('etebase.vcard')
  if (notes) domains.push('etebase.md.note')
  if (!domains.length && !copy && !changed) return null
  const last = domains.length ? Math.min(...domains.map(domain => copy?.saved[domain] ?? 0)) : 0
  const status = changed ? t(changed)
    : busy ? t(busy)
    : !copy ? ''
    : !domains.length ? t('noSections')
    : !online ? t(last ? 'offline' : 'offlineIncomplete')
    : last ? t('ready')
    : syncing ? t('saving')
    : t('incomplete')

  return (
    <div className="space-y-3 rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-4">
      <div className="flex items-center justify-between gap-4">
        <label htmlFor="offline-copy" className="font-medium text-[rgb(var(--foreground))]">{t('title')}</label>
        <input id="offline-copy" type="checkbox" role="switch" checked={!!copy && !changed}
          disabled={!!busy || !!changed} onChange={() => { void toggle() }} aria-describedby="offline-copy-description"
          className="h-5 w-5 shrink-0 accent-emerald-600 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-500" />
      </div>
      <p id="offline-copy-description" className="text-sm text-[rgb(var(--muted))]">
        {t(isAndroidBundle ? 'androidDescription' : isIOSStore ? 'iphoneDescription' : 'description')}
      </p>
      {status && <p role="status" className="text-sm text-[rgb(var(--muted))]">
        {status} {last > 0 && !changed && !busy && t('lastSynced', {
          time: new Date(last).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' }),
        })}
      </p>}
      {error && <p role="alert" className="text-sm text-[rgb(var(--foreground))]">{isAndroidBundle
        ? t(error === 'removeError' ? 'androidRemoveError' : 'androidSaveError')
        : t(error)}</p>}
    </div>
  )
}
