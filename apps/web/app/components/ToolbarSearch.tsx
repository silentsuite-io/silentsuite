'use client'

import { Search, X } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { useRef, useState, type ReactNode } from 'react'

export function useToolbarSearch(query: string, onChange: (value: string) => void) {
  const [open, setOpen] = useState(query !== '')
  const button = useRef<HTMLButtonElement>(null)
  function close() {
    setOpen(false)
    onChange('')
    requestAnimationFrame(() => button.current?.focus())
  }
  return { open, setOpen, button, close, query, onChange }
}

// The toolbar stays in layout behind the field, so the first row never moves.
export function ToolbarSearch({ search, label, placeholder = label, children }: {
  search: ReturnType<typeof useToolbarSearch>
  label: string
  placeholder?: string
  children?: ReactNode
}) {
  const navigation = useTranslations('Navigation')
  return (
    <>
      <button
        ref={search.button}
        type="button"
        aria-expanded={search.open}
        aria-label={label}
        title={label}
        className="no-min-size grid h-10 w-10 shrink-0 place-items-center rounded-xl text-[rgb(var(--muted))] hover:bg-[rgb(var(--surface))] focus-visible:ring-2 focus-visible:ring-[rgb(var(--focus-ring))]"
        onClick={() => search.setOpen(true)}
      >
        <Search size={18} aria-hidden />
      </button>
      {search.open && (
        <div role="search" className="visible absolute inset-x-0 top-0 flex items-center gap-2"
          onKeyDown={event => {
            if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
              event.stopPropagation()
              search.close()
            }
          }}>
          <Search aria-hidden className="absolute left-3 h-4 w-4 text-[rgb(var(--muted))]" />
          <input
            autoFocus={search.query === ''}
            type="text"
            value={search.query}
            onChange={event => search.onChange(event.target.value)}
            placeholder={placeholder}
            aria-label={label}
            className="h-10 min-w-0 flex-1 rounded-xl border border-[rgb(var(--border))] bg-[rgb(var(--surface))] pl-9 pr-3 text-sm focus:outline-none focus:ring-2 focus:ring-[rgb(var(--focus-ring))]"
          />
          <button type="button" aria-label={navigation('closeSearch')} onClick={search.close}
            className="no-min-size grid h-10 w-10 place-items-center rounded-xl hover:bg-[rgb(var(--surface))] focus-visible:ring-2 focus-visible:ring-[rgb(var(--focus-ring))]">
            <X size={18} aria-hidden />
          </button>
          {children}
        </div>
      )}
    </>
  )
}
