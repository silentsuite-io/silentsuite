'use client'

import { saveGuide, useGuideStatus } from '@/app/lib/import-guide'
import { useState, useEffect } from 'react'
import { DesktopBrowserLink } from '@/app/components/desktop-browser-link'
import {
  Smartphone,
  Calendar,
  Users,
  CheckSquare,
  ChevronDown,
  ChevronUp,
  Check,
  X,
} from 'lucide-react'
import { useTranslations } from 'next-intl'
import { completedImports, importsChanged } from '@/app/lib/onboarding-import'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useAuthStore } from '@/app/stores/use-auth-store'

interface ChecklistItem {
  id: string
  label: string
  description: string
  icon: React.ElementType
  href?: string
  completed: boolean
}

// Tailwind's `md`, where the desktop sidebar (and its checklist) appears.
const SIDEBAR_QUERY = '(min-width: 768px)'

/**
 * Mounts the checklist only at one side of `md`. The sidebar copy (md-up) and the phone
 * settings copy (below-md) share one saved state, so they must never be mounted together:
 * a copy that still thinks the list is open would write that back over a dismissal.
 */
export function OnboardingChecklistAt({ width }: { width: 'md-up' | 'below-md' }) {
  const [wide, setWide] = useState<boolean | null>(null)

  useEffect(() => {
    const mq = window.matchMedia(SIDEBAR_QUERY)
    const update = () => setWide(mq.matches)
    update()
    mq.addEventListener('change', update)
    return () => mq.removeEventListener('change', update)
  }, [])

  if (wide === null || wide !== (width === 'md-up')) return null
  return <OnboardingChecklist />
}

