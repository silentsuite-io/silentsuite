'use client'

import Link from 'next/link'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useState, type ReactNode } from 'react'
import { useNotesEnabled } from '@/app/hooks/use-notes-enabled'
import { verifiedNativeOrigin } from './control'
import { setSharingPreference, useCanShare, useExternalSharingEnabled, useHydratedNativeAccount, useOutboundSession, useOutboundStatus } from './session'

const manageButton = 'max-md:min-h-[44px] inline-flex items-center rounded-lg border border-[rgb(var(--border))] px-3 py-1.5 text-xs font-medium text-[rgb(var(--primary-text))] hover:bg-[rgb(var(--surface))]'

export type ExternalShareOptions = { pairing: boolean; protocols: string }

export function ExternalSharingLink({ children }: { children?: (options?: ExternalShareOptions) => ReactNode }) {
  const session = useOutboundSession()
  const enabled = useExternalSharingEnabled(session)
  const status = useOutboundStatus(session)
  const canShare = useCanShare(enabled)
  const notesEnabled = useNotesEnabled()
  if (!enabled || status?.availability !== 'ready') return children?.() ?? null
  const protocols = ['CalDAV']
  if (status.kinds?.includes('contacts')) protocols.push('CardDAV')
  if (notesEnabled && status.kinds?.includes('notes')) protocols.push('WebDAV')
  return <>
    {children?.(canShare ? { pairing: !!status.agentPairing && !!status.kinds, protocols: protocols.join(' / ') } : undefined)}
    <Link className={manageButton} href="/settings/external-sharing">Manage external shares</Link>
  </>
}

export function ExternalSharingSetting() {
  const account = useHydratedNativeAccount()
  const free = useAuthStore(s => s.hostedPlan === 'free')
  if (free) return <Link className={manageButton} href="/settings/external-sharing">Manage existing shares</Link>
  if (!account || !verifiedNativeOrigin(account.serverUrl)) return <SharingPreference checked={false} />
  return <AccountSharingPreference />
}

function AccountSharingPreference() {
  const session = useOutboundSession()
  const enabled = useExternalSharingEnabled(session)
  const [failed, setFailed] = useState(false)
  const toggle = () => {
    if (!session) return
    setFailed(false)
    try { setSharingPreference(session, !enabled) }
    catch { setFailed(true) }
  }
  return <SharingPreference checked={enabled} toggle={session ? toggle : undefined} failed={failed} />
}

function SharingPreference({ checked, toggle, failed }: { checked: boolean; toggle?: () => void; failed?: boolean }) {
  return (
    <div className="space-y-3 rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-4">
      <div className="flex items-center justify-between gap-4">
        <label htmlFor="external-calendar-sharing" className="font-medium text-[rgb(var(--foreground))]">External sharing</label>
        <input id="external-calendar-sharing" type="checkbox" role="switch" checked={checked} onChange={toggle}
          disabled={!toggle} aria-describedby="external-calendar-sharing-description"
          className="h-5 w-5 shrink-0 accent-emerald-600 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2" />
      </div>
      <p id="external-calendar-sharing-description" className="text-sm text-[rgb(var(--muted))]">
        Share calendars, task lists, address books or notebooks with an app or AI agent. Shared items are not end-to-end encrypted.
        This setting applies to this account in this browser.
        Turning it off pauses updates from this browser. You can revoke each share below.
      </p>
      {failed && <p role="alert" className="text-sm">Could not save this setting in your browser.</p>}
      {toggle && <Link className={manageButton} href="/settings/external-sharing">
        Manage existing shares
      </Link>}
    </div>
  )
}
