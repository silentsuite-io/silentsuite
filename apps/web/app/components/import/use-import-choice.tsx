'use client'

import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useGuidePicker } from './GuidePicker'
import { ModalDialog } from '../modal-dialog'

export type ImportChoice = 'skip' | 'add' | 'update'
type Kind = 'events' | 'contacts' | 'tasks' | 'notes'
const options = [
  ['skip', 'Skip', 'Keep the existing items and import only new ones.'],
  ['add', 'Add copies', 'Keep both versions of each match.'],
  ['update', 'Update', 'Replace matching items. Changes you made in SilentSuite will be lost.'],
] as const

export function useImportChoice(kind: Kind) {
  const t = useGuidePicker()
  const name = useId()
  const [notice, setNotice] = useState<string>()
  const [updateDetail, setUpdateDetail] = useState<string>()
  const [matches, setMatches] = useState(0)
  const [choice, setChoice] = useState<ImportChoice>('skip')
  const pending = useRef<((value: ImportChoice | null) => void) | null>(null)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      pending.current?.(null)
      pending.current = null
    }
  }, [])

  const ask = useCallback((count: number, detail?: string, message?: string) => new Promise<ImportChoice | null>(resolve => {
    if (!mounted.current || pending.current) return resolve(null)
    pending.current = resolve
    setUpdateDetail(detail)
    setNotice(message)
    setChoice('skip')
    setMatches(count)
  }), [])

  function finish(value: ImportChoice | null) {
    pending.current?.(value)
    pending.current = null
    setMatches(0)
  }

  const title = matches === 1 ? `1 ${kind.slice(0, -1)} already exists` : `${matches} ${kind} already exist`
  const dialog = matches > 0 && createPortal(
    <ModalDialog title={t?.('matches', { count: matches }) ?? title} description={t?.('matchHelp') ?? 'Choose what to do with matching items.'} closeOnEscape closeOnBackdrop
      onClose={() => finish(null)} className="max-h-[90dvh] overflow-y-auto">
      {notice && <p className="mt-3 text-sm">{notice}</p>}
      <fieldset className="mt-4 space-y-2">
        <legend className="mb-3 text-sm text-[rgb(var(--muted))]">{t?.('question') ?? 'What should happen to the matches?'}</legend>
        {options.map(([value, label, detail]) => (
          <label key={value} className={`flex cursor-pointer items-start gap-3 rounded-lg border p-3 text-sm ${choice === value
            ? 'border-[rgb(var(--primary-strong))] bg-[rgb(var(--background))]'
            : 'border-[rgb(var(--border))]'}`}>
            <input type="radio" name={name} checked={choice === value} onChange={() => setChoice(value)}
              className="mt-0.5 h-4 w-4 shrink-0 accent-[rgb(var(--primary-strong))]" />
            <span><strong className="font-semibold">{t?.(value) ?? label}</strong>
              <span className="mt-0.5 block text-[rgb(var(--muted))]">{t?.(`${value}Help`) ?? detail}{value === 'update' && updateDetail ? ' ' + updateDetail : ''}</span>
            </span>
          </label>
        ))}
      </fieldset>
      <div className="mt-5 flex justify-end gap-3 text-sm font-medium">
        <button type="button" className="rounded-lg px-3 py-2" onClick={() => finish(null)}>{t?.('cancel') ?? 'Cancel'}</button>
        <button type="button" className="rounded-lg bg-[rgb(var(--primary-strong))] px-4 py-2 text-white" onClick={() => finish(choice)}>
          {choice === 'update' ? t?.('replace') ?? 'Update and import' : t?.('continue') ?? 'Continue'}
        </button>
      </div>
    </ModalDialog>, document.body)
  return { ask, dialog }
}
