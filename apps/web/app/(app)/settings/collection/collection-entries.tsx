'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { ChevronRight } from 'lucide-react'
import {
  entryTitle, listCollectionEntries, listEntryVersions, restoreEntryVersion,
  type CollectionEntry, type EntryType, type EntryVersion, type RemoteCollection, type RestoreResult,
} from '@/app/lib/collection-entries'
import { connectAndroidSettings } from '@/app/lib/android-settings-channel'
import { inclusiveAllDayEndDate } from '@/app/(app)/calendar/lib/all-day'
import { useAndroidOverlayBack } from '@/app/lib/use-android-overlay-back'
import { ChoiceRow, Group, NoticeRow, Row, TextButton } from '../android/rows'
import { Confirm } from './confirm'

const PAGE = 50
const muted = 'text-[rgb(var(--muted))]'
const dateTime = (time: number, locale: string) => time
  ? new Date(time).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' }) : ''

/** The entries of a collection, newest change first, and the deleted ones that can still come back. */
export function CollectionEntries({ type, collection, writable, deleted: startDeleted = false }: {
  type: EntryType; collection: RemoteCollection; writable: boolean; deleted?: boolean
}) {
  const t = useTranslations('CollectionDetails')
  const guide = useTranslations('AndroidImportGuide')
  const lists = useTranslations('SystemSync')
  const android = useTranslations('AndroidSettings')
  const locale = useLocale()
  const [entries, setEntries] = useState<CollectionEntry[]>([])
  const [state, setState] = useState<'loading' | 'loaded' | 'failed'>('loading')
  const [reload, setReload] = useState(0)
  const [showDeleted, setShowDeleted] = useState(startDeleted)
  const [limit, setLimit] = useState(PAGE)
  const [open, setOpen] = useState<CollectionEntry | null>(null)
  const [result, setResult] = useState<RestoreResult | null>(null)
  const [titles, setTitles] = useState<ReadonlyMap<string, string>>(new Map())
  // A rename replaces the collection object; its entries stay the same.
  const latest = useRef(collection)
  latest.current = collection
  const { uid } = collection
  const closeDeleted = useCallback(() => { setShowDeleted(false); setLimit(PAGE) }, [])
  useAndroidOverlayBack(showDeleted && !startDeleted, closeDeleted)

  useEffect(() => {
    let active = true
    setState('loading')
    listCollectionEntries(type, latest.current, page => { if (active) setEntries(page) })
      .then(() => { if (active) setState('loaded') }, () => { if (active) setState('failed') })
    return () => { active = false }
  }, [type, uid, reload])

  const deletedEntries = useMemo(() => entries.filter(entry => entry.deleted), [entries])
  const list = useMemo(() => showDeleted ? deletedEntries : entries.filter(entry => !entry.deleted), [showDeleted, deletedEntries, entries])
  const shown = useMemo(() => list.slice(0, limit), [list, limit])

  // A deletion made on the web keeps no name itself, so read it from the version before.
  const named = useRef(new Map<string, string>())
  useEffect(() => {
    let active = true
    void (async () => {
      for (const entry of shown) {
        if (entry.title || !entry.deleted || named.current.has(entry.item.etag)) continue
        const versions = await listEntryVersions(type, latest.current, entry).catch(() => [])
        if (!active) return
        named.current.set(entry.item.etag, versions[0] ? entryTitle(type, versions[0].content, versions[0].meta) : '')
        setTitles(new Map(named.current))
      }
    })()
    return () => { active = false }
  }, [type, shown])
  const titleOf = (entry: CollectionEntry) => entry.title || titles.get(entry.item.etag) || lists('untitled')

  if (open) return <EntryView type={type} collection={collection} entry={open} title={titleOf(open)} writable={writable}
    onClose={() => setOpen(null)} onResult={next => {
      setResult(next)
      setOpen(null)
      setReload(value => value + 1)
    }} />

  return (
    <div className="space-y-4">
      {result && <p role={result === 'restored' ? 'status' : 'alert'} className="px-4">{t(`results.${result}`)}</p>}
      <Group label={`${showDeleted ? t('deleted') : t(`entries.${type}`)}${state === 'loaded' ? ` · ${list.length.toLocaleString(locale)}` : ''}`}>
        {shown.map(entry => (
          <button key={entry.uid} type="button" onClick={() => { setResult(null); setOpen(entry) }}
            className="flex min-h-12 w-full items-center gap-3 px-4 py-2 text-left hover:bg-[rgb(var(--primary))]/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[rgb(var(--focus-ring))]">
            <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
              <bdi className="block text-[rgb(var(--foreground))]">{titleOf(entry)}</bdi>
              <span className={`block text-xs ${muted}`}>{entry.changedAt ? t(entry.deleted ? 'deletedAt' : 'changedAt', { date: dateTime(entry.changedAt, locale) }) : ''}</span>
            </span>
            <ChevronRight aria-hidden="true" className={`h-4 w-4 shrink-0 ${muted}`} />
          </button>
        ))}
        {state === 'loading' && <NoticeRow><span role="status">{guide('loading')}</span></NoticeRow>}
        {state === 'failed' && <NoticeRow action={<TextButton onClick={() => setReload(value => value + 1)}>{android('retry')}</TextButton>}>
          <span role="alert">{t('loadFailed')}</span>
        </NoticeRow>}
        {state === 'loaded' && !list.length && <NoticeRow>{t('empty')}</NoticeRow>}
        {list.length > limit && <Row label={lists('more')} expanded={false} onClick={() => setLimit(value => value + PAGE)} />}
      </Group>
      {!showDeleted && state === 'loaded' && deletedEntries.length > 0 && (
        <Group><Row label={t('deleted')} value={deletedEntries.length.toLocaleString(locale)} onClick={() => { setLimit(PAGE); setResult(null); setShowDeleted(true) }} /></Group>
      )}
    </div>
  )
}