export function OnboardingChecklist() {
  const [isOpen, setIsOpen] = useState(true)
  const [dismissed, setDismissed] = useState(false)
  const owner = useEtebaseStore((s) => s.accountFingerprint)
  const guide = useGuideStatus(owner)
  const g = useTranslations('ImportGuide')
  const [progress, setProgress] = useState<{ owner: typeof owner; items: Set<string> }>()
  const completedItems = progress?.owner === owner ? progress?.items : undefined

  const t = useTranslations('Onboarding')
  // Imports can't run while the account is read-only, so don't suggest them.
  // Hidden, not dismissed: the checklist comes back once writes work again.
  const readOnly = useAuthStore((s) => s.isReadOnly())

  useEffect(() => {
    const refresh = () => setProgress({ owner, items: new Set(completedImports(owner)) })
    refresh()
    window.addEventListener(importsChanged, refresh)
    try {
      if (JSON.parse(localStorage.getItem('silentsuite-onboarding-checklist') ?? '{}').dismissed) {
        setDismissed(true)
      }
    } catch {}
    return () => window.removeEventListener(importsChanged, refresh)
  }, [owner])

  function dismiss() {
    setDismissed(true)
    try {
      localStorage.setItem('silentsuite-onboarding-checklist', JSON.stringify({ dismissed: true }))
    } catch {}
  }

  if (readOnly || guide === 'closed') return null
  if (guide === 'pending' && owner) {
    return (
      <section className="[body:has(#guide-title)_&]:hidden space-y-1 rounded-lg border border-[rgb(var(--border))] p-3 text-sm">
        <div className="flex items-center justify-between">
          <strong>{g('title')}</strong>
          <button type="button" className="p-2" aria-label={g('close')} onClick={() => saveGuide(owner, 'closed')}>
            <X size={16} aria-hidden="true" />
          </button>
        </div>
        {(['calendar', 'contacts', 'tasks', 'apps'] as const).map(item =>
          completedItems?.has('import-' + item) ? null : (
            <a key={item} className="block py-2 text-[rgb(var(--primary-text))] underline"
              href={'/settings/import#guide-' + (item === 'calendar' ? 'source' : item)}>{g(item)}</a>
          ))}
      </section>
    )
  }
  if (dismissed) return null

  const items: ChecklistItem[] = [
    {
      id: 'import-calendar',
      label: 'Import your calendar',
      description: 'Bring your events from Google, Apple, or Outlook',
      icon: Calendar,
      href: '/settings/import',
      completed: !!completedItems?.has('import-calendar'),
    },
    {
      id: 'import-contacts',
      label: 'Import your contacts',
      description: 'Bring your contacts from other apps',
      icon: Users,
      href: '/settings/import',
      completed: !!completedItems?.has('import-contacts'),
    },
    {
      id: 'import-tasks',
      label: 'Import your tasks',
      description: 'Bring your tasks from Todoist or other apps',
      icon: CheckSquare,
      href: '/settings/import',
      completed: !!completedItems?.has('import-tasks'),
    },
  ]

  const completedCount = items.filter((i) => i.completed).length
  const allDone = completedCount === items.length

  if (allDone) return null

  return (
    <div className="mx-2 mb-2 rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))]">
      {/* Header */}
      <div className="flex w-full items-center gap-1 px-3 py-2">
        <button
          type="button"
          onClick={() => setIsOpen(!isOpen)}
          className="flex min-w-0 flex-1 items-center justify-between text-left"
          aria-expanded={isOpen}
        >
          <div className="flex items-center gap-2">
            <span className="text-xs font-medium text-[rgb(var(--foreground))]">
              Get started
            </span>
            <span className="flex h-5 min-w-[20px] items-center justify-center rounded-full bg-emerald-700 px-1.5 text-[10px] font-semibold text-white">
              {completedCount}/{items.length}
            </span>
          </div>
          {isOpen ? (
            <ChevronUp className="h-3.5 w-3.5 text-[rgb(var(--muted))]" />
          ) : (
            <ChevronDown className="h-3.5 w-3.5 text-[rgb(var(--muted))]" />
          )}
        </button>
        <button
          type="button"
          onClick={dismiss}
          className="rounded p-0.5 text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))] transition-colors"
          aria-label="Dismiss checklist"
        >
          <X className="h-3 w-3" />
        </button>
      </div>

      {/* Items */}
      {isOpen && (
        <div className="border-t border-[rgb(var(--border))] px-1 py-1">
          {items.map((item) => {
            const Icon = item.icon
            const content = (
              <div
                className={`flex items-center gap-2.5 rounded-md px-2 py-2 text-left transition-colors ${
                  item.completed
                    ? 'opacity-50'
                    : 'hover:bg-[rgb(var(--background))]'
                }`}
              >
                <div className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full ${
                  item.completed
                    ? 'bg-success-500/20'
                    : 'bg-[rgb(var(--background))]'
                }`}>
                  {item.completed ? (
                    <Check className="h-3 w-3 text-success-500" />
                  ) : (
                    <Icon className="h-3 w-3 text-[rgb(var(--muted))]" />
                  )}
                </div>
                <div className="min-w-0 flex-1">
                  <p className={`text-xs font-medium truncate ${
                    item.completed
                      ? 'text-[rgb(var(--muted))] line-through'
                      : 'text-[rgb(var(--foreground))]'
                  }`}>
                    {item.label}
                  </p>
                </div>
              </div>
            )

            if (item.href && !item.completed) {
              return (
                <DesktopBrowserLink key={item.id} href={item.href} className="block">
                  {content}
                </DesktopBrowserLink>
              )
            }

            return <div key={item.id}>{content}</div>
          })}
          <DesktopBrowserLink
            href="/settings/mobile"
            className="flex items-center gap-2.5 rounded-md px-2 py-2 text-xs font-medium hover:bg-[rgb(var(--background))]"
          >
            <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[rgb(var(--background))]">
              <Smartphone className="h-3 w-3 text-[rgb(var(--muted))]" />
            </span>
            {t('connect')}
          </DesktopBrowserLink>
        </div>
      )}
    </div>
  )
}
