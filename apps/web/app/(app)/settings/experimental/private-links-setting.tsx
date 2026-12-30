'use client'

import { useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import { isDesktopBundle } from '@/app/lib/desktop-bundle'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { isIOSStore } from '@/app/lib/ios-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useExperimentalStore } from '@/app/stores/use-experimental-store'

const browserOnly = !isDesktopBundle && !isAndroidBundle && !isIOSStore

function usePrivateLinks() {
  const fingerprint = useEtebaseStore(s => s.accountFingerprint)
  const enabled = useExperimentalStore(s => browserOnly && s.hydrated && !!fingerprint && s.privateLinksAccounts.includes(fingerprint))
  useEffect(() => { useExperimentalStore.getState().hydrate() }, [])
  return { fingerprint, enabled }
}

export function PrivateLinksSetting() {
  const t = useTranslations('Experiments')
  const { enabled, fingerprint } = usePrivateLinks()
  const [failed, setFailed] = useState(false)
  if (!browserOnly || !fingerprint) return null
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
      {failed && <p role="alert">{t('iosFilesFailed')}</p>}
    </div>
  )
}
