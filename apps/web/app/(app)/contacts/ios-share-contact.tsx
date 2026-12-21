'use client'

import type { Contact } from '@silentsuite/core'
import { useTranslations } from 'next-intl'
import { useState } from 'react'
import { useIOSFiles } from '@/app/hooks/use-ios-files'

type Share = { postMessage: (contact: { name: string; phones: string[]; emails: string[] }) => Promise<boolean> }

export function IOSShareContact({ contact }: { contact: Contact }) {
  const { enabled } = useIOSFiles()
  const t = useTranslations('Experiments')
  const [failed, setFailed] = useState(false)
  if (!enabled) return null

  async function share() {
    const host = window as Window & { webkit?: { messageHandlers?: { shareContact?: Share } } }
    try {
      const shown = await host.webkit?.messageHandlers?.shareContact?.postMessage({
        name: contact.displayName,
        phones: contact.phones.map(p => p.value).filter(Boolean),
        emails: contact.emails.map(e => e.value).filter(Boolean),
      })
      setFailed(!shown)
    } catch { setFailed(true) }
  }
  return (
    <>
      <button type="button" className="min-h-11 text-sm font-medium text-[rgb(var(--primary-text))]" onClick={share}>
        {t('iosShareContact')}
      </button>
      {failed && <p role="alert">{t('iosShareFailed')}</p>}
    </>
  )
}
