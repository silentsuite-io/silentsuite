'use client'

import { useEffect, useRef, useState } from 'react'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'
import { formatEventTimeInput, parseEventTimeInput } from '@/app/lib/date'

/**
 * A time typed as text in the user's 12- or 24-hour format. `value` is HH:mm, or '' for no time.
 * Every valid entry is reported while typing. Text that cannot be read is reported as null and stays
 * marked, so it is not lost unnoticed. A `required` field has no empty or null state: leaving it shows
 * the last valid time again.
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
  const timeFormat = usePreferencesStore((s) => s.timeFormat)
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
  )
}
