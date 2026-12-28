'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { CalendarDays, ChevronLeft, ChevronRight } from 'lucide-react'
import { useLocale, useTranslations } from 'next-intl'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'
import { weekStartIndex } from '@/app/lib/date'
import { useAndroidOverlayBack } from '@/app/lib/use-android-overlay-back'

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

function freshToday(): Date {
  const now = new Date()
  return new Date(now.getFullYear(), now.getMonth(), now.getDate())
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
  // Refreshed every time the panel opens and at quick-pick time, so an editor
  // left open overnight still offers the real current day.
  const [today, setToday] = useState(freshToday)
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
    const now = freshToday()
    setToday(now)
    const base = selected ?? now
    setView({ year: base.getFullYear(), month: base.getMonth() })
    setFocusedIso(isoDay(base))
    setOpen(true)
  }

  const close = useCallback((returnFocus = true) => {
    setOpen(false)
    if (returnFocus) triggerRef.current?.focus()
  }, [])

  // Android Back closes only the calendar: this overlay registers after the
  // task editor, so Back pops it first and the draft stays open underneath.
  useAndroidOverlayBack(open, () => close())

  // Escape and Tab are captured before the task editor document listeners
  // can see them. Escape closes only the calendar and never discards the
  // draft. Tab and Shift+Tab cycle inside the picker: the panel is portalled
  // outside the editor dialog, so the editor focus trap would otherwise pull
  // focus back to its first control, Cancel, where Enter discards the draft.
  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        event.stopImmediatePropagation()
        close()
        return
      }
      if (event.key !== 'Tab') return
      const focusable = Array.from(
        panelRef.current?.querySelectorAll<HTMLElement>('button:not([disabled]), select:not([disabled])') ?? [],
      ).filter((el) => el.tabIndex >= 0)
      if (focusable.length === 0) return
      event.preventDefault()
      event.stopPropagation()
      event.stopImmediatePropagation()
      const index = focusable.indexOf(document.activeElement as HTMLElement)
      const next = index === -1
        ? focusable[event.shiftKey ? focusable.length - 1 : 0]
        : focusable[(index + (event.shiftKey ? -1 : 1) + focusable.length) % focusable.length]
      next?.focus()
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => document.removeEventListener('keydown', onKeyDown, true)
  }, [open, close])

  const pick = (date: Date) => {
    onSelect(isoDay(date))
    close()
  }

  // Focus the selected (or today's) day when the panel opens, and keep the roving
  // keyboard focus on the focused day as arrows move it across month boundaries.
  useEffect(() => {
    if (!open) return
    const active = document.activeElement
    const focusInPanel = panelRef.current?.contains(active)
    const focusInGrid = active instanceof HTMLElement && active.getAttribute('role') === 'gridcell'
    // On open, and while arrowing through the grid, focus follows the focused
    // day. Month and year controls keep focus when they change the view.
    if (!focusInPanel || focusInGrid) {
      // On open, keep the month controls in view on short screens instead of
      // scrolling the focused day into view. Arrow movement scrolls normally.
      const opening = !focusInPanel
      dayRefs.current.get(focusedIso)?.focus({ preventScroll: opening })
      if (opening && panelRef.current) panelRef.current.scrollTop = 0
    }
  }, [open, focusedIso, view])

  // The panel is portalled to the body and positioned from the trigger, so
  // overflow containers in the editor and expanded rows cannot clip it and
  // the mobile bottom navigation cannot paint over it.
  const [panelStyle, setPanelStyle] = useState<React.CSSProperties>({})
  useEffect(() => {
    if (!open) return
    const place = () => {
      const trigger = triggerRef.current
      if (!trigger) return
      if (window.innerWidth < 640) {
        setPanelStyle({})
        return
      }
      const rect = trigger.getBoundingClientRect()
      const width = Math.min(320, window.innerWidth - 16)
      const left = Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8))
      const panelHeight = panelRef.current?.offsetHeight ?? 420
      const below = window.innerHeight - rect.bottom - 8
      const top = below >= panelHeight || rect.top < panelHeight
        ? Math.min(rect.bottom + 8, Math.max(8, window.innerHeight - panelHeight - 8))
        : rect.top - panelHeight - 8
      setPanelStyle({ left, top, width })
    }
    place()
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    return () => {
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
    }
  }, [open, view])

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
        event.stopPropagation()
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

  // Changing month or year moves the roving tab stop to the same day of the
  // new month (clamped), so the grid stays keyboard reachable afterwards.
  const changeView = (year: number, month: number) => {
    const focused = parseIsoDay(focusedIso)
    const lastDay = new Date(year, month + 1, 0).getDate()
    const day = Math.min(focused?.getDate() ?? 1, lastDay)
    setView({ year, month })
    setFocusedIso(isoDay(new Date(year, month, day)))
  }
  const stepMonth = (delta: number) => {
    const next = new Date(view.year, view.month + delta, 1)
    changeView(next.getFullYear(), next.getMonth())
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
      {open && typeof document !== 'undefined' && createPortal(
        <>
          {/* Backdrop covers the whole viewport above the bottom navigation
              and the editor. It closes on click, not pointer down: closing
              on pointer down would remove it before the click lands, so the
              click could fall through to a button underneath such as the
              editor Cancel button. */}
          <div
            aria-hidden="true"
            data-testid="task-date-picker-backdrop"
            onPointerDown={(e) => {
              e.preventDefault()
              e.stopPropagation()
            }}
            onClick={(e) => {
              e.preventDefault()
              e.stopPropagation()
              close(false)
            }}
            className="fixed inset-0 z-[70] bg-black/40 sm:bg-transparent"
          />
          <div
            ref={panelRef}
            role="dialog"
            aria-label={`${t('openCalendar')}: ${fieldLabel}`}
            style={panelStyle}
            className="fixed z-[71] max-h-[calc(100dvh-1rem)] w-[min(20rem,calc(100vw-2rem))] overflow-y-auto overscroll-contain rounded-2xl border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-4 text-[rgb(var(--foreground))] shadow-xl motion-safe:animate-in motion-safe:fade-in motion-safe:zoom-in-95 max-sm:inset-x-3 max-sm:bottom-3 max-sm:top-auto max-sm:max-h-[calc(100dvh-1.5rem)] max-sm:w-auto max-sm:rounded-3xl max-sm:pb-[max(1rem,var(--android-bottom,env(safe-area-inset-bottom)))]"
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
                onChange={(e) => changeView(view.year, Number(e.target.value))}
                className={`${selectClass} min-w-0 flex-1 capitalize`}
              >
                {Array.from({ length: 12 }, (_, m) => (
                  <option key={m} value={m}>{monthName(m)}</option>
                ))}
              </select>
              <select
                aria-label={t('year')}
                value={view.year}
                onChange={(e) => changeView(Number(e.target.value), view.month)}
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
              <button type="button" className={quickPickClass} onClick={() => pick(freshToday())}>
                {t('today')}
              </button>
              <button type="button" className={quickPickClass} onClick={() => pick(addDays(freshToday(), 1))}>
                {t('tomorrow')}
              </button>
              <button type="button" className={quickPickClass} onClick={() => pick(addDays(freshToday(), 7))}>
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
        </>,
        document.body,
      )}
    </>
  )
}
