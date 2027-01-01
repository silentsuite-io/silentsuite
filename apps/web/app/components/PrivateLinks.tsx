'use client'

import { useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useRouter } from 'next/navigation'
import { useLocale, useTranslations } from 'next-intl'
import { CalendarDays, Check, Plus, Search, SquareCheck, StickyNote, UserRound, X } from 'lucide-react'
import { requestLinkedItem } from '@/app/hooks/use-linked-item-selection'
import { useShownCalendars } from '@/app/lib/birthday-calendar/shown'
import { getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import { afterAndroidOverlays, useAndroidOverlayBack } from '@/app/lib/use-android-overlay-back'
import { useFocusTrap } from '@/app/lib/use-focus-trap'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useCalendarStore } from '@/app/stores/use-calendar-store'
import { useContactListStore } from '@/app/stores/use-contact-list-store'
import { useContactStore } from '@/app/stores/use-contact-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useExperimentalStore } from '@/app/stores/use-experimental-store'
import { useNotebookStore } from '@/app/stores/use-notebook-store'
import { useNoteStore } from '@/app/stores/use-note-store'
import { useTaskListStore } from '@/app/stores/use-task-list-store'
import { useTaskStore } from '@/app/stores/use-task-store'
import { privateLinksEnabled, refKey, type LinkTarget } from '@/app/stores/private-links'
import { privateLinkTimeline, searchPrivateLinkTargets, setPrivateLink, useNoteContactLinkStore } from '@/app/stores/use-note-contact-link-store'

const icons = { calendar: CalendarDays, contacts: UserRound, tasks: SquareCheck, notes: StickyNote }
const accent = 'text-[rgb(var(--primary-text))]'
const muted = 'text-[rgb(var(--muted))]'
type Props = {
  kind: LinkTarget['kind']
  id: string
  collection?: string
  disabled?: boolean
  beforeOpen?: () => void | false
  children?: ReactNode
}

export function usePrivateLinksEnabled() {
  const fingerprint = useEtebaseStore(s => s.accountFingerprint)
  const free = useAuthStore(s => s.hostedPlan === 'free')
  return useExperimentalStore(() => !free && !!fingerprint && privateLinksEnabled(fingerprint))
}

export function PrivateLinks(props: Props) {
  const enabled = usePrivateLinksEnabled()
  if (!enabled) return props.children ?? null
  return props.collection ? <Links key={props.id} {...props} collection={props.collection} /> : null
}

