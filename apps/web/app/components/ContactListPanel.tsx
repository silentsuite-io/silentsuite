'use client'

import { useState, useCallback, useMemo } from 'react'
import { NewCollectionForm } from './NewCollectionForm'
import { BookPlus } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { useContactListStore } from '@/app/stores/use-contact-list-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useNewCollectionOffer } from '@/app/lib/new-collection-offer'
import { useContactStore } from '@/app/stores/use-contact-store'
import { isSnapshotApplied, useDomainSnapshotStore } from '@/app/stores/use-domain-snapshot-store'
import { CollectionListItem } from '@/app/components/CollectionListItem'
import { canDeleteCollection } from '@/app/lib/collection-access'
import { isContactGroup } from '@silentsuite/core'

export function ContactListPanel() {
  const { lists, activeListId, toggleVisibility, setActiveList, getNextColor } = useContactListStore()
  const createCollection = useEtebaseStore((s) => s.createCollection)
  const deleteCollection = useEtebaseStore((s) => s.deleteCollection)
  const updateCollectionMeta = useEtebaseStore((s) => s.updateCollectionMeta)
  const [isAdding, setIsAdding] = useState(false)
  const offerPremiumIfFull = useNewCollectionOffer('contacts')
  const t = useTranslations('Collections')
  const lt = useTranslations('ContactsLists')
  const contacts = useContactStore((s) => s.contacts)
  // Counts show only once this account's loaded server contacts reached the store:
  // a loading or failed load never reads as 0 or as a partial total.
  const countsKnown = useDomainSnapshotStore((s) => isSnapshotApplied(s.appliedEpoch, 'contacts'))
  const countsByList = useMemo(() => {
    const counts = new Map<string, number>()
    for (const contact of contacts) {
      if (isContactGroup(contact)) continue
      const listId = contact.listId ?? 'default'
      counts.set(listId, (counts.get(listId) ?? 0) + 1)
    }
    return counts
  }, [contacts])

  const handleDelete = useCallback(async (id: string, name: string) => {
    if (lists.length <= 1) return
    if (!window.confirm(lt('deleteConfirm', { name }))) return
    await deleteCollection('contacts', id)
  }, [deleteCollection, lists.length, lt])

  const handleColorChange = useCallback((id: string, color: string) => {
    void updateCollectionMeta('contacts', id, { color })
  }, [updateCollectionMeta])

  const handleRename = useCallback((id: string, name: string) => {
    void updateCollectionMeta('contacts', id, { name })
  }, [updateCollectionMeta])

  const handleSetDefault = useCallback((id: string) => {
    const list = lists.find((item) => item.id === id)
    if (list && !list.visible) toggleVisibility(id)
    setActiveList(id)
  }, [lists, setActiveList, toggleVisibility])

  return (
    <div className="px-3 py-2">
      <div className="flex items-center justify-between mb-1">
        <span className="max-md:hidden text-[10px] font-semibold uppercase tracking-wider text-[rgb(var(--muted))]">
          {lt('title')}
        </span>
        <button
          onClick={() => { if (!offerPremiumIfFull()) setIsAdding(true) }}
          className="rounded p-0.5 max-md:min-h-[44px] max-md:min-w-[44px] max-md:flex max-md:items-center max-md:gap-2 max-md:text-sm max-md:font-medium max-md:text-[rgb(var(--primary-text))] text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))] transition-colors"
          aria-label={lt('add')}
        >
          <BookPlus className="h-4 w-4" aria-hidden="true" />
          <span className="md:hidden">{lt('add')}</span>
        </button>
      </div>

      <div className="space-y-0.5">
        {lists.map((list) => (
          <CollectionListItem
            key={list.id}
            uid={list.id}
            name={list.name}
            color={list.color}
            visible={list.visible}
            isDefault={list.id === activeListId}
            canDelete={lists.length > 1}
            isAdmin={canDeleteCollection(list)}
            itemLabel={lt('itemLabel')}
            kind="contacts"
            defaultLabel={lt('default')}
            deleteLabel={lt('delete')}
            count={countsKnown ? countsByList.get(list.id) ?? 0 : undefined}
            countLabel={t('contactCount', { count: countsByList.get(list.id) ?? 0 })}
            onToggleVisibility={() => toggleVisibility(list.id)}
            onRename={(name) => handleRename(list.id, name)}
            onSetDefault={() => handleSetDefault(list.id)}
            onColorChange={(color) => handleColorChange(list.id, color)}
            onDelete={() => handleDelete(list.id, list.name)}
          />
        ))}

        {isAdding && (
          <NewCollectionForm
            placeholder={lt('nameLabel')}
            initialColor={getNextColor()}
            onCreate={(name, color) => createCollection('contacts', name, color)}
            onClose={() => setIsAdding(false)}
          />
        )}
      </div>
    </div>
  )
}