type Readable = { title: string; lines: string[] }

async function readable(type: EntryType, version: EntryVersion, locale: string): Promise<Readable | null> {
  try {
    if (type === 'notes') return { title: entryTitle(type, version.content, version.meta), lines: [version.content] }
    const core = await import('@silentsuite/core')
    if (type === 'contacts') {
      const contact = core.deserializeContact(version.content)
      return { title: contact.displayName, lines: [
        [contact.title, contact.organization].filter(Boolean).join(' · '),
        ...contact.phones.map(phone => phone.value), ...contact.emails.map(email => email.value),
        ...contact.addresses.map(({ street, postalCode, city, state, country }) => [street, postalCode, city, state, country].filter(Boolean).join(', ')),
        contact.birthday ?? '', contact.notes,
      ] }
    }
    const day = (date: Date) => date.toLocaleDateString(locale, { dateStyle: 'medium' })
    if (type === 'tasks') {
      const task = core.deserializeTask(version.content)
      return { title: task.title, lines: [task.due_date ? day(task.due_date) : '', task.location ?? '', task.description] }
    }
    const event = core.deserializeCalendarEvent(version.content)
    const [start, end] = event.allDay ? [day(event.startDate), day(inclusiveAllDayEndDate(event.endDate))]
      : [dateTime(event.startDate.getTime(), locale), dateTime(event.endDate.getTime(), locale)]
    return { title: event.title, lines: [start === end ? start : `${start} – ${end}`, event.location, event.description] }
  } catch {
    return null
  }
}

