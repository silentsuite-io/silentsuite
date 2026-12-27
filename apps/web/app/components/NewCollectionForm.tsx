import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { isCompositionKey } from '@/app/lib/composition-key'
import { CollectionColorPicker } from './CollectionColorPicker'

export function NewCollectionForm({ placeholder, initialColor, onCreate, onClose }: {
  placeholder: string
  initialColor: string
  onCreate: (name: string, color: string) => Promise<string | null>
  onClose: () => void
}) {
  const t = useTranslations('GuidePicker')
  const [name, setName] = useState('')
  const [color, setColor] = useState(initialColor)
  const [saving, setSaving] = useState(false)

  async function create() {
    if (saving || !name.trim()) return
    setSaving(true)
    try {
      if (await onCreate(name.trim(), color)) onClose()
    } finally {
      setSaving(false)
    }
  }

  return (
    <fieldset
      disabled={saving}
      className="min-w-0 space-y-2 px-1 py-2"
      onKeyDown={event => {
        if (isCompositionKey(event)) return
        if (event.key === 'Escape') {
          event.stopPropagation()
          onClose()
        }
      }}
    >
      <input
        autoFocus
        type="text"
        value={name}
        onChange={event => setName(event.target.value)}
        onKeyDown={event => {
          if (event.key === 'Enter' && !isCompositionKey(event)) {
            event.preventDefault()
            void create()
          }
        }}
        placeholder={placeholder}
        aria-label={placeholder}
        className="w-full rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--background))] px-2 py-1.5 text-sm text-[rgb(var(--foreground))] focus:border-[rgb(var(--focus-ring))]"
      />
      <CollectionColorPicker value={color} onChange={setColor} />
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <button type="button" disabled={!name.trim()} onClick={create}
          className="rounded-md bg-[rgb(var(--primary-strong))] px-3 py-1.5 font-medium text-white disabled:opacity-50 max-md:min-h-[44px]">
          {t('create')}
        </button>
        <button type="button" onClick={onClose} className="px-1 text-[rgb(var(--muted))] max-md:min-h-[44px]">
          {t('cancel')}
        </button>
      </div>
      <p className="text-xs text-[rgb(var(--muted))]">{t('editLater')}</p>
    </fieldset>
  )
}
