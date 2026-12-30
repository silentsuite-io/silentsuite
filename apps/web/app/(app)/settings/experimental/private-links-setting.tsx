'use client'

import { useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import { getAccountEpoch } from '@/app/lib/account-epoch'
import { onCountChange } from '@/app/lib/offline-queue'
import { discardLinkChanges, pendingLinkChanges } from '@/app/lib/note-contact-links/offline'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useExperimentalStore } from '@/app/stores/use-experimental-store'

function usePrivateLinks() {
  const fingerprint = useEtebaseStore(s => s.accountFingerprint)
  const enabled = useExperimentalStore(s => s.hydrated && !!fingerprint && s.privateLinksAccounts.includes(fingerprint))
  useEffect(() => { useExperimentalStore.getState().hydrate() }, [])
  return { fingerprint, enabled }
}

export function PrivateLinksSetting() {
  const t = useTranslations('Experiments')
  const { enabled, fingerprint } = usePrivateLinks()
  const [failed, setFailed] = useState(false)
  const [batch, setBatch] = useState<{ account: string; epoch: number; records: { id: string; rev?: number }[] }>()
  useEffect(() => {
    if (!fingerprint || !navigator.locks || !globalThis.indexedDB) return
    const epoch = getAccountEpoch()
    let active = true
    const update = () => void pendingLinkChanges(fingerprint, epoch).then(records => {
      if (active) setBatch({ account: fingerprint, epoch, records })
    }).catch(() => { if (active) setFailed(true) })
    update()
    const unsubscribe = onCountChange(update)
    return () => { active = false; unsubscribe() }
  }, [fingerprint])
  if (!fingerprint) return null
  return (
    <div className="rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-4">
      <label className="flex items-center justify-between gap-4 font-medium">
        {t('privateLinks')}
        <input type="checkbox" role="switch" checked={enabled} className="h-5 w-5 shrink-0 accent-emerald-600"
          onChange={() => {
            try {
              useExperimentalStore.getState().setPrivateLinksEnabled(fingerprint, !enabled)
              setFailed(false)
            } catch { setFailed(true) }
          }} />
      </label>
      {batch?.account === fingerprint && batch.records.length > 0 && (
        <button type="button" className="mt-3 text-sm underline" onClick={async () => {
          if (!window.confirm(t('confirmDiscardLinks'))) return
          try {
            await discardLinkChanges(fingerprint, batch.epoch, batch.records)
            const { useNoteContactLinkStore } = await import('@/app/stores/use-note-contact-link-store')
            await useNoteContactLinkStore.getState().refresh()
            setFailed(false)
          } catch { setFailed(true) }
        }}>{t('discardLinks')}</button>
      )}
      {failed && <p role="alert">{t('iosFilesFailed')}</p>}
    </div>
  )
}
