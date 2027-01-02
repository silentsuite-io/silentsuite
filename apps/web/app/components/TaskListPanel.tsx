'use client'

import { useState, useCallback } from 'react'
import { NewCollectionForm } from './NewCollectionForm'
import { ListPlus } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { useTaskListStore } from '@/app/stores/use-task-list-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useNewCollectionOffer } from '@/app/lib/new-collection-offer'
import { CollectionListItem } from '@/app/components/CollectionListItem'
import { canDeleteCollection } from '@/app/lib/collection-access'
import { useTaskListsLoading } from '@/app/hooks/use-domain-initializing'

export function TaskListPanel() {
  const t = useTranslations('TasksLists')
  const { lists, activeListId, toggleVisibility, setActiveList, getNextColor } = useTaskListStore()
  const createCollection = useEtebaseStore((s) => s.createCollection)
  const deleteCollection = useEtebaseStore((s) => s.deleteCollection)
  const updateCollectionMeta = useEtebaseStore((s) => s.updateCollectionMeta)
  const [isAdding, setIsAdding] = useState(false)
  const offerPremiumIfFull = useNewCollectionOffer('tasks')
  // Show a skeleton, not the local "My Tasks" placeholder, until the real list names load.
  const listsLoading = useTaskListsLoading(lists)

  const handleDelete = useCallback(async (id: string, name: string) => {
    if (lists.length <= 1) return
    if (!window.confirm(t('deleteConfirm', { name }))) return
    await deleteCollection('tasks', id)
  }, [deleteCollection, lists.length, t])

  const handleColorChange = useCallback((id: string, color: string) => {
    void updateCollectionMeta('tasks', id, { color })
  }, [updateCollectionMeta])

  const handleRename = useCallback((id: string, name: string) => {
    void updateCollectionMeta('tasks', id, { name })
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
          {t('title')}
        </span>
        <button
          onClick={() => { if (!offerPremiumIfFull()) setIsAdding(true) }}
          className="rounded p-0.5 max-md:min-h-[44px] max-md:min-w-[44px] max-md:flex max-md:items-center max-md:gap-2 max-md:text-sm max-md:font-medium max-md:text-[rgb(var(--primary-text))] text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))] transition-colors"
          aria-label={t('add')}
        >
          <ListPlus className="h-4 w-4" aria-hidden="true" />
          <span className="md:hidden">{t('add')}</span>
        </button>
      </div>

      <div className="space-y-0.5">
        {listsLoading && (
          <div role="status" aria-label={t('loading')} className="space-y-1.5 px-1 py-1">
            {[1, 2].map((i) => (
              <div key={i} className="flex items-center gap-2">
                <div className="h-3 w-3 shrink-0 rounded-sm skeleton-shimmer" />
                <div className="h-3 rounded skeleton-shimmer" style={{ width: `${50 + i * 15}%` }} />
              </div>
            ))}
          </div>
        )}
        {!listsLoading && lists.map((list) => (
          <CollectionListItem
            key={list.id}
            uid={list.id}
            name={list.name}
            color={list.color}
            visible={list.visible}
            isDefault={list.id === activeListId}
            canDelete={lists.length > 1}
            isAdmin={canDeleteCollection(list)}
            itemLabel={t('itemLabel')}
            kind="tasks"
            defaultLabel={t('default')}
            deleteLabel={t('delete')}
            onToggleVisibility={() => toggleVisibility(list.id)}
            onRename={(name) => handleRename(list.id, name)}
            onSetDefault={() => handleSetDefault(list.id)}
            onColorChange={(color) => handleColorChange(list.id, color)}
            onDelete={() => handleDelete(list.id, list.name)}
          />
        ))}

        {isAdding && (
          <NewCollectionForm
            placeholder={t('nameLabel')}
            initialColor={getNextColor()}
            onCreate={(name, color) => createCollection('tasks', name, color)}
            onClose={() => setIsAdding(false)}
          />
        )}
      </div>
    </div>
  )
}
