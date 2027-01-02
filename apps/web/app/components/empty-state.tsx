'use client'

import { useTranslations } from 'next-intl'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useSyncStore } from '@/app/stores/use-sync-store'
import { TriangleAlert, WifiOff, CalendarDays, CheckSquare, StickyNote, Users, Search, type LucideIcon } from 'lucide-react'

interface EmptyStateProps {
  icon: LucideIcon
  title: string
  description?: string
  /** Optional action button */
  action?: {
    label: string
    onClick: () => void
  }
}

export function EmptyState({ icon: Icon, title, description, action }: EmptyStateProps) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center px-6 py-16">
      <div className="flex h-16 w-16 items-center justify-center rounded-2xl bg-[rgb(var(--primary))]/10">
        <Icon className="h-8 w-8 text-[rgb(var(--primary-text))]/60" />
      </div>
      <h3 className="mt-4 text-base font-medium text-[rgb(var(--foreground))]">{title}</h3>
      {description && (
        <p className="mt-1.5 max-w-[280px] text-center text-sm leading-relaxed text-[rgb(var(--muted))]">
          {description}
        </p>
      )}
      {action && (
        <button
          onClick={action.onClick}
          className="mt-5 inline-flex min-h-12 items-center justify-center rounded-xl bg-emerald-700 px-5 py-2.5 text-sm font-medium text-white transition-colors motion-reduce:transition-none hover:bg-emerald-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--focus-ring))] focus-visible:ring-offset-2"
        >
          {action.label}
        </button>
      )}
    </div>
  )
}

function CollectionEmptyState({ domain, ...props }: EmptyStateProps & { domain: 'calendar' | 'notes' | 'contacts' }) {
  const status = useEtebaseStore(state => state.domainLoadState[domain])
  const online = useSyncStore(state => state.isOnline)
  const t = useTranslations('CollectionLoad')
  if (status === 'failed' || (status === 'unknown' && !online)) {
    return (
      <EmptyState
        icon={online ? TriangleAlert : WifiOff}
        title={t(domain)}
        description={t(online ? 'failed' : 'offline')}
        action={online ? { label: t('retry'), onClick: () => window.location.reload() } : undefined}
      />
    )
  }
  return <EmptyState {...props} />
}

// Pre-configured empty states for each section

export function CalendarEmptyState({ canWrite = true }: { canWrite?: boolean }) {
  const t = useTranslations('CalendarWorkspace')
  return (
    <CollectionEmptyState
      domain="calendar"
      icon={CalendarDays}
      title={t('emptyTitle')}
      description={t(canWrite ? 'emptyWritableDescription' : 'emptyDescription')}
    />
  )
}

export function TasksEmptyState() {
  const t = useTranslations('TasksWorkspace')
  return (
    <EmptyState
      icon={CheckSquare}
      title={t('emptyTitle')}
      description={t('emptyDescription')}
    />
  )
}

export function NotesEmptyState({
  onAddNote,
  title,
  description,
  actionLabel,
}: {
  onAddNote?: () => void
  title: string
  description: string
  actionLabel: string
}) {
  return (
    <CollectionEmptyState
      domain="notes"
      icon={StickyNote}
      title={title}
      description={description}
      action={onAddNote ? { label: actionLabel, onClick: onAddNote } : undefined}
    />
  )
}

export function ContactsEmptyState({ onAddContact }: { onAddContact?: () => void }) {
  const t = useTranslations('ContactsWorkspace')
  return (
    <CollectionEmptyState
      domain="contacts"
      icon={Users}
      title={t('emptyTitle')}
      description={t('emptyDescription')}
      action={onAddContact ? { label: t('addContact'), onClick: onAddContact } : undefined}
    />
  )
}

/** Everything there is belongs to lists or address books switched off in the side panel. */
export function HiddenItemsState({ type, onShowAll }: { type: 'tasks' | 'contacts'; onShowAll: () => void }) {
  const t = useTranslations(type === 'tasks' ? 'TasksWorkspace' : 'ContactsWorkspace')
  return (
    <EmptyState
      icon={type === 'tasks' ? CheckSquare : Users}
      title={t('allHidden')}
      action={{ label: t('showAll'), onClick: onShowAll }}
    />
  )
}

export function SearchEmptyState({ query }: { query: string }) {
  const t = useTranslations('ContactsWorkspace')
  return (
    <EmptyState
      icon={Search}
      title={t('noResults')}
      description={t('noResultsDescription', { query })}
    />
  )
}

export function ContactDetailEmptyState() {
  const t = useTranslations('ContactsWorkspace')
  return (
    <EmptyState
      icon={Users}
      title={t('selectContact')}
      description={t('selectContactDescription')}
    />
  )
}
