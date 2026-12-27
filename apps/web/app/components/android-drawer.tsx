'use client'

import { useEffect, useRef } from 'react'
import { usePathname, useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { useSyncStore } from '@/app/stores/use-sync-store'
import { Layers, LogOut, RefreshCw, Settings, X } from 'lucide-react'
import { useNotesEnabled } from '@/app/hooks/use-notes-enabled'
import { useAndroidOverlayBack } from '@/app/lib/use-android-overlay-back'
import { StatusDot, systemTone, useNavigationStatus, worseTone, type SyncTone } from './android-sync-status'
import { collectionLabels, openCollectionMenu, useCollectionType } from './collection-menu'
import { androidNavItems, isAndroidNavItemActive } from './navigation-items'

const row = 'flex min-h-12 w-full items-center gap-3 rounded-xl px-3 py-2 text-left text-sm font-medium transition-colors motion-reduce:transition-none hover:bg-[rgb(var(--surface))] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--focus-ring))]'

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
  const collection = useCollectionType()
  const collections = useTranslations('Collections')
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
  const destination = useRef<(() => void) | null>(null)
  const closing = useRef(false)
  const touch = useRef<{ x: number, y: number } | null>(null)

  async function dismiss() {
    const node = dialog.current
    if (!node || closing.current) return false
    closing.current = true
    node.classList.remove('drawer-visible')
    // Keep the modal (including its focus trap) mounted through the exit transition.
    const slide = node.getAnimations?.().find(animation => 'transitionProperty' in animation && animation.transitionProperty === 'transform')
    if (slide) await slide.finished.catch(() => {})
    if (!node.isConnected) return false
    close()
    destination.current?.()
    return true
  }
  useAndroidOverlayBack(true, dismiss)
  useEffect(() => {
    const node = dialog.current!
    if (node.showModal) node.showModal()
    else node.open = true
    // Establish the offscreen position before starting the transition.
    node.getBoundingClientRect()
    node.classList.add('drawer-visible')
    return () => node.close?.()
  }, [])

  function navigate(event: React.MouseEvent<HTMLAnchorElement>) {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    if (closing.current || destination.current) return
    const href = event.currentTarget.getAttribute('href')!
    destination.current = () => router.push(href)
    window.history.back()
  }

  return (
    <dialog ref={dialog} onCancel={event => { event.preventDefault(); void dismiss() }}
      onTouchStart={event => {
        const point = event.touches[0]
        touch.current = point && event.touches.length === 1 ? { x: point.clientX, y: point.clientY } : null
      }}
      onTouchEnd={event => {
        const start = touch.current
        const end = event.changedTouches[0]
        touch.current = null
        if (!start || !end) return
        const distance = start.x - end.clientX
        if (distance > 56 && distance > Math.abs(start.y - end.clientY) * 2) void dismiss()
      }} aria-label={t('mobileNavigation')}
      onClick={event => { if (event.target === event.currentTarget) void dismiss() }}
      className="android-drawer m-0 h-full max-h-full w-[min(20rem,88vw)] max-w-none bg-[rgb(var(--background))] p-0 text-[rgb(var(--foreground))] shadow-xl backdrop:bg-[rgb(var(--background))]/80">
      <div className="flex min-h-full flex-col px-3 pb-[calc(1rem+var(--android-bottom,0px))] pt-2">
        <div className="mb-3 flex items-center gap-3 border-b border-[rgb(var(--border))] pb-3 pl-2 pt-1">
          <span aria-hidden="true" className="grid h-11 w-11 shrink-0 place-items-center rounded-full border border-[rgb(var(--primary))]/35 bg-[rgb(var(--primary))]/15 text-base font-bold text-[rgb(var(--primary-text))]">
            {email?.trim().charAt(0).toUpperCase() || 'S'}
          </span>
          <div className="min-w-0 flex-1">
            <div className="truncate text-sm font-semibold text-[rgb(var(--foreground))]">SilentSuite.io</div>
            {email && <bdi className="block truncate text-xs text-[rgb(var(--muted))]">{email}</bdi>}
          </div>
          <button type="button" className="grid h-12 w-12 shrink-0 place-items-center rounded-xl transition-colors motion-reduce:transition-none hover:bg-[rgb(var(--surface))] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--focus-ring))]" aria-label={t('closeMenu')} onClick={dismiss}>
            <X size={18} />
          </button>
        </div>
        <nav aria-label={t('mobileNavigation')} className="space-y-1">
          {androidNavItems(notes).filter(item => item.labelKey !== 'settings').map(({ labelKey, icon: Icon, href }) => {
            const status = detail(labelKey)
            return (
              <a key={labelKey} href={href} onClick={navigate} aria-label={t(labelKey)} aria-describedby={`menu-${labelKey}-status`} aria-current={isAndroidNavItemActive(pathname, href) ? 'page' : undefined}
                className={row + ' aria-[current=page]:bg-[rgb(var(--primary))]/15 aria-[current=page]:text-[rgb(var(--primary-text))]'}>
                <Icon size={19} className="shrink-0" />
                <span className="min-w-0 flex-1">{t(labelKey)}</span>
                <span id={`menu-${labelKey}-status`} className="sr-only">{status?.[1]}</span>
                {status && <StatusDot tone={status[0]} />}
              </a>
            )
          })}
          {/* Tasks can still be in the app while Android waits for permission. The mounted page decides. */}
          {collection && (
            <button type="button" className={row + ' md:hidden'} aria-haspopup="dialog" onClick={() => {
              if (closing.current || destination.current) return
              destination.current = () => openCollectionMenu(collection)
              window.history.back()
            }}>
              <Layers size={19} className="shrink-0" />{collections(collectionLabels[collection])}
            </button>
          )}
          <div className="my-2 border-t border-[rgb(var(--border))] pt-2">
            <a href="/settings/" onClick={navigate} className={row} aria-current={pathname.startsWith('/settings') ? 'page' : undefined}>
              <Settings size={19} className="shrink-0" />{t('settings')}
            </a>
          </div>
        </nav>
        <a href="/settings/android/#system-sync" onClick={navigate} className={row + ' mt-1'}>
          <RefreshCw size={19} className="shrink-0" />{t('syncOverview')}
        </a>
        <div className="mt-auto border-t border-[rgb(var(--border))] pt-2">
          <button type="button" className={row + ' text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))]'} onClick={async () => { if (!destination.current && await dismiss()) signOut() }}>
            <LogOut size={19} className="shrink-0" />{android('signOut')}
          </button>
        </div>
      </div>
    </dialog>
  )
}
