'use client'

import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import { getSessionScope, registerScopedStore } from '@/app/lib/session-scope'
import { canOfferOfflineCopy } from '@/app/lib/offline-admission'
import { offlineGeneration, OFFLINE_GENERATION } from '@/app/lib/offline-generation'
import { useNotesEnabled } from '@/app/hooks/use-notes-enabled'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useSyncStore } from '@/app/stores/use-sync-store'

export function OfflineCopySetting() {
  const scope = useSyncExternalStore(registerScopedStore, getSessionScope, () => null)
  const account = useEtebaseStore(state => state.isInitialized && !state.restoreBlocked ? state.account : null)
  const copy = useEtebaseStore(state => state.offlineCopy)
  const notes = useNotesEnabled()
  const online = useSyncStore(state => state.isOnline)
  const syncing = useSyncStore(state => state.syncStatus === 'syncing')
  const [verified, setVerified] = useState<unknown>(null)
  const [busy, setBusy] = useState<'saving' | 'removing' | null>(null)
  const [error, setError] = useState('')
  const [changed, setChanged] = useState(false)
  const inFlight = useRef(false)

  useEffect(() => {
    setVerified(null)
    if (scope !== 'device' || !account) return
    let active = true
    const check = () => {
      if (active) setChanged(offlineGeneration() !== (useEtebaseStore.getState().offlineCopy?.generation ?? null))
    }
    const storage = (event: StorageEvent) => {
      if (!event.key || event.key === OFFLINE_GENERATION) check()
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

  if (!account || scope !== 'device' || verified !== account) return null

  const toggle = async () => {
    if (inFlight.current || changed) return
    const epoch = getAccountEpoch()
    inFlight.current = true
    setBusy(copy ? 'removing' : 'saving')
    setError('')
    let saved = false
    try {
      saved = await useEtebaseStore.getState().setOfflineCopy(!copy)
    } catch { /* Report storage refusal without exposing session details. */ }
    finally {
      inFlight.current = false
      if (isCurrentAccountEpoch(epoch) && useEtebaseStore.getState().account === account) {
        setBusy(null)
        if (!saved) setError(copy
          ? 'Could not confirm removal. Close other SilentSuite tabs and reopen this one.'
          : 'Could not save an offline copy. Check your connection and browser storage, then try again.')
      }
    }
  }

  const domains = ['etebase.vevent', 'etebase.vtodo', 'etebase.vcard']
  if (notes) domains.push('etebase.md.note')
  const last = Math.min(...domains.map(domain => copy?.saved[domain] ?? 0))
  const status = changed ? 'The offline copy changed in another tab. Reopen SilentSuite to update this setting.'
    : busy ? (busy === 'removing' ? 'Removing offline copy…' : 'Saving your offline copy…')
    : !copy ? ''
    : !online ? 'Offline. Showing the last saved data.'
    : last ? 'Offline copy ready.'
    : syncing ? 'Saving your offline copy…'
    : 'Offline copy incomplete. Check your connection and storage, then reopen SilentSuite.'

  return (
    <div className="space-y-3 rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-4">
      <div className="flex items-center justify-between gap-4">
        <label htmlFor="offline-copy" className="font-medium text-[rgb(var(--foreground))]">Keep an offline copy on this device</label>
        <input id="offline-copy" type="checkbox" role="switch" checked={!!copy && !changed}
          disabled={!!busy || changed} onChange={() => { void toggle() }} aria-describedby="offline-copy-description"
          className="h-5 w-5 shrink-0 accent-emerald-600 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-500" />
      </div>
      <p id="offline-copy-description" className="text-sm text-[rgb(var(--muted))]">
        Save an encrypted copy in this browser. Anyone using this browser profile can open your data without signing in again.
        Offline data may be out of date. Signing out removes the copy.
      </p>
      {status && <p role="status" className="text-sm text-[rgb(var(--muted))]">
        {status}{!!copy && !changed && !busy && (last ? ' Last synced ' + new Date(last).toLocaleString() + '.' : !online && ' Some data is missing.')}
      </p>}
      {error && <p role="alert" className="text-sm text-[rgb(var(--foreground))]">{error}</p>}
    </div>
  )
}
