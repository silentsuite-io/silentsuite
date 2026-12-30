'use client'

import { useCallback, useEffect, useRef, useState } from 'react'

interface PaneOptions {
  pane: 'navigation' | 'notes' | 'contacts'
  label: string
  defaultWidth: number
  minWidth: number
  maxWidth: number
  /** Space to leave for the other pane and the gap between them. */
  reserve: number
}

/** Render handle directly inside the relatively positioned pane in split layouts. */
export function usePaneResize({ pane, label, defaultWidth, minWidth, maxWidth, reserve }: PaneOptions) {
  const key = `silentsuite-pane-width-${pane}`
  const [preferred, setPreferred] = useState<number | null>(null)
  const [available, setAvailable] = useState(Infinity)
  const drag = useRef<{ id: number, x: number, width: number, before: number | null } | null>(null)

  useEffect(() => {
    try {
      const saved = Number(localStorage.getItem(key))
      setPreferred(Number.isInteger(saved) && saved >= minWidth && saved <= maxWidth ? saved : null)
    } catch {
      setPreferred(null)
    }
  }, [key, minWidth, maxWidth])

  const observe = useCallback((node: HTMLDivElement | null) => {
    const row = node?.parentElement?.parentElement
    if (!row || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(([entry]) => setAvailable(Math.floor(entry.contentRect.width)))
    observer.observe(row)
    return () => {
      observer.disconnect()
      if (drag.current) setPreferred(drag.current.before)
      drag.current = null
    }
  }, [])

  // A temporary constraint must not overwrite the user's wider desktop preference.
  const limit = Math.max(minWidth, Math.min(maxWidth, available - reserve))
  const clamp = (value: number) => Math.max(minWidth, Math.min(limit, Math.round(value)))
  const width = clamp(preferred ?? defaultWidth)

  function save(value: number | null) {
    setPreferred(value)
    try {
      if (value === null) localStorage.removeItem(key)
      else localStorage.setItem(key, String(value))
    } catch {
      // Resizing still works when browser storage is disabled.
    }
  }

  const handle = (
    <div
      ref={observe}
      role="separator"
      aria-label={label}
      aria-orientation="vertical"
      aria-valuemin={minWidth}
      aria-valuemax={limit}
      aria-valuenow={width}
      tabIndex={limit > minWidth ? 0 : -1}
      className="absolute inset-y-0 -right-2 z-10 flex w-4 touch-none select-none items-stretch justify-center opacity-0 hover:opacity-100 focus:opacity-100 active:opacity-100 focus-visible:outline-none"
      style={{ cursor: 'col-resize', visibility: limit > minWidth ? 'visible' : 'hidden' }}
      onPointerDown={(event) => {
        if (event.button !== 0 || drag.current) return
        event.currentTarget.setPointerCapture(event.pointerId)
        drag.current = { id: event.pointerId, x: event.clientX, width, before: preferred }
      }}
      onPointerMove={(event) => {
        const start = drag.current
        if (start && start.id === event.pointerId) setPreferred(clamp(start.width + event.clientX - start.x))
      }}
      onPointerUp={(event) => {
        const start = drag.current
        if (!start || start.id !== event.pointerId) return
        drag.current = null
        const next = clamp(start.width + event.clientX - start.x)
        if (next === start.width) setPreferred(start.before)
        else save(next)
      }}
      onLostPointerCapture={(event) => {
        if (!drag.current || drag.current.id !== event.pointerId) return
        setPreferred(drag.current.before)
        drag.current = null
      }}
      onDoubleClick={() => save(null)}
      onKeyDown={(event) => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight' && event.key !== 'Enter') return
        event.preventDefault()
        event.stopPropagation()
        if (event.key === 'Enter') save(null)
        else {
          const next = clamp(width + (event.key === 'ArrowRight' ? 8 : -8))
          if (next !== width) save(next)
        }
      }}
    >
      <span className="w-0.5 bg-[rgb(var(--focus-ring))] forced-colors:bg-[Highlight] forced-colors:forced-color-adjust-none" />
    </div>
  )
  return { width, handle }
}
