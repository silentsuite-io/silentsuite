import { Plus } from 'lucide-react'
import { useTranslations } from 'next-intl'

export const PRESET_COLORS = [
  '#10b981', '#3b82f6', '#f59e0b', '#ef4444',
  '#8b5cf6', '#ec4899', '#06b6d4', '#f97316',
]

export function CollectionColorPicker({ value, onChange, label }: {
  value: string
  onChange: (color: string) => void
  label?: string
}) {
  const t = useTranslations('GuidePicker')
  const current = value.toLowerCase()
  const custom = !PRESET_COLORS.includes(current)
  const selected = 'ring-2 ring-offset-2 ring-offset-[rgb(var(--surface))] ring-[rgb(var(--accent-line-500))] dark:ring-[rgb(var(--accent-line-400))]'
  const customLabel = t('customColor')
  return (
    <div role="group" aria-label={label ?? t('color')} className="flex flex-wrap gap-1">
      {PRESET_COLORS.map(color => (
        <button
          key={color}
          type="button"
          aria-pressed={current === color}
          aria-label={t('selectColor', { color })}
          onClick={() => onChange(color)}
          className="grid h-7 w-7 place-items-center rounded-full focus-visible:outline focus-visible:outline-2 focus-visible:outline-[rgb(var(--focus-ring))] max-md:h-11 max-md:w-11"
        >
          <span className={`h-5 w-5 rounded-full ${current === color ? selected : ''}`} style={{ backgroundColor: color }} />
        </button>
      ))}
      <label data-hover-text={customLabel} className="relative grid h-7 w-7 place-items-center rounded-full focus-within:outline focus-within:outline-2 focus-within:outline-[rgb(var(--focus-ring))] max-md:h-11 max-md:w-11">
        <span
          className={`grid h-5 w-5 place-items-center rounded-full text-[rgb(var(--foreground))] ${custom ? selected : 'border border-current'}`}
          style={{ backgroundColor: custom ? value : undefined }}
        >
          {!custom && <Plus aria-hidden="true" className="h-4 w-4" />}
        </span>
        <input
          type="color"
          aria-label={label ?? customLabel}
          value={value}
          onChange={event => onChange(event.target.value)}
          className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
        />
      </label>
    </div>
  )
}
