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
  const interactedInsideRef = useRef(false)
  const resolvedLocale = formatLocale(locale)
  const currentYear = currentDate.getFullYear()
  const currentMonth = currentDate.getMonth()

  const months = useMemo(
    () => Array.from({ length: 12 }, (_, index) => ({
      index,
      name: new Intl.DateTimeFormat(resolvedLocale, { month: 'long' }).format(new Date(2026, index, 1)),
      // Locale short names, not a slice of the long name: slicing breaks
      // scripts where three code units are not a readable abbreviation.
      shortName: new Intl.DateTimeFormat(resolvedLocale, { month: 'short' }).format(new Date(2026, index, 1)),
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
    interactedInsideRef.current = true
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setOpen(false)
      // Return focus when it is inside the picker, or when it cleared to body
      // after clicking empty space inside the dialog.
      if (containerRef.current?.contains(document.activeElement) || interactedInsideRef.current) {
        buttonRef.current?.focus()
      }
      interactedInsideRef.current = false
    }
    const onPointerDown = (event: PointerEvent) => {
      if (event.button !== 0) return
      if (containerRef.current?.contains(event.target as Node)) {
        interactedInsideRef.current = true
      } else {
        interactedInsideRef.current = false
        setOpen(false)
      }
    }
    const onFocusIn = (event: FocusEvent) => {
      interactedInsideRef.current = Boolean(containerRef.current?.contains(event.target as Node | null))
    }
    const onFocusOut = (event: FocusEvent) => {
      // Only close when focus moves to another element outside the picker.
      // When focus clears during an inside click (for example clicking empty
      // dialog space after focusing the year select, or clicking a month
      // button in Safari), relatedTarget is null and onPointerDown handles
      // outside clicks.
      const next = event.relatedTarget as Node | null
      if (next && !containerRef.current?.contains(next)) {
        interactedInsideRef.current = false
        setOpen(false)
      }
    }
    const container = containerRef.current
    document.addEventListener('keydown', onKeyDown)
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('focusin', onFocusIn)
    container?.addEventListener('focusout', onFocusOut)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('focusin', onFocusIn)
      container?.removeEventListener('focusout', onFocusOut)
    }
  }, [open])

  if (disabled) {
    return <h2 className="text-lg font-semibold text-[rgb(var(--foreground))]">{label}</h2>
  }

  return (
    <div ref={containerRef} className="relative min-w-0 max-w-full">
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
          <span aria-live="polite" className="truncate">{label}</span>
          <ChevronDown aria-hidden="true" className={`h-4 w-4 shrink-0 text-[rgb(var(--muted))] transition-transform motion-reduce:transition-none ${open ? 'rotate-180' : ''}`} />
        </button>
      </h2>

      {open && (
        <div
          role="dialog"
          aria-label={label}
          className="absolute start-0 top-full z-30 mt-2 w-64 max-w-[calc(100vw-2rem)] rounded-2xl border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-3 shadow-xl"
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
            {months.map(({ index, name, shortName }) => {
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
                  <span className="block truncate">{shortName}</span>
                </button>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}
