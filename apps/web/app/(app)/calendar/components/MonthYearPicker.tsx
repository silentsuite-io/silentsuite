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

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false)
        buttonRef.current?.focus()
      }
    }
    const onPointerDown = (event: MouseEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('keydown', onKeyDown)
    document.addEventListener('mousedown', onPointerDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      document.removeEventListener('mousedown', onPointerDown)
    }
  }, [open])

  if (disabled) {
    return <h2 className="text-lg font-semibold text-[rgb(var(--foreground))]">{label}</h2>
  }

  return (
    <div ref={containerRef} className="relative min-w-0 max-w-full">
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

      {open && (
        <div
          role="dialog"
          aria-label={label}
          className="absolute left-0 top-full z-30 mt-2 w-64 max-w-[calc(100vw-2rem)] rounded-2xl border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-3 shadow-xl"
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
                  aria-pressed={selected}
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
