'use client'

import { useState, useCallback } from 'react'
import { NewCollectionForm } from './NewCollectionForm'
import Link from 'next/link'
import { useHostedEnabled, useHostedSession } from '@/app/lib/hosted-caldav/client'
import { connectedCalendarsHref } from '@/app/lib/hosted-caldav/link'
import { useHostedEvents } from '@/app/stores/hosted-events'
import { Plus } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { useCalendarListStore } from '@/app/stores/use-calendar-list-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useNewCollectionOffer } from '@/app/lib/new-collection-offer'
import { useManagedBirthdayCalendarIds } from '@/app/lib/birthday-calendar/session'
import { useShownCalendars } from '@/app/lib/birthday-calendar/shown'
import { CollectionListItem } from '@/app/components/CollectionListItem'
import { canDeleteCollection } from '@/app/lib/collection-access'

export function CalendarListPanel() {
  const t = useTranslations('CalendarViewsCalendarList')
  const { defaultCalendarId, toggleVisibility, setDefaultCalendar, getNextColor } = useCalendarListStore()
  const session = useHostedSession()
  const enabled = useHostedEnabled(session)
  const disabledEmpty = useHostedEvents((s) => s.disabledEmpty)
  const supported = useHostedEvents((s) => s.supported)
  const calendars = useShownCalendars()
  const createCollection = useEtebaseStore((s) => s.createCollection)
  const deleteCollection = useEtebaseStore((s) => s.deleteCollection)
  const updateCollectionMeta = useEtebaseStore((s) => s.updateCollectionMeta)
  const managedIds = useManagedBirthdayCalendarIds()
  const [isAdding, setIsAdding] = useState(false)
  const offerPremiumIfFull = useNewCollectionOffer('calendar')

  const handleDelete = useCallback(async (id: string, name: string) => {
    if (calendars.length <= 1) return
    // A managed calendar is removed only through the safe turn-off, which keeps ordinary items.
    if (managedIds.includes(id)) return
    if (!window.confirm(t('deleteConfirm', { name }))) return
    await deleteCollection('calendar', id)
  }, [calendars.length, deleteCollection, managedIds, t])

  // A managed calendar's name and color belong to the Birthdays setting, like its default and delete.
  const handleColorChange = useCallback((id: string, color: string) => {
    if (managedIds.includes(id)) return
    void updateCollectionMeta('calendar', id, { color })
  }, [managedIds, updateCollectionMeta])

  const handleRename = useCallback((id: string, name: string) => {
    if (managedIds.includes(id)) return
    void updateCollectionMeta('calendar', id, { name })
  }, [managedIds, updateCollectionMeta])

  const handleSetDefault = useCallback((id: string) => {
    // New events never default into a managed (read-only) calendar.
    if (managedIds.includes(id)) return
    const calendar = calendars.find((cal) => cal.id === id)
    if (calendar && !calendar.visible) toggleVisibility(id)
    setDefaultCalendar(id)
  }, [calendars, managedIds, setDefaultCalendar, toggleVisibility])

  return (
    <div className="px-3 py-2">
      <div className="flex items-center justify-between mb-1">
        <span className="max-md:hidden text-[10px] font-semibold uppercase tracking-wider text-[rgb(var(--muted))]">
          {t('title')}
        </span>
        <button
          onClick={() => { if (!offerPremiumIfFull()) setIsAdding(true) }}
          className="rounded p-0.5 max-md:min-h-[44px] max-md:min-w-[44px] max-md:flex max-md:items-center max-md:gap-2 max-md:text-sm max-md:font-medium max-md:text-[rgb(var(--primary-text))] text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))] transition-colors"
          aria-label={t('add')}
        >
          <Plus className="h-3.5 w-3.5" />
          <span className="md:hidden">{t('add')}</span>
        </button>
      </div>

      <div className="space-y-0.5">
        {calendars.map((cal) => (
          <CollectionListItem
            kind="calendar"
            key={cal.id}
            uid={cal.id}
            name={cal.name}
            color={cal.color}
            visible={cal.visible}
            isDefault={cal.id === defaultCalendarId}
            canDelete={calendars.length > 1}
            managed={managedIds.includes(cal.id)}
            isAdmin={canDeleteCollection(cal)}
            itemLabel="calendar"
            defaultLabel={t('defaultLabel')}
            deleteLabel={t('deleteLabel')}
            onToggleVisibility={() => toggleVisibility(cal.id)}
            onRename={(name) => handleRename(cal.id, name)}
            onSetDefault={() => handleSetDefault(cal.id)}
            onColorChange={(color) => handleColorChange(cal.id, color)}
            onDelete={() => handleDelete(cal.id, cal.name)}
          />
        ))}

        {enabled && !disabledEmpty && (session?.userId !== 'self-hosted' || supported) && (
          <Link href={connectedCalendarsHref()} className="flex min-h-11 items-center px-2 text-sm underline">
            {t('connect')}
          </Link>
        )}

        {isAdding && (
          <NewCollectionForm
            placeholder={t('namePlaceholder')}
            initialColor={getNextColor()}
            onCreate={(name, color) => createCollection('calendar', name, color)}
            onClose={() => setIsAdding(false)}
          />
        )}
      </div>
    </div>
  )
}
