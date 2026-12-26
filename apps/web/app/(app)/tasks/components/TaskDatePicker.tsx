'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { CalendarDays, ChevronLeft, ChevronRight } from 'lucide-react'
import { useLocale, useTranslations } from 'next-intl'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'
import { weekStartIndex } from '@/app/lib/date'

/**
 * Calendar popover for picking a task day. Values are ISO days (YYYY-MM-DD) built from local
 * calendar fields only, so picking never shifts a day across time zones. On small screens the
 * panel docks to the bottom of the viewport like a sheet; on larger screens it is a popover
 * anchored to the field.
 */

function pad(n: number) {
  return String(n).padStart(2, '0')
}

export function isoDay(date: Date): string {
  return `${String(date.getFullYear()).padStart(4, '0')}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

function parseIsoDay(iso: string | null): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso ?? '')
  if (!match) return null
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
  return isoDay(date) === iso ? date : null
}

function addDays(date: Date, days: number): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days)
}

const focusRing = 'focus:outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--focus-ring))]'

export function TaskDatePicker({
  value,
  onSelect,
  disabled = false,
  fieldLabel,
}: {
  value: string | null
  onSelect: (isoDate: string) => void
  disabled?: boolean
  fieldLabel: string
}) {
  const t = useTranslations('TasksPage')
  const locale = useLocale()
  const firstDayOfWeek = usePreferencesStore((s) => s.firstDayOfWeek)
  const [open, setOpen] = useState(false)
  const today = useMemo(() => {
    const now = new Date()
    return new Date(now.getFullYear(), now.getMonth(), now.getDate())
  }, [])
  const selected = parseIsoDay(value)
  const [view, setView] = useState(() => {
    const base = selected ?? today
    return { year: base.getFullYear(), month: base.getMonth() }
  })
  const [focusedIso, setFocusedIso] = useState(() => isoDay(selected ?? today))
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const dayRefs = useRef(new Map<string, HTMLButtonElement>())

  const openPicker = () => {
    const base = selected ?? today
    setView({ year: base.getFullYear(), month: base.getMonth() })
    setFocusedIso(isoDay(base))
    setOpen(true)
  }

  const close = (returnFocus = true) => {
    setOpen(false)
    if (returnFocus) triggerRef.current?.focus()
  }

  const pick = (date: Date) => {
    onSelect(isoDay(date))
    close()
  }

  // Focus the selected (or today's) day when the panel opens, and keep the roving
  // keyboard focus on the focused day as arrows move it across month boundaries.
  useEffect(() => {
    if (open) dayRefs.current.get(focusedIso)?.focus()
  }, [open, focusedIso, view])

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node
      if (!panelRef.current?.contains(target) && !triggerRef.current?.contains(target)) {
        setOpen(false)
      }
    }
    document.addEventListener('pointerdown', onPointerDown)
    return () => document.removeEventListener('pointerdown', onPointerDown)
  }, [open])

  const moveFocus = (date: Date) => {
    setFocusedIso(isoDay(date))
    setView({ year: date.getFullYear(), month: date.getMonth() })
  }

  const onGridKeyDown = (event: React.KeyboardEvent) => {
    const focused = parseIsoDay(focusedIso) ?? today
    const weekStart = weekStartIndex(firstDayOfWeek)
    let next: Date | null = null
    switch (event.key) {
      case 'ArrowLeft': next = addDays(focused, -1); break
      case 'ArrowRight': next = addDays(focused, 1); break
      case 'ArrowUp': next = addDays(focused, -7); break
      case 'ArrowDown': next = addDays(focused, 7); break
      case 'Home': next = addDays(focused, -((focused.getDay() - weekStart + 7) % 7)); break
      case 'End': next = addDays(focused, 6 - ((focused.getDay() - weekStart + 7) % 7)); break
      case 'PageUp':
        next = new Date(focused.getFullYear() - (event.shiftKey ? 1 : 0), focused.getMonth() - (event.shiftKey ? 0 : 1), focused.getDate())
        break
      case 'PageDown':
        next = new Date(focused.getFullYear() + (event.shiftKey ? 1 : 0), focused.getMonth() + (event.shiftKey ? 0 : 1), focused.getDate())
        break
      case 'Escape':
        event.preventDefault()
        close()
        return
      default:
        return
    }
    event.preventDefault()
    moveFocus(next)
  }

  const monthName = (month: number) =>
    new Intl.DateTimeFormat(locale, { month: 'long' }).format(new Date(2026, month, 1))
  const dayLabel = (date: Date) =>
    new Intl.DateTimeFormat(locale, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).format(date)

  const firstOfMonth = new Date(view.year, view.month, 1)
  const lead = (firstOfMonth.getDay() - weekStartIndex(firstDayOfWeek) + 7) % 7
  const gridStart = addDays(firstOfMonth, -lead)
  const weeks = Array.from({ length: 6 }, (_, w) =>
    Array.from({ length: 7 }, (_, d) => addDays(gridStart, w * 7 + d)),
  )
  const weekdayLabels = weeks[0]!.map((date) =>
    new Intl.DateTimeFormat(locale, { weekday: 'short' }).format(date),
  )
  const yearOptions = useMemo(() => {
    const years = new Set<number>()
    for (let y = today.getFullYear() - 10; y <= today.getFullYear() + 10; y++) years.add(y)
    years.add(view.year)
    if (selected) years.add(selected.getFullYear())
    return [...years].sort((a, b) => a - b)
  }, [today, view.year, selected])

  const stepMonth = (delta: number) => {
    const next = new Date(view.year, view.month + delta, 1)
    setView({ year: next.getFullYear(), month: next.getMonth() })
  }

  const quickPickClass = `rounded-full border border-[rgb(var(--border))] px-3 py-1.5 text-xs font-medium text-[rgb(var(--foreground))] transition-colors hover:border-[rgb(var(--primary-text))] hover:text-[rgb(var(--primary-text))] ${focusRing}`
  const selectClass = `rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] px-2 py-1.5 text-sm font-semibold text-[rgb(var(--foreground))] ${focusRing}`

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`${t('openCalendar')}: ${fieldLabel}`}
        title={t('openCalendar')}
        onClick={() => (open ? close(false) : openPicker())}
        className={`flex shrink-0 items-center justify-center self-stretch rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--surface))] px-2 text-[rgb(var(--muted))] transition-colors hover:border-[rgb(var(--primary-text))] hover:text-[rgb(var(--primary-text))] max-md:min-h-[44px] max-md:min-w-[44px] disabled:cursor-not-allowed disabled:opacity-40 ${focusRing}`}
      >
        <CalendarDays className="h-4 w-4" aria-hidden="true" />
      </button>
      {open && (
        <>
          <button
            type="button"
            aria-hidden="true"
            tabIndex={-1}
            onClick={() => setOpen(false)}
            className="fixed inset-0 z-40 bg-black/40 sm:hidden"
          />
          <div
            ref={panelRef}
            role="dialog"
            aria-label={`${t('openCalendar')}: ${fieldLabel}`}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault()
                close()
              }
            }}
            className="absolute right-0 top-full z-50 mt-2 w-[min(20rem,calc(100vw-2rem))] rounded-2xl border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-4 text-[rgb(var(--foreground))] shadow-xl motion-safe:animate-in motion-safe:fade-in motion-safe:zoom-in-95 max-sm:fixed max-sm:inset-x-3 max-sm:bottom-3 max-sm:top-auto max-sm:mt-0 max-sm:w-auto max-sm:rounded-3xl max-sm:pb-[max(1rem,env(safe-area-inset-bottom))]"
          >
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                aria-label={t('previousMonth')}
                onClick={() => stepMonth(-1)}
                className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-[rgb(var(--muted))] transition-colors hover:bg-[rgb(var(--primary))]/10 hover:text-[rgb(var(--primary-text))] ${focusRing}`}
              >
                <ChevronLeft className="h-5 w-5" aria-hidden="true" />
              </button>
              <select
                aria-label={t('month')}
                value={view.month}
                onChange={(e) => setView((v) => ({ ...v, month: Number(e.target.value) }))}
                className={`${selectClass} min-w-0 flex-1 capitalize`}
              >
                {Array.from({ length: 12 }, (_, m) => (
                  <option key={m} value={m}>{monthName(m)}</option>
                ))}
              </select>
              <select
                aria-label={t('year')}
                value={view.year}
                onChange={(e) => setView((v) => ({ ...v, year: Number(e.target.value) }))}
                className={selectClass}
              >
                {yearOptions.map((y) => (
                  <option key={y} value={y}>{y}</option>
                ))}
              </select>
              <button
                type="button"
                aria-label={t('nextMonth')}
                onClick={() => stepMonth(1)}
                className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-[rgb(var(--muted))] transition-colors hover:bg-[rgb(var(--primary))]/10 hover:text-[rgb(var(--primary-text))] ${focusRing}`}
              >
                <ChevronRight className="h-5 w-5" aria-hidden="true" />
              </button>
            </div>

            <div
              role="grid"
              aria-label={`${monthName(view.month)} ${view.year}`}
              onKeyDown={onGridKeyDown}
              className="mt-3"
            >
              <div role="row" className="grid grid-cols-7">
                {weekdayLabels.map((label, i) => (
                  <span
                    key={i}
                    role="columnheader"
                    className="pb-1 text-center text-[11px] font-semibold uppercase tracking-wide text-[rgb(var(--muted))]"
                  >
                    {label}
                  </span>
                ))}
              </div>
              {weeks.map((week, w) => (
                <div key={w} role="row" className="grid grid-cols-7">
                  {week.map((date) => {
                    const iso = isoDay(date)
                    const isSelected = selected !== null && iso === isoDay(selected)
                    const isToday = iso === isoDay(today)
                    const inMonth = date.getMonth() === view.month
                    return (
                      <button
                        key={iso}
                        ref={(el) => {
                          if (el) dayRefs.current.set(iso, el)
                          else dayRefs.current.delete(iso)
                        }}
                        type="button"
                        role="gridcell"
                        aria-selected={isSelected}
                        aria-current={isToday ? 'date' : undefined}
                        aria-label={dayLabel(date)}
                        tabIndex={iso === focusedIso ? 0 : -1}
                        onFocus={() => setFocusedIso(iso)}
                        onClick={() => pick(date)}
                        className={`relative mx-auto flex h-10 w-10 items-center justify-center rounded-full text-sm transition-colors max-sm:h-11 max-sm:w-11 ${focusRing} ${
                          isSelected
                            ? 'bg-[rgb(var(--primary-strong))] font-semibold text-white hover:bg-[rgb(var(--primary-strong-hover))]'
                            : isToday
                              ? 'font-semibold text-[rgb(var(--primary-text))] ring-1 ring-inset ring-[rgb(var(--primary))]/70 hover:bg-[rgb(var(--primary))]/10'
                              : inMonth
                                ? 'text-[rgb(var(--foreground))] hover:bg-[rgb(var(--primary))]/10'
                                : 'text-[rgb(var(--muted))] opacity-50 hover:bg-[rgb(var(--primary))]/10 hover:opacity-100'
                        }`}
                      >
                        {date.getDate()}
                        {isToday && !isSelected && (
                          <span aria-hidden="true" className="absolute bottom-1 h-1 w-1 rounded-full bg-current" />
                        )}
                      </button>
                    )
                  })}
                </div>
              ))}
            </div>

            <div className="mt-3 flex flex-wrap items-center gap-1.5 border-t border-[rgb(var(--border))] pt-3">
              <button type="button" className={quickPickClass} onClick={() => pick(today)}>
                {t('today')}
              </button>
              <button type="button" className={quickPickClass} onClick={() => pick(addDays(today, 1))}>
                {t('tomorrow')}
              </button>
              <button type="button" className={quickPickClass} onClick={() => pick(addDays(today, 7))}>
                {t('nextWeek')}
              </button>
              <button
                type="button"
                className={`ml-auto rounded-full px-3 py-1.5 text-xs font-medium text-[rgb(var(--muted))] transition-colors hover:text-red-500 ${focusRing}`}
                onClick={() => {
                  onSelect('')
                  close()
                }}
              >
                {t('clearDate')}
              </button>
            </div>
          </div>
        </>
      )}
    </>
  )
}
