'use client'

import { useTheme } from 'next-themes'
import { usePhoneLayout } from '@/app/hooks/use-match-media'
import { isIOSStore } from '@/app/lib/ios-store'
import { useEffect, useRef, useState } from 'react'
import { usePathname } from 'next/navigation'
import { DesktopBrowserLink } from '@/app/components/desktop-browser-link'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { useTranslations } from 'next-intl'
import { collectionLabels, openCollectionMenu, useCollectionType } from './collection-menu'
import { OpeningStatus } from './workspace-opening'
import { AndroidDrawer } from './android-drawer'
import { AndroidSearch } from './android-search'
import { PremiumButton } from './premium-offer'
import { AndroidSignOutReview } from './android-sign-out-review'
import { connectAndroidSettings } from '@/app/lib/android-settings-channel'
import { Ellipsis, LogOut, Menu, Settings, Lock, UserRound } from 'lucide-react'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { ThemeToggle } from '@/app/components/theme-toggle'
import { SyncIndicator } from '@/app/components/SyncIndicator'
import { SignOutDialog } from '@/app/components/SignOutDialog'
import { watchDeviceSignOutSync } from '@/app/lib/android-device-sign-out'
import {
  captureSignOutAccount,
  isSignOutAccountCurrent,
  readLocalOnlyChanges,
  type LocalOnlyChanges,
  type SignOutAccount,
} from '@/app/lib/local-only-changes'

// Route names come from the same Navigation keys as the sidebar, so both speak one language.
const titleKeys: Record<string, 'calendar' | 'tasks' | 'notes' | 'contacts' | 'settings'> = {
  '/calendar': 'calendar',
  '/tasks': 'tasks',
  '/notes': 'notes',
  '/contacts': 'contacts',
  '/settings': 'settings',
}

