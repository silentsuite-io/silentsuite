import { useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import { isCompositionKey } from '@/app/lib/composition-key'
import { CollectionColorPicker } from './CollectionColorPicker'

export function NewCollectionForm({ placeholder, initialColor, onCreate, onClose }: {
  placeholder: string
  initialColor: string
  onCreate: (name: string, color: string) => Promise<string | null>
  onClose: (restoreFocus: boolean) => void
}) {
  const t = useTranslations('GuidePicker')
  const form = useRef<HTMLDivElement>(null)
  const [name, setName] = useState('')
  const [color, setColor] = useState(initialColor)
  const [saving, setSaving] = useState(false)

  async function create() {
    if (saving || !name.trim()) return
    setSaving(true)
    try {
      if (await onCreate(name.trim(), color)) {
        // A different row may now be editing a name that saves on blur.
        onClose(!!form.current?.contains(document.activeElement))
      }
    } finally {
      setSaving(false)
    }
  }

  return (
    <div
      ref={form}
      data-new-collection
      className="min-w-0 space-y-2 px-1 py-2"
      onKeyDown={event => {
        if (saving || isCompositionKey(event)) return
        if (event.key === 'Escape') {
          event.stopPropagation()
          onClose(true)
        }
      }}
    >
      <input
        autoFocus
        type="text"
        readOnly={saving}
        spellCheck={false}
        {...{ writingsuggestions: 'false' }}
        autoComplete="off"
        data-gramm="false"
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
        className="w-full rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--background))] px-2 py-1.5 text-xs max-md:text-base [@media(pointer:coarse)]:text-base text-[rgb(var(--foreground))] focus:ring-2 focus:ring-[rgb(var(--focus-ring))] focus:border-[rgb(var(--focus-ring))]"
      />
      <fieldset disabled={saving} className="min-w-0">
        <CollectionColorPicker value={color} onChange={setColor} />
      </fieldset>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        {/* Keep keyboard focus while saving. The create handler ignores repeated submissions. */}
        <button type="button" disabled={!name.trim()} aria-disabled={saving || !name.trim()} onClick={create}
          className="rounded-md bg-[rgb(var(--primary-strong))] px-3 py-1.5 font-medium text-white aria-disabled:opacity-50 max-md:min-h-[44px]">
          {t('create')}
        </button>
        <button type="button" disabled={saving} onClick={() => onClose(true)} className="px-1 text-[rgb(var(--muted))] max-md:min-h-[44px]">
          {t('cancel')}
        </button>
      </div>
      <p className="text-xs text-[rgb(var(--muted))]">{t('editLater')}</p>
    </div>
  )
}
