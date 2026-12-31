'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Check, ChevronDown } from 'lucide-react'
import { useLocale, useTranslations } from 'next-intl'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'
import { regions, isHolidayCountry, type HolidayCountry } from '@/app/lib/public-holidays'
import { formatLocale } from '@/app/lib/date'
import { CountryFlag } from './country-flag'

type CountryOption = { code: HolidayCountry | ''; name: string }

/**
 * The one country and state or region choice for public holidays. Settings and
 * Calendar both render this, so the two places always read and write the same
 * local preference and cannot drift apart.
 *
 * The country choice is a listbox rather than a native select so each country
 * can carry its real flag. Flag emoji are not used: some desktop systems show
 * them as plain country-code letters, and remote flag images would break the
 * offline and privacy promises of the app.
 */
export function PublicHolidayControls({ idPrefix, compact = false, describedBy }: {
  idPrefix: string
  compact?: boolean
  describedBy?: string
}) {
  const t = useTranslations('Navigation')
  const locale = useLocale()
  const holidayCountry = usePreferencesStore((s) => s.holidayCountry)
  const holidayRegion = usePreferencesStore((s) => s.holidayRegion)
  const setHolidayCountry = usePreferencesStore((s) => s.setHolidayCountry)
  const choices = isHolidayCountry(holidayCountry) ? Object.entries(regions[holidayCountry]) : []
  const [open, setOpen] = useState(false)
  const [closing, setClosing] = useState(false)
  const [regionClosing, setRegionClosing] = useState(false)
  const [renderedChoices, setRenderedChoices] = useState(choices)
  const [renderedCountry, setRenderedCountry] = useState(holidayCountry)
  const [renderedRegion, setRenderedRegion] = useState(holidayRegion)
  const [activeIndex, setActiveIndex] = useState(0)
  const [opensUp, setOpensUp] = useState(false)
  const [listLeft, setListLeft] = useState(0)
  const rootRef = useRef<HTMLDivElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const optionRefs = useRef<Array<HTMLDivElement | null>>([])
  const typeaheadRef = useRef({ text: '', at: 0 })
  const closeTimerRef = useRef<number | null>(null)
  const regionTimerRef = useRef<number | null>(null)
  const focusFrameRef = useRef<number | null>(null)
  const reducedMotion = () => typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches

  // Country names in the user's language, sorted the way that language
  // sorts, with the English name as fallback where Intl has no answer.
  const countryOptions = useMemo<CountryOption[]>(() => {
    let displayNames: Intl.DisplayNames | null = null
    try {
      displayNames = new Intl.DisplayNames([formatLocale(locale) ?? 'en'], { type: 'region' })
    } catch {
      displayNames = null
    }
    const collator = new Intl.Collator(formatLocale(locale) ?? 'en')
    const countries = (Object.keys(regions) as HolidayCountry[])
      .map(code => ({ code, name: displayNames?.of(code) ?? code }))
      .sort((a, b) => collator.compare(a.name, b.name))
    return [{ code: '', name: t('publicHolidaysNone') }, ...countries]
  }, [locale, t])

  const selectedIndex = Math.max(0, countryOptions.findIndex(option => option.code === (holidayCountry ?? '')))
  const selected = countryOptions[selectedIndex]

  const focusOption = (index: number) => {
    const next = (index + countryOptions.length) % countryOptions.length
    setActiveIndex(next)
    if (focusFrameRef.current) cancelAnimationFrame(focusFrameRef.current)
    focusFrameRef.current = requestAnimationFrame(() => {
      optionRefs.current[next]?.focus({ preventScroll: true })
      optionRefs.current[next]?.scrollIntoView({ block: 'nearest' })
    })
  }

  const openList = (index = selectedIndex) => {
    const rect = buttonRef.current?.getBoundingClientRect()
    // Flip above the button near the bottom of the screen so the list stays
    // inside the viewport instead of running past it.
    setOpensUp(Boolean(rect && window.innerHeight - rect.bottom < 336 && rect.top > 336))
    if (rect) {
      const width = Math.min(288, window.innerWidth - 32)
      const desired = compact ? rect.right - width : rect.left
      const clamped = Math.min(Math.max(8, desired), Math.max(8, window.innerWidth - width - 8))
      setListLeft(clamped - rect.left)
    }
    if (closeTimerRef.current) window.clearTimeout(closeTimerRef.current)
    setClosing(false)
    setOpen(true)
    setActiveIndex(index)
    if (focusFrameRef.current) cancelAnimationFrame(focusFrameRef.current)
    focusFrameRef.current = requestAnimationFrame(() => {
      optionRefs.current[index]?.focus({ preventScroll: true })
      optionRefs.current[index]?.scrollIntoView({ block: 'nearest' })
    })
  }

  const closeList = useCallback((returnFocus = true) => {
    if (focusFrameRef.current) cancelAnimationFrame(focusFrameRef.current)
    if (returnFocus) buttonRef.current?.focus({ preventScroll: true })
    if (!open || reducedMotion()) {
      setClosing(false)
      setOpen(false)
      return
    }
    setClosing(true)
    if (closeTimerRef.current) window.clearTimeout(closeTimerRef.current)
    closeTimerRef.current = window.setTimeout(() => {
      setOpen(false)
      setClosing(false)
    }, 120)
  }, [open])

  const choose = (option: CountryOption) => {
    setHolidayCountry(option.code === '' ? null : option.code)
    closeList()
  }

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) closeList(false)
    }
    document.addEventListener('pointerdown', onPointerDown)
    return () => document.removeEventListener('pointerdown', onPointerDown)
  }, [open, closeList])

  // Keep the region control mounted briefly while it fades out, so choosing
  // None does not make the row vanish in one frame. The select is disabled
  // during that exit and cannot write a stale preference.
  useEffect(() => {
    if (choices.length > 0) {
      if (regionTimerRef.current) window.clearTimeout(regionTimerRef.current)
      setRegionClosing(false)
      setRenderedChoices(choices)
      setRenderedCountry(holidayCountry)
      setRenderedRegion(holidayRegion)
      return
    }
    if (renderedChoices.length === 0) return
    if (reducedMotion()) {
      setRenderedChoices([])
      setRenderedCountry(null)
      setRenderedRegion(null)
      return
    }
    setRegionClosing(true)
    if (regionTimerRef.current) window.clearTimeout(regionTimerRef.current)
    regionTimerRef.current = window.setTimeout(() => {
      setRenderedChoices([])
      setRenderedCountry(null)
      setRenderedRegion(null)
      setRegionClosing(false)
    }, 130)
    // choices identity changes each render; country and region are the signal.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [holidayCountry, holidayRegion])

  useEffect(() => () => {
    if (closeTimerRef.current) window.clearTimeout(closeTimerRef.current)
    if (regionTimerRef.current) window.clearTimeout(regionTimerRef.current)
    if (focusFrameRef.current) cancelAnimationFrame(focusFrameRef.current)
  }, [])

  const onButtonKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      openList(event.key === 'ArrowDown' ? selectedIndex : selectedIndex)
    } else if (event.key === 'Escape' && open) {
      event.preventDefault()
      closeList()
    } else if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault()
      openList(event.key === 'Home' ? 0 : countryOptions.length - 1)
    }
  }

  const onOptionKeyDown = (event: React.KeyboardEvent, index: number) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      focusOption(index + 1)
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      focusOption(index - 1)
    } else if (event.key === 'Escape' && open) {
      event.preventDefault()
      closeList()
    } else if (event.key === 'Home') {
      event.preventDefault()
      focusOption(0)
    } else if (event.key === 'End') {
      event.preventDefault()
      focusOption(countryOptions.length - 1)
    } else if (event.key === 'PageDown') {
      event.preventDefault()
      focusOption(Math.min(countryOptions.length - 1, index + 8))
    } else if (event.key === 'PageUp') {
      event.preventDefault()
      focusOption(Math.max(0, index - 8))
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      choose(countryOptions[index])
    } else if (event.key === 'Escape') {
      event.preventDefault()
      closeList()
    } else if (event.key === 'Tab') {
      closeList(false)
    } else if (event.key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey) {
      const now = Date.now()
      const previous = now - typeaheadRef.current.at < 700 ? typeaheadRef.current.text : ''
      const text = `${previous}${event.key}`.toLocaleLowerCase(locale)
      typeaheadRef.current = { text, at: now }
      const start = text.length === 1 ? index + 1 : index
      const ordered = [...countryOptions.slice(start), ...countryOptions.slice(0, start)]
      const match = ordered.find(option => option.name.toLocaleLowerCase(locale).startsWith(text))
      if (match) focusOption(countryOptions.indexOf(match))
    }
  }

  const selectClassName = compact
    ? 'min-h-11 w-full min-w-0 flex-1 rounded-xl border border-[rgb(var(--border))] bg-[rgb(var(--surface))] px-2 py-2 text-sm text-[rgb(var(--foreground))] focus:outline-none focus:ring-2 focus:ring-[rgb(var(--focus-ring))] sm:max-w-52 sm:px-3'
    : 'min-h-12 w-full min-w-0 rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--surface))] px-3 py-2 text-sm text-[rgb(var(--foreground))] focus:outline-none focus:ring-2 focus:ring-emerald-500'
  const labelClassName = compact
    ? 'min-w-0 truncate text-xs font-medium text-[rgb(var(--muted))] sm:shrink-0 sm:text-sm sm:text-[rgb(var(--foreground))]'
    : 'block text-sm font-semibold text-[rgb(var(--foreground))]'

  return (
    <div className={compact ? `grid min-w-0 gap-2 sm:flex sm:flex-wrap sm:items-center sm:gap-x-4 sm:gap-y-2 ${renderedChoices.length > 0 ? 'grid-cols-[minmax(0,1.45fr)_minmax(0,1fr)]' : 'grid-cols-1'}` : 'space-y-3'}>
      <div className={compact ? 'flex min-w-0 flex-col gap-1 sm:flex-none sm:flex-row sm:flex-nowrap sm:items-center sm:gap-2' : 'space-y-3'}>
        <span id={`${idPrefix}-country-label`} className={labelClassName}>{t('publicHolidays')}</span>
        <div ref={rootRef} className={`relative min-w-0 ${compact ? 'w-full sm:w-52 sm:flex-none' : 'w-full'}`}>
          <button
            ref={buttonRef}
            id={`${idPrefix}-country`}
            type="button"
            role="combobox"
            aria-labelledby={`${idPrefix}-country-label ${idPrefix}-country-value`}
            aria-describedby={describedBy}
            aria-haspopup="listbox"
            aria-expanded={open && !closing}
            aria-controls={`${idPrefix}-country-listbox`}
            title={selected.name}
            onClick={() => (open && !closing ? closeList(false) : openList())}
            onKeyDown={onButtonKeyDown}
            className={`${selectClassName} flex w-full items-center gap-1.5 sm:gap-2.5 text-start transition-[border-color,box-shadow,transform] duration-150 motion-reduce:transition-none active:scale-[.995] ${compact ? '' : 'max-w-none'}`}
          >
            <span key={selected.code || 'none'} className="holiday-country-value flex min-w-0 flex-1 items-center gap-1.5 sm:gap-2.5">
              {selected.code ? (
                <CountryFlag code={selected.code} />
              ) : (
                <span aria-hidden="true" className="flex h-4 w-6 shrink-0 items-center justify-center rounded-[3px] border border-dashed border-[rgb(var(--muted))] text-[10px] leading-none text-[rgb(var(--muted))]">–</span>
              )}
              <span id={`${idPrefix}-country-value`} className="min-w-0 flex-1 truncate">{selected.name}</span>
            </span>
            <ChevronDown aria-hidden="true" className={`h-4 w-4 shrink-0 text-[rgb(var(--muted))] transition-transform duration-200 ease-out motion-reduce:transition-none ${open ? 'rotate-180' : ''}`} />
          </button>
          {open && (
            <div
              id={`${idPrefix}-country-listbox`}
              role="listbox"
              aria-labelledby={`${idPrefix}-country-label`}
              style={{ left: listLeft }}
              aria-activedescendant={`${idPrefix}-country-option-${activeIndex}`}
              data-opens-up={opensUp}
              data-closing={closing}
              aria-hidden={closing || undefined}
              className={`holiday-country-listbox absolute z-50 max-h-[min(320px,calc(100dvh-128px))] w-[min(288px,calc(100vw-32px))] ${opensUp ? 'bottom-full mb-1.5' : 'top-full mt-1.5'} overflow-y-auto overscroll-contain rounded-xl border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-1 shadow-xl`}
            >
              {countryOptions.map((option, index) => {
                const isSelected = index === selectedIndex
                return (
                  <div
                    key={option.code || 'none'}
                    ref={(node) => { optionRefs.current[index] = node }}
                    id={`${idPrefix}-country-option-${index}`}
                    role="option"
                    aria-selected={isSelected}
                    tabIndex={-1}
                    onClick={() => choose(option)}
                    onKeyDown={(event) => onOptionKeyDown(event, index)}
                    onMouseEnter={() => setActiveIndex(index)}
                    className={`holiday-country-option flex min-h-11 cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm text-[rgb(var(--foreground))] outline-none hover:bg-[rgb(var(--background))] focus:bg-[rgb(var(--background))] focus:ring-2 focus:ring-inset focus:ring-[rgb(var(--focus-ring))] ${isSelected ? 'bg-[rgb(var(--background))] font-medium' : ''}`}
                  >
                    {option.code ? (
                      <CountryFlag code={option.code} />
                    ) : (
                      <span aria-hidden="true" className="flex h-4 w-6 shrink-0 items-center justify-center rounded-[3px] border border-dashed border-[rgb(var(--muted))] text-[10px] leading-none text-[rgb(var(--muted))]">–</span>
                    )}
                    <span className="min-w-0 flex-1 truncate">{option.name}</span>
                    {isSelected && <Check aria-hidden="true" className="holiday-country-value h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />}
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </div>
      {renderedChoices.length > 0 && (
        <div key={renderedCountry ?? 'none'} data-closing={regionClosing} className={`holiday-region-control ${compact ? 'flex min-w-0 flex-col gap-1 sm:flex-none sm:flex-row sm:items-center sm:gap-2' : 'space-y-3'}`}>
          <label htmlFor={`${idPrefix}-region`} className={compact ? labelClassName : 'block text-sm font-medium'}>
            {t('publicHolidaysRegion')}
          </label>
          <select
            id={`${idPrefix}-region`}
            required
            value={(regionClosing ? renderedRegion : holidayRegion) ?? ''}
            disabled={regionClosing}
            onChange={event => setHolidayCountry(holidayCountry, event.target.value)}
            className={selectClassName}
          >
            <option value="">{t('publicHolidaysChoose')}</option>
            {renderedChoices.map(([code, name]) => (
              <option key={code} value={code}>{code === 'MET' ? t('publicHolidaysMainland') : name}</option>
            ))}
          </select>
        </div>
      )}
      {choices.length > 0 && !holidayRegion && (
        <p role="status" data-closing={regionClosing} className="holiday-region-control col-span-2 text-sm text-[rgb(var(--muted))] sm:col-span-1 sm:basis-auto">
          {t('publicHolidaysRegionNeeded')}
        </p>
      )}
    </div>
  )
}
