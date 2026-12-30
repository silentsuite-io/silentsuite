'use client'

import { isIOSStore } from '@/app/lib/ios-store'
import { useEffect, type FocusEvent } from 'react'
import Link from 'next/link'
import { BrandName } from '@/app/components/brand-name'
import { usePaneResize } from './pane-resizer'
import { DesktopBrowserLink } from '@/app/components/desktop-browser-link'
import { usePathname } from 'next/navigation'
import { useTranslations } from 'next-intl'
import {
  Settings,
  Shield,
  ChevronLeft,
  ChevronRight,
} from 'lucide-react'
import { useSidebarStore, initializeSidebar } from '@/app/stores/use-sidebar-store'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { isSelfHosted } from '@/app/lib/self-hosted'
import { MiniCalendar } from '@/app/(app)/calendar/components/MiniCalendar'
import { CalendarListPanel } from '@/app/components/CalendarListPanel'
import { TaskListPanel } from '@/app/components/TaskListPanel'
import { ContactListPanel } from '@/app/components/ContactListPanel'
import { NotebookListPanel } from '@/app/components/NotebookListPanel'
import { OnboardingChecklistAt } from '@/app/components/OnboardingChecklist'
import { TrialStatusLink } from '@/app/components/trial-status-link'
import { usePreferencesSyncStore } from '@/app/stores/use-preferences-sync-store'
import { useNotesEnabled } from '@/app/hooks/use-notes-enabled'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { useAndroidPresentation } from '@/app/lib/android-presentation'
import { androidNavItems, browserDataNavItems, isAndroidNavItemActive } from './navigation-items'

// Firefox can leave a keyboard-focused control with the top of its focus ring outside the scroll
// area, whatever the scroll padding. A clicked button is not focus-visible, so it does not move.
function keepFocusInView(event: FocusEvent<HTMLElement>) {
  try {
    if (!event.target.matches(':focus-visible')) return
  } catch {
    // Older webviews handle focus scrolling natively.
    return
  }
  event.target.scrollIntoView?.({ block: 'nearest' })
}