export function Header() {
  const phone = usePhoneLayout()
  const drawer = isAndroidBundle || phone
  const { resolvedTheme } = useTheme()
  useEffect(() => {
    if (!phone || isAndroidBundle || !resolvedTheme) return
    // An explicit workspace theme may differ from the phone's system theme.
    const color = document.createElement('meta')
    color.name = 'theme-color'
    color.content = resolvedTheme === 'dark' ? '#0a1018' : '#fcfdff'
    document.head.prepend(color)
    return () => color.remove()
  }, [phone, resolvedTheme])
  const pathname = usePathname()
  const t = useTranslations('Navigation')
  const chrome = useTranslations('SharedChrome')
  const { user, logout } = useAuthStore()
  const collection = useCollectionType()
  const collections = useTranslations('Collections')
  const [menuOpen, setMenuOpen] = useState(false)
  // Changes only on this device that a sign-out would delete, counted for this account.
  const [deviceReview, setDeviceReview] = useState<SignOutAccount | null>(null)
  const [signOutCheck, setSignOutCheck] = useState<{ account: SignOutAccount; changes: LocalOnlyChanges | null } | null>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuItemsRef = useRef<(HTMLAnchorElement | HTMLButtonElement | null)[]>([])

  const titleKey = Object.entries(titleKeys).find(([path]) =>
    pathname.startsWith(path)
  )?.[1]
  const wrapHeader = collection || titleKey === 'settings'
  const title = titleKey ? t(titleKey) : 'SilentSuite'

  // L-01: Page titles are set via useEffect rather than Next.js metadata API because
  // this app uses a client-side layout with 'use client' throughout the (app) route group.
  // The Header component already knows the current route via usePathname(), making this
  // the natural place to manage document.title. Moving to the metadata API would require
  // refactoring the entire layout hierarchy to support server components.
  useEffect(() => {
    document.title = titleKey ? `${title} | SilentSuite` : 'SilentSuite'
  }, [title, titleKey])

  useEffect(() => {
    function handleClick(e: MouseEvent) {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false)
      }
    }
    document.addEventListener('mousedown', handleClick)
    return () => document.removeEventListener('mousedown', handleClick)
  }, [])

  useEffect(() => { setMenuOpen(false) }, [drawer])

  // Auto-focus first menu item on open
  useEffect(() => {
    if (menuOpen) {
      requestAnimationFrame(() => menuItemsRef.current.find(Boolean)?.focus())
    }
  }, [menuOpen])

  // Log out deletes this device's offline changes and the note text held in this
  // browser's tabs, so it counts them first; a count that fails counts as having
  // changes (#1113 D1).
  const logoutCheckRunning = useRef(false)
  // A native Sync now returns to the web review. Never replace a review already in progress.
  useEffect(() => isAndroidBundle ? watchDeviceSignOutSync(account => setDeviceReview(previous => previous ?? account)) : undefined, [])
  const handleLogout = async () => {
    if (logoutCheckRunning.current) return
    logoutCheckRunning.current = true
    try {
      if (isAndroidBundle) {
        // Standalone web sessions without a native settings channel keep browser logout.
        const client = connectAndroidSettings()
        if (client) {
          client.close()
          setDeviceReview(captureSignOutAccount())
          return
        }
      }
      const account = captureSignOutAccount()
      const changes = await readLocalOnlyChanges(account)
      if (!isSignOutAccountCurrent(account)) return
      if (changes?.count === 0) {
        await logout()
        return
      }
      setSignOutCheck({ account, changes })
    } finally {
      logoutCheckRunning.current = false
    }
  }

  const handleMenuKeyDown = (e: React.KeyboardEvent) => {
    const items = menuItemsRef.current.filter(Boolean) as HTMLElement[]
    const idx = items.indexOf(document.activeElement as HTMLElement)
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      items[(idx + 1) % items.length]?.focus()
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      // -1 is the menu itself, focused by a click on the email address.
      items[(Math.max(idx, 0) - 1 + items.length) % items.length]?.focus()
    } else if (e.key === 'Home') {
      e.preventDefault()
      items[0]?.focus()
    } else if (e.key === 'End') {
      e.preventDefault()
      items[items.length - 1]?.focus()
    } else if (e.key === 'Escape') {
      e.preventDefault()
      triggerRef.current?.focus()
      setMenuOpen(false)
    }
  }

  // The sidebars can leave a tablet header narrower than a phone. Size the extra
  // labels against the header so the menu always fits in the remaining space.
  return (
    <header className={`relative z-40 [container-type:inline-size] flex shrink-0 items-center justify-between gap-2 ${wrapHeader ? 'max-md:flex-wrap max-md:h-auto max-md:min-h-11 max-md:gap-0 max-md:px-1' : ''} ${drawer ? 'h-11 px-1' : 'h-12 px-4'} bg-[rgb(var(--background))]/95 backdrop-blur-sm`}>

      <div className="flex min-w-0 items-center gap-2 max-md:gap-1">
        {drawer && <button type="button" className="grid h-11 w-11 shrink-0 place-items-center rounded-lg hover:bg-[rgb(var(--surface))]"
          aria-label={chrome('userMenu')} ref={triggerRef} aria-haspopup="dialog" aria-expanded={menuOpen} onClick={() => setMenuOpen(true)}>
          <Menu size={19} />
        </button>}
        <h1 className={`truncate text-sm text-[rgb(var(--foreground))] ${drawer ? 'font-medium' : 'font-semibold'}`}>
          {title}
        </h1>
        <span
          role="img"
          aria-label={chrome('e2eEncrypted')}
          className="flex shrink-0 text-success-500"
        >
          <Lock aria-hidden="true" className="h-4 w-4" />
        </span>
        {isAndroidBundle && <span className="workspace-shell-status"><OpeningStatus /></span>}
      </div>

      {drawer && menuOpen && <AndroidDrawer email={user?.email} close={() => { setMenuOpen(false); triggerRef.current?.focus() }} signOut={handleLogout} />}
      <div className={`workspace-actions ml-auto flex items-center gap-1 max-md:gap-0 ${wrapHeader ? 'max-md:flex-wrap max-md:justify-end' : ''}`}>
        <PremiumButton />
        {drawer && titleKey && <AndroidSearch key={pathname} page={titleKey} />}
        <SyncIndicator />
        {!drawer && <ThemeToggle />}

        {/* User menu */}
        {!drawer && <div ref={menuRef} className="md:relative">
          <button
            ref={triggerRef}
            // Keep a pointer click on the trigger from closing on blur and reopening on click.
            onMouseDown={(event) => { if (menuOpen) event.preventDefault() }}
            onClick={() => setMenuOpen(!menuOpen)}
            className="flex items-center gap-1 rounded-md max-md:min-w-[44px] max-md:justify-center md:px-2 py-1.5 min-h-[44px] md:min-h-0 text-sm text-[rgb(var(--foreground))] hover:bg-[rgb(var(--surface))] focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 focus-visible:ring-offset-2 transition-colors"
            aria-label={chrome('userMenu')}
            // Also beside the address, which says whose menu it is but not what it opens.
            data-hover-text={menuOpen ? '' : chrome('userMenu')}
            aria-haspopup="true"
            aria-expanded={menuOpen}
          >
            <span className="hidden max-w-[140px] truncate text-xs text-[rgb(var(--muted))] [@container(min-width:38rem)]:inline">
              {user?.email}
            </span>
            {collection && <UserRound className="h-5 w-5 md:hidden" />}
            <Menu className={`h-4 w-4 text-[rgb(var(--muted))] ${collection ? 'hidden md:block' : ''}`} />
          </button>

          {menuOpen && (
            <div
              className="absolute right-0 top-full z-[100] mt-1 w-48 max-md:max-w-full rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--background))] py-1 shadow-lg focus:outline-none"
              role="menu"
              // Focusable, so a click on the email address keeps focus inside and the menu open.
              tabIndex={-1}
              aria-label={chrome('userMenu')}
              onKeyDown={handleMenuKeyDown}
              onBlur={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget)) setMenuOpen(false)
              }}
            >
              <div className="border-b border-[rgb(var(--border))] px-3 py-2">
                <p className="truncate text-xs text-[rgb(var(--muted))]">
                  {user?.email}
                </p>
              </div>
              <DesktopBrowserLink
                ref={(el) => { menuItemsRef.current[0] = el }}
                href={isIOSStore ? "/settings" : "/settings/account"}
                onClick={() => setMenuOpen(false)}
                role="menuitem"
                tabIndex={-1}
                className="flex w-full items-center gap-2 px-3 py-2 text-sm text-[rgb(var(--foreground))] hover:bg-[rgb(var(--surface))] focus:bg-[rgb(var(--surface))] focus:outline-none transition-colors"
              >
                <Settings className="h-4 w-4" />
                {chrome('accountSettings')}
              </DesktopBrowserLink>
              <button
                ref={(el) => { menuItemsRef.current[2] = el }}
                onClick={() => {
                  setMenuOpen(false)
                  void handleLogout()
                }}
                role="menuitem"
                tabIndex={-1}
                className="flex w-full items-center gap-2 px-3 py-2 text-sm text-[rgb(var(--foreground))] hover:bg-[rgb(var(--surface))] focus:bg-[rgb(var(--surface))] focus:outline-none transition-colors"
              >
                <LogOut className="h-4 w-4" />
                {chrome('logOut')}
              </button>
            </div>
          )}
        </div>}
        {/* The open note supplies a single menu including notebook management. */}
        <div id="phone-note-actions" className="empty:hidden md:hidden [&:not(:empty)+button]:hidden" />
        {collection && (
          <button type="button" className="grid h-[44px] w-[44px] shrink-0 place-items-center rounded-lg md:hidden"
            aria-label={collections(collectionLabels[collection])} aria-haspopup="dialog" onClick={() => openCollectionMenu(collection)}>
            <Ellipsis size={21} />
          </button>
        )}
      </div>
      {deviceReview && <AndroidSignOutReview account={deviceReview} onClose={() => setDeviceReview(null)} />}
      {signOutCheck && (
        <SignOutDialog
          account={signOutCheck.account}
          changes={signOutCheck.changes}
          onLogout={logout}
          onClose={() => setSignOutCheck(null)}
        />
      )}
    </header>
  )
}
