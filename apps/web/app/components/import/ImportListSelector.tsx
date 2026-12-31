'use client'

import { useTranslations } from 'next-intl'
import { useGuidePicker } from './GuidePicker'
import { useState } from 'react'
import { CollectionColorPicker, PRESET_COLORS } from '../CollectionColorPicker'
import { Plus, Check } from 'lucide-react'

interface ListItem {
  id: string
  name: string
  color: string
}

interface ImportListSelectorProps {
  lists: ListItem[]
  selectedId: string
  onSelect: (id: string) => void
  onCreateNew: (name: string, color: string) => void | Promise<void>
  kind: 'calendar' | 'tasks' | 'contacts'
}

export default function ImportListSelector({
  lists,
  selectedId,
  onSelect,
  onCreateNew,
  kind,
}: ImportListSelectorProps) {
  const picker = useGuidePicker()
  const text = useTranslations('GuidePicker')
  const f = useTranslations('ImportForms')
  const [showCreate, setShowCreate] = useState(false)
  const [newName, setNewName] = useState('')
  const [newColor, setNewColor] = useState(() => {
    const usedColors = new Set(lists.map((l) => l.color))
    return PRESET_COLORS.find((c) => !usedColors.has(c)) ?? PRESET_COLORS[0]!
  })

  const handleCreate = async () => {
    const name = newName.trim()
    if (!name) return
    await onCreateNew(name, newColor)
    setNewName('')
    setShowCreate(false)
  }

  return (
    <div className="space-y-2">
      <label className="text-xs font-medium text-[rgb(var(--muted))]">
        {picker ? picker('calendar') : f('into', { kind })}
      </label>

      <div className="space-y-1 rounded-lg bg-[rgb(var(--surface))]/50 p-1">
        {lists.map((list) => (
          <button
            key={list.id}
            type="button"
            onClick={() => onSelect(list.id)}
            className={`flex w-full items-center gap-2 rounded-md px-3 py-2 text-sm transition-colors ${
              selectedId === list.id
                ? 'bg-[rgb(var(--primary))]/10 text-[rgb(var(--foreground))]'
                : 'text-[rgb(var(--foreground))] hover:bg-[rgb(var(--surface))]/50'
            }`}
          >
            <span
              className="h-3 w-3 shrink-0 rounded-full"
              style={{ backgroundColor: list.color }}
            />
            <span className="flex-1 text-left">{list.name}</span>
            {selectedId === list.id && (
              <Check className="h-4 w-4 text-[rgb(var(--primary-text))]" />
            )}
          </button>
        ))}

        {!showCreate ? (
          <button
            type="button"
            onClick={() => setShowCreate(true)}
            className="flex w-full items-center gap-2 rounded-md px-3 py-2 text-sm text-[rgb(var(--muted))] hover:bg-[rgb(var(--surface))]/50 hover:text-[rgb(var(--foreground))]"
          >
            <Plus className="h-3 w-3" />
            <span>{picker ? picker('newCalendar') : f('createNew')}</span>
          </button>
        ) : (
          <div className="space-y-2 rounded-md bg-[rgb(var(--surface))] p-3">
            <input
              type="text"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') handleCreate()
                if (e.key === 'Escape') setShowCreate(false)
              }}
              placeholder={picker ? picker('calendarName') : f('newName', { kind })}
              autoFocus
              className="w-full rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--background))] px-3 py-1.5 text-sm text-[rgb(var(--foreground))] placeholder:text-[rgb(var(--muted))] focus:border-[rgb(var(--focus-ring))] focus:outline-none"
            />
            <CollectionColorPicker value={newColor} onChange={setNewColor} />
            <div className={picker ? "flex flex-wrap items-center gap-2" : "flex items-center gap-2"}>
              <button
                type="button"
                onClick={handleCreate}
                disabled={!newName.trim()}
                className="rounded-md bg-[rgb(var(--primary-strong))] px-3 py-1 text-xs font-medium text-white transition-colors hover:bg-[rgb(var(--primary-strong-hover))] disabled:opacity-50"
              >
                {text('create')}
              </button>
              <button
                type="button"
                onClick={() => setShowCreate(false)}
                className="text-xs text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))]"
              >
                {text('cancel')}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
