'use client'

import { useId, type ReactNode } from 'react'
import Link from 'next/link'
import { ChevronDown, ChevronRight, ChevronsUpDown } from 'lucide-react'

const row = 'flex min-h-12 w-full items-center gap-3 px-4 py-2 text-left text-sm text-[rgb(var(--foreground))]'
const pressable = row + ' hover:bg-[rgb(var(--primary))]/5 disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[rgb(var(--focus-ring))]'
const muted = 'text-[rgb(var(--muted))]'

/** One card of rows. A label only where the rows would be unclear without it. */
export function Group({ label, id, children }: { label?: string; id?: string; children: ReactNode }) {
  const labelId = useId()
  return (
    <section id={id} aria-labelledby={label ? labelId : undefined} className="space-y-2">
      {label && <h3 id={labelId} className={`px-4 text-xs font-medium ${muted}`}>{label}</h3>}
      <div className="divide-y divide-[rgb(var(--border))] overflow-hidden rounded-2xl border border-[rgb(var(--border))] bg-[rgb(var(--surface))] empty:hidden">
        {children}
      </div>
    </section>
  )
}

/** A label with a value: opens a page, runs an action, or only shows the value. */
export function Row({ label, value, icon, href, onClick, expanded, disabled, danger }: {
  label: string; value?: ReactNode; icon?: ReactNode; href?: string; onClick?: () => void
  expanded?: boolean; disabled?: boolean; danger?: boolean
}) {
  const Chevron = expanded === undefined ? ChevronRight : ChevronDown
  const content = (
    <>
      {icon}
      <span className={`min-w-0 ${value ? 'shrink-0 max-w-[60%]' : 'flex-1'} ${danger ? 'text-[rgb(var(--danger-text))]' : ''}`}>{label}</span>
      {value && <span className={`min-w-0 flex-1 text-right [overflow-wrap:anywhere] ${muted}`}>{value}</span>}
      {(href || onClick) && !danger && (
        <Chevron aria-hidden="true" className={`h-4 w-4 shrink-0 ${muted} ${expanded ? 'rotate-180' : ''}`} />
      )}
    </>
  )
  if (href?.startsWith('https:')) return <a href={href} rel="noreferrer" className={pressable}>{content}</a>
  if (href) return <Link href={href} className={pressable}>{content}</Link>
  if (onClick) return <button type="button" disabled={disabled} aria-expanded={expanded} onClick={onClick} className={pressable}>{content}</button>
  return <div className={row}>{content}</div>
}

export function SwitchRow({ label, note, checked, disabled, describedBy, onChange }: {
  label: string; note?: string; checked?: boolean; disabled?: boolean; describedBy?: string; onChange: (enabled: boolean) => void
}) {
  const noteId = useId()
  return (
    <div className="px-4 py-2 text-sm text-[rgb(var(--foreground))]">
      <label className="flex min-h-8 items-center justify-between gap-3">
        {label}
        <input type="checkbox" role="switch" className="shrink-0" checked={checked ?? false} disabled={disabled}
          aria-describedby={describedBy ?? (note ? noteId : undefined)} onChange={event => onChange(event.target.checked)} />
      </label>
      {note && <p id={noteId} className={`pr-14 text-xs ${muted}`}>{note}</p>}
    </div>
  )
}

export function ChoiceRow<T extends string | number>({ label, value, options, labels, placeholder, disabled, onChange }: {
  label: string; value?: T; options: readonly T[]; labels: Record<T, string>; placeholder?: string; disabled?: boolean
  onChange: (value: T) => void
}) {
  return (
    <label className={row + ' relative'}>
      <span className="flex-1">{label}</span>
      <select disabled={disabled} value={value ?? ''} onChange={event => {
        const selected = options.find(option => String(option) === event.target.value)
        if (selected !== undefined) onChange(selected)
      }} className={`-my-2 min-h-12 min-w-[8.75rem] max-w-[60%] appearance-none truncate rounded-xl bg-transparent pl-3 pr-7 text-right [text-align-last:right] disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[rgb(var(--focus-ring))] ${muted}`}>
        {value === undefined && <option value="" disabled>{placeholder}</option>}
        {options.map(option => (
          <option key={option} value={option} className="bg-[rgb(var(--background))] text-[rgb(var(--foreground))]">{labels[option]}</option>
        ))}
      </select>
      <ChevronsUpDown aria-hidden="true" className={`pointer-events-none absolute right-4 h-4 w-4 ${muted}`} />
    </label>
  )
}

/** Something that needs attention, with the action that settles it. */
export function NoticeRow({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className={row + ' justify-between'}>
      <span className={`min-w-0 ${muted}`}>{children}</span>
      {action && <span className="flex shrink-0 gap-1">{action}</span>}
    </div>
  )
}

export function TextButton({ children, disabled, onClick }: { children: ReactNode; disabled?: boolean; onClick: () => void }) {
  return (
    <button type="button" disabled={disabled} onClick={onClick}
      className="-my-2 min-h-11 rounded-md px-2 font-medium text-[rgb(var(--primary-text))] disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[rgb(var(--focus-ring))]">
      {children}
    </button>
  )
}
