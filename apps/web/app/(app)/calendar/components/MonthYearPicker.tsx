'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { formatLocale } from '@/app/lib/date'

interface MonthYearPickerProps {
  label: string
  currentDate: Date
  locale: string
  disabled?: boolean
  onSelectDate: (date: Date) => void
}

export function MonthYearPicker({ label, currentDate, locale, disabled = false, onSelectDate }: MonthYearPickerProps) {
  const t = useTranslations('CalendarWorkspace')
  const [open, setOpen] = useState(false)
  const containerRef = useRef<HTMLDivElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const resolvedLocale = formatLocale(locale)
  const currentYear = currentDate.getFullYear()
  const currentMonth = currentDate.getMonth()

  const months = useMemo(
    () => Array.from({ length: 12 }, (_, index) => ({
      index,
      name: new Intl.DateTimeFormat(resolvedLocale, { month: 'long' }).format(new Date(2026, index, 1)),
    })),
    [resolvedLocale],
  )
  const years = useMemo(
    () => Array.from({ length: 21 }, (_, offset) => currentYear - 10 + offset),
    [currentYear],
  )

  // Leaving the normal view (for example switching to a saved custom view)
  // disables the picker. Close it then, so returning to the normal view does
  // not reopen a picker the user already left behind.
  useEffect(() => {
    if (disabled) setOpen(false)
  }, [disabled])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setOpen(false)
      // Only take focus back when it was inside the picker; Escape pressed
      // while working elsewhere must not steal focus.
      if (containerRef.current?.contains(document.activeElement)) buttonRef.current?.focus()
    }
    const onPointerDown = (event: MouseEvent) => {
      if (event.button !== 0) return
      if (!containerRef.current?.contains(event.target as Node)) setOpen(false)
    }
    const onFocusOut = (event: FocusEvent) => {
      // Tabbing past the dialog (for example to the custom view selector)
      // leaves the picker behind, so close it instead of leaving it open
      // over the toolbar.
      if (!containerRef.current?.contains(event.relatedTarget as Node | null)) setOpen(false)
    }
    const container = containerRef.current
    document.addEventListener('keydown', onKeyDown)
    document.addEventListener('mousedown', onPointerDown)
    container?.addEventListener('focusout', onFocusOut)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      document.removeEventListener('mousedown', onPointerDown)
      container?.removeEventListener('focusout', onFocusOut)
    }
  }, [open])

  if (disabled) {
    return <h2 className="text-lg font-semibold text-[rgb(var(--foreground))]">{label}</h2>
  }

  return (
    <div ref={containerRef} className="min-w-0 max-w-full">
      {/* The date is the page heading and the picker trigger: screen readers
          find it by heading navigation and can still activate the button. */}
      <h2 className="min-w-0">
        <button
          ref={buttonRef}
          type="button"
          aria-expanded={open}
          aria-haspopup="dialog"
          onClick={() => setOpen((value) => !value)}
          className="no-min-size inline-flex min-h-10 max-w-full items-center gap-1.5 rounded-xl px-2.5 py-1.5 text-lg font-semibold text-[rgb(var(--foreground))] transition-colors motion-reduce:transition-none hover:bg-[rgb(var(--surface))] focus:outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--focus-ring))] focus-visible:ring-offset-2"
      >
          <span className="truncate">{label}</span>
          <ChevronDown aria-hidden="true" className={`h-4 w-4 shrink-0 text-[rgb(var(--muted))] transition-transform motion-reduce:transition-none ${open ? 'rotate-180' : ''}`} />
        </button>
      </h2>

      {open && (
        <div
          role="dialog"
          aria-label={label}
          className="absolute right-0 top-full z-30 mt-2 w-64 max-w-full rounded-2xl border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-3 shadow-xl"
        >
          <div className="mb-3 flex items-center justify-between gap-2">
            <select
              aria-label={t('year')}
              value={currentYear}
              onChange={(event) => onSelectDate(new Date(Number(event.target.value), currentMonth, 1))}
              className="h-10 w-full rounded-xl border border-[rgb(var(--border))] bg-[rgb(var(--background))] px-3 py-0 text-sm font-medium leading-10 text-[rgb(var(--foreground))] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--focus-ring))]"
            >
              {years.map((year) => (
                <option key={year} value={year}>{year}</option>
              ))}
            </select>
          </div>
          <div className="grid grid-cols-3 gap-1.5">
            {months.map(({ index, name }) => {
              const selected = index === currentMonth
              return (
                <button
                  key={index}
                  type="button"
                  aria-label={`${name} ${currentYear}`}
                  aria-current={selected ? 'date' : undefined}
                  onClick={() => {
                    onSelectDate(new Date(currentYear, index, 1))
                    setOpen(false)
                    buttonRef.current?.focus()
                  }}
                  className={`min-h-9 rounded-xl px-1.5 text-xs font-medium transition-colors motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--focus-ring))] ${
                    selected
                      ? 'bg-[rgb(var(--primary-strong))] text-white'
                      : 'text-[rgb(var(--foreground))] hover:bg-[rgb(var(--background))]'
                  }`}
                >
                  {name.slice(0, 3)}
                </button>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}
