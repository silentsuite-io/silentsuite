'use client'

import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import { getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import { useAndroidOverlayBack } from '@/app/lib/use-android-overlay-back'
import Link from 'next/link'
import { Check, ChevronDown, ChevronRight, ChevronsUpDown, X } from 'lucide-react'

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

export function ChoiceRow<T extends string | number>({ label, title, value, options, labels, placeholder, disabled, onChange }: {
  label: string; title?: string; value?: T; options: readonly T[]; labels: Record<T, string>; placeholder?: string; disabled?: boolean
  onChange: (value: T) => void
}) {
  const t = useTranslations('Navigation')
  const description = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const dialog = useRef<HTMLDialogElement>(null)
  const [epoch, setEpoch] = useState<number | null>(null)
  const close = () => setEpoch(null)
  useAndroidOverlayBack(epoch !== null, close)

  useLayoutEffect(() => {
    if (epoch === null) return
    const node = dialog.current!
    const opener = trigger.current!
    node.showModal()
    node.querySelector<HTMLElement>('[aria-pressed="true"]')?.focus()
    return () => {
      node.close()
      opener.focus()
    }
  }, [epoch])

  // Settings can disable the entire fieldset while refreshing the account.
  useLayoutEffect(() => {
    if (epoch !== null && (trigger.current?.matches(':disabled') || !isCurrentAccountEpoch(epoch))) close()
  })

  return (
    <>
      <button ref={trigger} type="button" className={pressable} disabled={disabled}
        aria-label={label} aria-describedby={description} aria-haspopup="dialog" aria-expanded={epoch !== null}
        onClick={() => setEpoch(getAccountEpoch())}>
        <span className="flex-1">{label}</span>
        <span id={description} className={`min-w-0 max-w-[60%] truncate ${muted}`}>{value === undefined ? placeholder : labels[value]}</span>
        <ChevronsUpDown aria-hidden="true" className={`h-4 w-4 shrink-0 ${muted}`} />
      </button>
      {epoch !== null && (
        <dialog ref={dialog} aria-label={title ?? label} onCancel={close}
          onClick={event => { if (event.target === event.currentTarget) close() }}
          className="m-auto bottom-[var(--android-bottom,0px)] max-h-[92dvh] w-[min(26rem,94vw)] rounded-3xl bg-[rgb(var(--background))] p-0 text-[rgb(var(--foreground))] shadow-xl backdrop:bg-slate-950/65">
          <div className="flex max-h-[calc(92dvh-var(--android-bottom,0px))] flex-col gap-2 p-4">
            <div className="flex items-center justify-between gap-2 pl-2">
              <h2 className="font-semibold">{title ?? label}</h2>
              <button type="button" aria-label={t('closeMenu')} onClick={close}
                className="grid h-12 w-12 shrink-0 place-items-center rounded-xl focus-visible:ring-2 focus-visible:ring-[rgb(var(--focus-ring))]">
                <X aria-hidden="true" size={20} />
              </button>
            </div>
            <div className="divide-y divide-[rgb(var(--border))] overflow-y-auto overscroll-contain rounded-2xl border border-[rgb(var(--border))] bg-[rgb(var(--surface))]">
              {options.map((option, index) => (
                <button key={option} type="button" aria-pressed={option === value}
                  className={pressable + ' justify-between aria-pressed:font-medium aria-pressed:text-[rgb(var(--primary-text))]'}
                  onKeyDown={event => {
                    const next = event.key === 'ArrowDown' ? index + 1 : event.key === 'ArrowUp' ? index - 1
                      : event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1 : null
                    if (next === null) return
                    event.preventDefault()
                    const buttons = event.currentTarget.parentElement!.querySelectorAll('button')
                    buttons[(next + options.length) % options.length]?.focus()
                  }}
                  onClick={() => {
                    close()
                    if (option !== value && !trigger.current?.matches(':disabled') && isCurrentAccountEpoch(epoch)) onChange(option)
                  }}>
                  {labels[option]}
                  {option === value && <Check aria-hidden="true" size={18} className="shrink-0" />}
                </button>
              ))}
            </div>
          </div>
        </dialog>
      )}
    </>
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