export function Sidebar() {
  const notesEnabled = useNotesEnabled()
  const t = useTranslations('Navigation')
  const { isExpanded, toggle } = useSidebarStore()
  const { width, handle } = usePaneResize({
    pane: 'navigation', label: t('mainNavigation'), defaultWidth: 240, minWidth: 208, maxWidth: 400, reserve: 528,
  })
  const pathname = usePathname()
  // The hosted app's admin page is for silentsuite.io, so own-server accounts get no link to it there.
  const isAdmin = useAuthStore((s) => s.user?.isAdmin && s.user.id !== 'self-hosted') || isSelfHosted
  const preferenceStatus = usePreferencesSyncStore((state) => state.status)
  const preferencesTerminal = preferenceStatus === 'ready' || preferenceStatus === 'unavailable' || preferenceStatus === 'failed'
  const presentation = useAndroidPresentation()
  const navItems = isAndroidBundle ? androidNavItems(notesEnabled) : browserDataNavItems.filter(({ href }) => href !== '/notes' || notesEnabled)

  useEffect(() => {
    initializeSidebar()
  }, [])

  return (
    <nav
      aria-label={t('mainNavigation')}
      className="relative hidden shrink-0 md:flex flex-col pb-[var(--android-bottom,0px)] bg-[rgb(var(--surface))] z-[41] overflow-visible"
      style={{ width: isExpanded ? width : 56 }}
    >
      {/* Logo */}
      <div className={`flex h-12 items-center gap-2 overflow-hidden px-3${isExpanded ? ' shrink-0' : ''}`}>
        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg">
          <span className="h-8 w-8 bg-contain bg-center bg-no-repeat" style={{ backgroundImage: "url('/logo-shield.svg')" }} aria-hidden="true" />
        </div>
        {isExpanded && (
          <span className="truncate text-sm font-semibold tracking-[-0.04em]">
            <BrandName accent="text-[rgb(var(--primary-text))]" name="text-[rgb(var(--foreground))]" />
          </span>
        )}
      </div>

      {/* Middle: it scrolls when the window is short, so the logo and the bottom section stay
          in view. Collapsed, it must not be a scroll area: that would clip the tooltips, and the
          logo row gives way instead. Leave the scrollbar clear of the inner half of the resize handle. */}
      <div
        className={`flex flex-1 flex-col${isExpanded ? ' mr-2 min-h-0 overflow-x-hidden overflow-y-auto scroll-py-1' : ''}`}
        onFocus={isExpanded ? keepFocusInView : undefined}
      >
        {/* Mini calendar (always visible) + context-aware list panel */}
        {isExpanded && (
          <div>
            {preferencesTerminal && presentation.calendar && <MiniCalendar />}
            {presentation.calendar && pathname.startsWith('/calendar') && <CalendarListPanel />}
            {presentation.tasks && pathname.startsWith('/tasks') && <TaskListPanel />}
            {notesEnabled && pathname.startsWith('/notes') && <NotebookListPanel />}
            {presentation.contacts && pathname.startsWith('/contacts') && <ContactListPanel />}
          </div>
        )}

        {/* Nav items. The bottom padding keeps the last item's focus ring inside the scroll area. */}
        <div className="mt-2 flex flex-1 flex-col gap-1 px-2 pb-1">
          {navItems.map(({ href, labelKey, icon: Icon }) => {
            const isActive = isAndroidBundle ? isAndroidNavItemActive(pathname, href) : pathname.startsWith(href)
            const label = t(labelKey)
            return (
              <Link
                key={href}
                href={href}
                className={`group relative flex items-center gap-3 rounded-md px-2 py-2 text-sm transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 focus-visible:ring-offset-2 focus-visible:ring-offset-[rgb(var(--surface))] ${
                  isActive
                    ? 'bg-[rgb(var(--primary))]/10 text-[rgb(var(--primary-text))] font-medium'
                    : 'text-[rgb(var(--muted))] hover:bg-[rgb(var(--background))] hover:text-[rgb(var(--foreground))]'
                }`}
                aria-current={isActive ? 'page' : undefined}
                aria-label={!isExpanded ? label : undefined}
              >
                <Icon className="h-5 w-5 shrink-0" />
                {isExpanded ? (
                  <span className="truncate">{label}</span>
                ) : (
                  <span className="pointer-events-none absolute left-full ml-2 z-[100] hidden whitespace-nowrap rounded-md bg-[rgb(var(--foreground))] px-2 py-1 text-xs text-[rgb(var(--background))] shadow-lg group-hover:block group-focus-within:block">
                    {label}
                  </span>
                )}
              </Link>
            )
          })}
        </div>

        {/* Onboarding checklist */}
        {isExpanded && !isAndroidBundle && !isIOSStore && <OnboardingChecklistAt width="md-up" />}
      </div>

      {/* Bottom section */}
      <div className="flex shrink-0 flex-col gap-1 border-t border-[rgb(var(--border))] px-2 py-2">
        {isAdmin && !isAndroidBundle && !isIOSStore && (
          <DesktopBrowserLink
            href="/admin"
            className={`group relative flex items-center gap-3 rounded-md px-2 py-2 text-sm transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 focus-visible:ring-offset-2 focus-visible:ring-offset-[rgb(var(--surface))] ${
              pathname.startsWith('/admin')
                ? 'bg-[rgb(var(--primary))]/10 text-[rgb(var(--primary-text))] font-medium'
                : 'text-[rgb(var(--muted))] hover:bg-[rgb(var(--background))] hover:text-[rgb(var(--foreground))]'
            }`}
            aria-current={pathname.startsWith('/admin') ? 'page' : undefined}
            aria-label={!isExpanded ? t('admin') : undefined}
          >
            <Shield className="h-5 w-5 shrink-0" />
            {isExpanded ? (
              <span className="truncate">{t('admin')}</span>
            ) : (
              <span className="pointer-events-none absolute left-full ml-2 z-[100] hidden whitespace-nowrap rounded-md bg-[rgb(var(--foreground))] px-2 py-1 text-xs text-[rgb(var(--background))] shadow-lg group-hover:block group-focus-within:block">
                {t('admin')}
              </span>
            )}
          </DesktopBrowserLink>
        )}
        {!isAndroidBundle && !isIOSStore && <TrialStatusLink expanded={isExpanded} />}
        {!isAndroidBundle && <Link
          href="/settings"
          className={`group relative flex items-center gap-3 rounded-md px-2 py-2 text-sm transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 focus-visible:ring-offset-2 focus-visible:ring-offset-[rgb(var(--surface))] ${
            pathname.startsWith('/settings')
              ? 'bg-[rgb(var(--primary))]/10 text-[rgb(var(--primary-text))] font-medium'
              : 'text-[rgb(var(--muted))] hover:bg-[rgb(var(--background))] hover:text-[rgb(var(--foreground))]'
          }`}
          aria-current={pathname.startsWith('/settings') ? 'page' : undefined}
          aria-label={!isExpanded ? t('settings') : undefined}
        >
          <Settings className="h-5 w-5 shrink-0" />
          {isExpanded ? (
            <span className="truncate">{t('settings')}</span>
          ) : (
            <span className="pointer-events-none absolute left-full ml-2 z-[100] hidden whitespace-nowrap rounded-md bg-[rgb(var(--foreground))] px-2 py-1 text-xs text-[rgb(var(--background))] shadow-lg group-hover:block group-focus-within:block">
              {t('settings')}
            </span>
          )}
        </Link>}

        <button
          onClick={toggle}
          className="flex items-center gap-3 rounded-md px-2 py-2 text-sm text-[rgb(var(--muted))] hover:bg-[rgb(var(--background))] hover:text-[rgb(var(--foreground))] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 focus-visible:ring-offset-2 focus-visible:ring-offset-[rgb(var(--surface))]"
          aria-label={isExpanded ? t('collapseSidebar') : t('expandSidebar')}
        >
          {isExpanded ? (
            <>
              <ChevronLeft className="h-5 w-5 shrink-0" />
              <span className="truncate">{t('collapse')}</span>
            </>
          ) : (
            <ChevronRight className="h-5 w-5 shrink-0" />
          )}
        </button>
      </div>
      {isExpanded && handle}
    </nav>
  )
}
