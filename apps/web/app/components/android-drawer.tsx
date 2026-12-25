'use client'

import { useEffect, useRef } from 'react'
import { usePathname, useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { useSyncStore } from '@/app/stores/use-sync-store'
import { LogOut, RefreshCw, Settings, X } from 'lucide-react'
import { useNotesEnabled } from '@/app/hooks/use-notes-enabled'
import { useAndroidOverlayBack } from '@/app/lib/use-android-overlay-back'
import { StatusDot, systemTone, useNavigationStatus, worseTone, type SyncTone } from './android-sync-status'
import { openSyncOverview } from './android-tabs'
import { androidNavItems, isAndroidNavItemActive } from './navigation-items'

const row = 'flex min-h-12 w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-sm font-medium hover:bg-[rgb(var(--surface))] focus-visible:ring-2 focus-visible:ring-emerald-500'

export function AndroidDrawer({ email, close, signOut }: {
  email?: string
  close: () => void
  signOut: () => void
}) {
  const t = useTranslations('Navigation')
  const android = useTranslations('AndroidSettings')
  const router = useRouter()
  const pathname = usePathname()
  const notes = useNotesEnabled()
  const data = useNavigationStatus()
  const system = useTranslations('SystemSync')
  const status = useSyncStore(s => s.syncStatus)
  const warning = useSyncStore(s => s.partialLoad || s.heldQueueCount > 0 || s.pendingQueueCount > 0)
  const last = useSyncStore(s => s.lastSyncedAt)
  const [appTone, appState]: [SyncTone, string] = status === 'synced'
    ? warning ? ['attention', t('attention')]
      : last ? ['synced', system('status.SYNCED')] : ['off', system('status.NEVER_SYNCED')]
    : status === 'syncing' ? ['busy', system('status.SYNCING')]
    : status === 'offline' ? ['off', t('offline')] : ['attention', t('syncFailed')]

  /** The dot, and the same status in words for screen readers. */
  function detail(key: string): [SyncTone, string] | null {
    if (key === 'notes') return [notes ? appTone : 'off', t('webOnly') + ' · ' + (notes ? appState : t('off'))]
    if (!data || !(key === 'calendar' || key === 'contacts' || key === 'tasks')) return null
    const { mode, label = 'CHECKING' } = data[key]
    if (mode === 'webOnly') return [appTone, t(mode) + ' · ' + appState]
    const device = system(`status.${label}`)
    if (mode === 'androidOnly') return [systemTone(label), t(mode) + ' · ' + device]
    return [worseTone(appTone, systemTone(label)), device === appState ? t(mode) + ' · ' + device
      : `${t('webOnly')} · ${appState}, ${t('androidOnly')} · ${device}`]
  }
  const dialog = useRef<HTMLDialogElement>(null)
  // Rewind the drawer's history entry before navigating, just like Android search.
  const destination = useRef<string | null>(null)
  useAndroidOverlayBack(true, () => {
    close()
    if (destination.current) router.push(destination.current)
  })
  useEffect(() => {
    const node = dialog.current!
    if (node.showModal) node.showModal()
    else node.open = true
    return () => node.close?.()
  }, [])

  function navigate(event: React.MouseEvent<HTMLAnchorElement>) {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    if (destination.current) return
    destination.current = event.currentTarget.getAttribute('href')
    window.history.back()
  }

  // The backdrop fades to the page color, not black: Android's system bars lie outside the web
  // page and keep that color, so a dark backdrop would leave a band above and below it.
  return (
    <dialog ref={dialog} onCancel={close} aria-label={t('mobileNavigation')}
      onClick={event => { if (event.target === event.currentTarget) close() }}
      className="m-0 h-full max-h-full w-[min(20rem,88vw)] max-w-none bg-[rgb(var(--background))] p-0 text-[rgb(var(--foreground))] shadow-xl backdrop:bg-[rgb(var(--background))]/80">
      <div className="min-h-full px-3 pb-4 pt-1">
        <div className="mb-3 flex items-start justify-between gap-2 pl-3 pt-2">
          <div className="min-w-0">
            <div className="flex items-center gap-2 py-1 font-semibold">
              <span aria-hidden="true" className="h-8 w-8 shrink-0 bg-contain bg-no-repeat" style={{ backgroundImage: "url('/logo-shield.svg')" }} />
              SilentSuite.io
            </div>
            <bdi className="block break-words text-sm text-[rgb(var(--muted))]">{email}</bdi>
          </div>
          <button type="button" className="grid h-11 w-11 shrink-0 place-items-center" aria-label={t('closeMenu')} onClick={close}>
            <X size={18} />
          </button>
        </div>
        <nav aria-label={t('mobileNavigation')}>
          {androidNavItems(notes).filter(item => item.labelKey !== 'settings').map(({ labelKey, icon: Icon, href }) => {
            const status = detail(labelKey)
            return (
              <a key={labelKey} href={href} onClick={navigate} aria-label={t(labelKey)} aria-describedby={`menu-${labelKey}-status`} aria-current={isAndroidNavItemActive(pathname, href) ? 'page' : undefined}
                className={row + ' aria-[current=page]:bg-[rgb(var(--primary))]/10 aria-[current=page]:text-[rgb(var(--primary-text))]'}>
                <Icon size={19} className="shrink-0" />
                <span className="min-w-0 flex-1">{t(labelKey)}</span>
                <span id={`menu-${labelKey}-status`} className="sr-only">{status?.[1]}</span>
                {status && <StatusDot tone={status[0]} />}
              </a>
            )
          })}
          <a href="/settings/" onClick={navigate} className={row + ' mt-3'} aria-current={pathname.startsWith('/settings') ? 'page' : undefined}>
            <Settings size={19} />{t('settings')}
          </a>
        </nav>
        <button type="button" className={row} onClick={() => { close(); void openSyncOverview(android('controlUnavailable')) }}>
          <RefreshCw size={19} className="shrink-0" />{t('syncOverview')}
        </button>
        <button type="button" className={row} onClick={() => { close(); signOut() }}>
          <LogOut size={19} />{android('signOut')}
        </button>
      </div>
    </dialog>
  )
}
