'use client'

import { useTranslations } from 'next-intl'
import { Lock, LockOpen } from 'lucide-react'
import Link from 'next/link'
import type { CalendarSession } from '../calendar-session'
import { useOwnServerLacks } from '../own-server-feature'
import { openOwnerScope, useOutboundSession, useOutboundStatus } from './session'

const TABS = [
  { id: 'people', href: '/settings/sharing' },
  { id: 'apps', href: '/settings/external-sharing?mode=dav' },
  // Without a mode the page opens on the agent code field, which pairing links rely on.
  { id: 'agents', href: '/settings/external-sharing' },
] as const

async function askSharing(session: CalendarSession) {
  const scope = openOwnerScope(session, 'manual')
  try { await scope.control.capability() }
  finally { scope.close() }
}

function EncryptionStatus({ encrypted }: { encrypted: boolean }) {
  const t = useTranslations('ExternalSharing')
  const Icon = encrypted ? Lock : LockOpen
  return <p className={`flex items-start gap-2 rounded-lg border px-3 py-2 text-sm ${encrypted
    ? 'border-emerald-600/40 bg-emerald-500/10' : 'border-amber-500/40 bg-amber-500/10'}`}>
    <Icon className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
    <span><strong className="font-medium">{t(encrypted ? 'encrypted' : 'notEncrypted')}</strong>
      {!encrypted && <span className="text-[rgb(var(--muted))]">{' · '}{t('readableCopy')}</span>}</span>
  </p>
}

/** Who to share with, and whether that keeps the data encrypted. `locked` keeps a password on screen that is shown only once. */
export function SharingTabs({ current, locked = false }: { current: typeof TABS[number]['id']; locked?: boolean }) {
  const t = useTranslations('ExternalSharing')
  const session = useOutboundSession()
  const disabled = useOutboundStatus(session)?.availability === 'disabled'
  const lacks = useOwnServerLacks(session, askSharing)
  return <div className="space-y-3">
    {!disabled && !lacks && <nav aria-label={t('sharingWith')} className="flex border-b border-[rgb(var(--border))]">
      {TABS.map(({ id, href }) => {
        const style = `-mb-px inline-flex min-h-11 items-center border-b-2 px-3 text-sm font-medium max-sm:flex-1 max-sm:justify-center max-sm:px-1 max-sm:text-center ${id === current
          ? 'border-[rgb(var(--primary-text))] text-[rgb(var(--foreground))]'
          : 'border-transparent text-[rgb(var(--muted))]'}`
        return locked && id !== current
          ? <span key={id} aria-disabled="true" className={`${style} opacity-50`}>{t(id)}</span>
          : <Link key={id} href={href} aria-current={id === current ? 'page' : undefined}
              className={`${style} hover:text-[rgb(var(--foreground))]`}>{t(id)}</Link>
      })}
    </nav>}
    {current !== 'people' && <h2 className="sr-only">{t(current)}</h2>}
    <EncryptionStatus encrypted={current === 'people'} />
  </div>
}
