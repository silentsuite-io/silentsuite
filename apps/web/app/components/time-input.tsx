'use client'

import { useEffect, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import { useTimeFormat } from '@/app/hooks/use-time-format'
import { formatEventTimeInput, parseEventTimeInput } from '@/app/lib/date'

/** In the 12-hour format "10:00" could be either half of the day, so it is asked instead of guessed. */
export function HalfDayHint({ text, timeFormat, className }: { text: string; timeFormat: string; className: string }) {
  const t = useTranslations('CalendarEditor')
  if (timeFormat !== '12h' || !/^\s*(0?[1-9]|1[0-2]):[0-5]\d\s*$/.test(text)) return null
  return <p role="alert" className={`text-xs text-[rgb(var(--danger-text))] ${className}`}>{t('amOrPm')}</p>
}

/**
 * A time typed as text in the user's 12- or 24-hour format. `value` is HH:mm, or '' for no time.
 * Every valid entry is reported while typing. Text that cannot be read is reported as null and stays
 * marked, so it is not lost unnoticed. A `required` field has no empty or null state: leaving it shows
 * the last valid time again. The hint below it needs a row that wraps.
 */
export function TimeInput({
  value,
  onChange,
  required = false,
  ...inputProps
}: {
  value: string | null
  onChange: (time: string | null) => void
  required?: boolean
  readOnly?: boolean
  placeholder?: string
  className?: string
  'aria-label': string
}) {
  const timeFormat = useTimeFormat()
  const [text, setText] = useState(() => formatEventTimeInput(value ?? '', timeFormat))
  // The field's own reports coming back as `value` never reformat the text being typed.
  const reported = useRef(value)
  const shownFormat = useRef(timeFormat)

  useEffect(() => {
    if (value === reported.current && timeFormat === shownFormat.current) return
    reported.current = value
    shownFormat.current = timeFormat
    if (value !== null) setText(formatEventTimeInput(value, timeFormat))
  }, [value, timeFormat])

  return (
    <>
      <input
        type="text"
        inputMode="text"
        value={text}
        onChange={(e) => {
          setText(e.target.value)
          const time = e.target.value.trim() === '' && !required ? '' : parseEventTimeInput(e.target.value, timeFormat)
          if (time === null && required) return
          reported.current = time
          onChange(time)
        }}
        onBlur={() => { if (value !== null) setText(formatEventTimeInput(value, timeFormat)) }}
        aria-invalid={value === null || undefined}
        {...inputProps}
      />
      <HalfDayHint text={text} timeFormat={timeFormat} className="order-last w-full text-right" />
    </>
  )
}