function Links({ kind, id, collection, disabled, beforeOpen }: Props & { collection: string }) {
  const t = useTranslations('PrivateLinks')
  const nav = useTranslations('Navigation')
  const legacy = useTranslations('NoteContactLinks')
  const router = useRouter()
  const locale = useLocale()
  const { status, refresh, offline, unreadableChanges } = useNoteContactLinkStore()
  const state = useEtebaseStore()
  const writable = useAuthStore(s => s.canWrite())
  // Re-resolve names on edits and after sharing or list visibility changes.
  useCalendarStore(s => s.events)
  useContactStore(s => s.contacts)
  useTaskStore(s => s.tasks)
  useNoteStore(s => s.notes)
  const lists = {
    calendar: useShownCalendars(), contacts: useContactListStore(s => s.lists),
    tasks: useTaskListStore(s => s.lists), notes: useNotebookStore(s => s.lists),
  }
  const visible = (row: LinkTarget) => lists[row.kind].some(list => list.visible && list.id === row.ref.collectionUid)
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)
  const dialog = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  useAndroidOverlayBack(open, () => setOpen(false))
  useFocusTrap(dialog, open, button.current)
  useEffect(() => {
    if (!open) return
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      event.preventDefault()
      setOpen(false)
    }
    window.addEventListener('keydown', escape, true)
    return () => window.removeEventListener('keydown', escape, true)
  }, [open])

  if (state.itemCollectionMap.get(id) !== collection || state.itemTypeMap.get(id) !== kind) return null
  const anchor = { collectionUid: collection, itemUid: id }
  const linked = privateLinkTimeline(anchor).filter(visible)
  const matches = open ? searchPrivateLinkTargets(anchor, query).filter(visible) : []
  const selected = linked.filter(row => row.title.toLowerCase().includes(query.trim().toLowerCase()))
  const timeline = kind === 'contacts'
  const date = new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short' })
  const title = (row: LinkTarget) => row.title.trim() || nav('searchUntitled')
  const canEdit = writable && !disabled && !saving && (status === 'ready' || !!offline)
  const add = <button type="button" ref={button} disabled={disabled} onClick={() => {
    setFailed(false)
    setQuery('')
    setOpen(true)
  }} className={`inline-flex items-center gap-1 rounded-lg px-2 py-2 text-sm font-medium hover:bg-emerald-500/10 ${accent}`}>
    <Plus size={16} aria-hidden />{t('link')}
  </button>

  function choice(row: LinkTarget, active: boolean) {
    const Icon = icons[row.kind]
    return <button type="button" key={refKey(row.ref)} aria-pressed={active} disabled={!canEdit}
      className="flex w-full items-center gap-3 rounded-lg px-2 py-3 text-left hover:bg-emerald-500/10 disabled:opacity-60"
      onClick={async () => {
        setSaving(true)
        setFailed(false)
        try {
          const result = await setPrivateLink(anchor, row.ref, !active)
          setFailed(result !== 'saved' && result !== 'queued')
        } finally { setSaving(false) }
      }}>
      <Icon aria-hidden size={17} className={accent} />
      <span className="min-w-0 flex-1 break-words" translate="no">{title(row)}</span>
      <span className={`text-xs ${muted}`}>{nav(row.kind)}</span>
      {active ? <Check size={16} aria-hidden /> : <Plus size={16} aria-hidden />}
    </button>
  }

  return <div className={`shrink-0 text-sm text-[rgb(var(--foreground))] ${timeline ? '' : 'max-h-[32dvh] overflow-y-auto'}`}>
    {timeline && <div className="flex items-center justify-between"><strong>{t('timeline')}</strong>{add}</div>}
    <div className={timeline ? 'space-y-1' : 'flex flex-wrap items-center gap-2'}>
      {linked.map(row => {
        const Icon = icons[row.kind]
        const when = timeline && Number.isFinite(row.date.getTime())
        return <button type="button" key={refKey(row.ref)} disabled={disabled}
          className={timeline ? 'flex w-full items-center gap-3 rounded-lg py-2 text-left hover:bg-emerald-500/10'
            : 'inline-flex max-w-full items-center gap-2 rounded-full bg-emerald-500/10 px-3 py-2 text-xs font-medium hover:bg-emerald-500/20'}
          onClick={() => {
            const fingerprint = state.accountFingerprint
            const epoch = getAccountEpoch()
            if (!fingerprint || beforeOpen?.() === false) return
            const navigate = () => {
              if (!isCurrentAccountEpoch(epoch) || !requestLinkedItem(row.kind, row.ref.itemUid, fingerprint)) return
              if (row.kind !== kind) router.push('/' + row.kind)
            }
            // Only event and task editors close an overlay. Wait for Android Back
            // to finish restoring its history entry before changing pages.
            if (beforeOpen) afterAndroidOverlays(navigate)
            else navigate()
          }}>
          {when && <time dateTime={row.date.toISOString()} className={`w-16 shrink-0 text-xs ${muted}`}>{date.format(row.date)}</time>}
          <span className={timeline ? 'rounded-full bg-emerald-500/10 p-2' : ''}><Icon size={16} className={accent} aria-label={nav(row.kind)} /></span>
          <span className="min-w-0 break-words" translate="no">{title(row)}</span>
        </button>
      })}
      {!timeline && add}
    </div>
    {open && createPortal(<div className="fixed inset-0 z-[999] flex items-end justify-center bg-black/30 sm:items-center"
      onKeyDown={e => e.stopPropagation()} onMouseDown={e => { if (e.target === e.currentTarget) setOpen(false) }}>
      <div role="dialog" aria-modal="true" aria-label={t('links')} ref={dialog} tabIndex={-1}
        className="flex max-h-[85dvh] w-full flex-col rounded-t-2xl bg-[rgb(var(--background))] p-5 text-sm text-[rgb(var(--foreground))] shadow-xl sm:max-w-md sm:rounded-2xl">
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-lg font-semibold">{t('links')}</h2>
          <button type="button" onClick={() => setOpen(false)} aria-label={t('done')} className="p-2"><X size={18}/></button>
        </div>
        <label className="flex items-center gap-2 rounded-xl border border-[rgb(var(--border))] px-3 focus-within:border-emerald-600">
          <Search size={16} aria-hidden className={muted}/>
          <input autoFocus aria-label={nav('searchItems')} placeholder={t('search')} value={query} onChange={e => setQuery(e.target.value)}
            className="w-full bg-transparent py-3 text-base outline-none"/>
        </label>
        <p className={`mt-2 text-xs ${muted}`}>{legacy('privateLinks')}</p>
        {status === 'error' && <button type="button" onClick={() => { setFailed(false); void refresh() }}>{legacy('reloadLinks')}</button>}
        {(unreadableChanges || failed) && <p role="alert">{unreadableChanges ? t('unreadableChanges') : t('failed')}</p>}
        <div className="min-h-0 overflow-y-auto overscroll-contain">
        {selected.length > 0 && <><h3 className={`pt-4 text-xs ${muted}`}>{t('linked')}</h3>{selected.map(row => choice(row, true))}</>}
        {matches.length > 0 && <><h3 className={`pt-4 text-xs ${muted}`}>{t('add')}</h3>{matches.map(row => choice(row, false))}</>}
        {!matches.length && !selected.length && <p className="py-6 text-center">{nav('searchEmpty')}</p>}
        </div>
      </div>
    </div>, document.body)}
  </div>
}