/** One entry with its earlier versions. Restoring asks first, because it changes every device. */
function EntryView({ type, collection, entry, title, writable, onClose, onResult }: {
  type: EntryType; collection: RemoteCollection; entry: CollectionEntry; title: string; writable: boolean
  onClose: () => void; onResult: (result: RestoreResult) => void
}) {
  const t = useTranslations('CollectionDetails')
  const guide = useTranslations('AndroidImportGuide')
  const android = useTranslations('AndroidSettings')
  const chrome = useTranslations('SharedChrome')
  const locale = useLocale()
  const [versions, setVersions] = useState<EntryVersion[] | null | 'failed'>(null)
  const [index, setIndex] = useState(0)
  const [shown, setShown] = useState<Readable | null>(null)
  const [source, setSource] = useState(false)
  const [asking, setAsking] = useState(false)
  const [busy, setBusy] = useState(false)
  const [retry, setRetry] = useState(0)
  const [noEmail, setNoEmail] = useState(false)
  const latest = useRef(collection)
  latest.current = collection
  useAndroidOverlayBack(true, onClose, !busy)
  useEffect(() => { window.scrollTo?.(0, 0) }, [])

  useEffect(() => {
    let active = true
    setVersions(null)
    listEntryVersions(type, latest.current, entry)
      .then(found => { if (active) setVersions(found) }, () => { if (active) setVersions('failed') })
    return () => { active = false }
  }, [type, entry, retry])

  const version = Array.isArray(versions) ? versions[index] : undefined
  useEffect(() => {
    let active = true
    if (version) void readable(type, version, locale).then(next => { if (active) setShown(next) })
    return () => { active = false }
  }, [type, version, locale])

  // Android writes the email with the calendar file, from the event as it last synced.
  const guests = type === 'calendar' && !entry.deleted && index === 0 && version &&
    /^ATTENDEE[;:]/im.test(version.content) && !/^X-SILENTSUITE-INVITE[;:]/im.test(version.content)
  const emailGuests = async () => {
    const client = connectAndroidSettings()
    setNoEmail(false)
    try {
      if (!client) throw new Error()
      await client.request({ operation: 'emailEventGuests', args: { uid: collection.uid, item: entry.uid } })
    } catch {
      setNoEmail(true)
    } finally {
      client?.close()
    }
  }
  const restorable = writable && version && (entry.deleted || version.etag !== entry.item.etag)
  return (
    <div className="space-y-4">
      <Group>
        {!version && <NoticeRow action={versions === 'failed' && <TextButton onClick={() => setRetry(value => value + 1)}>{android('retry')}</TextButton>}>
          <span role={versions ? 'alert' : 'status'}>{versions === null ? guide('loading') : versions === 'failed' ? t('loadFailed') : t('unreadable')}</span>
        </NoticeRow>}
        {version && <>
          <div className="space-y-1 px-4 py-3 [overflow-wrap:anywhere]">
            <bdi className="block font-medium text-[rgb(var(--foreground))]">{shown?.title || title}</bdi>
            {shown ? shown.lines.filter(Boolean).map((line, position) => (
              <bdi key={position} className={`block whitespace-pre-wrap ${muted}`}>{line}</bdi>
            )) : null}
          </div>
          {(versions as EntryVersion[]).length > 1 && <ChoiceRow label={t('version')} value={index} disabled={busy}
            options={(versions as EntryVersion[]).map((_, position) => position)}
            labels={(versions as EntryVersion[]).map(({ changedAt }, position) => dateTime(changedAt, locale) || String(position + 1))}
            onChange={setIndex} />}
          {type !== 'notes' && <Row label={t('source')} expanded={source} onClick={() => setSource(!source)} />}
          {source && type !== 'notes' && <pre dir="ltr" className={`overflow-x-auto px-4 py-3 text-xs ${muted}`}>{version.content}</pre>}
          {guests && <Row label={t('emailGuests')} onClick={() => void emailGuests()} />}
          {noEmail && <NoticeRow><span role="alert">{t('noEmail')}</span></NoticeRow>}
          {restorable && <Row label={t('restore')} disabled={busy} onClick={() => setAsking(true)} />}
        </>}
      </Group>
      {asking && version && <Confirm variant="warning" title={t('restoreTitle')} message={t('restoreMessage')} confirmLabel={t('restore')} cancelLabel={chrome('cancel')}
        onCancel={() => setAsking(false)} onConfirm={async () => {
          setAsking(false)
          setBusy(true)
          const result = await restoreEntryVersion(type, collection.uid, entry, version)
          setBusy(false)
          onResult(result)
        }} />}
    </div>
  )
}
