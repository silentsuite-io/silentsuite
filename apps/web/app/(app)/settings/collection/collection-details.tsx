'use client'

import { useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { Input } from '@silentsuite/ui'
import { CollectionColorPicker, PRESET_COLORS } from '@/app/components/CollectionColorPicker'
import {
  selectManagedBirthdayCalendarIds, selectRetiredBirthdayCalendarIds, useBirthdayMarkerStore,
} from '@/app/lib/birthday-calendar/markers'
import { getAccountEpoch } from '@/app/lib/account-epoch'
import { canDeleteCollection, canWriteCollection } from '@/app/lib/collection-access'
import type { EntryType, RemoteCollection } from '@/app/lib/collection-entries'
import { collectionHref, collectionSharingHref, parseCollectionHash, setImportTarget } from '@/app/lib/collection-link'
import { collectionPaused } from '@/app/lib/hosted-plan'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { Group, NoticeRow, Row, TextButton } from '../android/rows'
import { useAndroidSettingsHash } from '../android/settings-list'
import { CollectionEntries } from './collection-entries'
import { Confirm } from './confirm'
import { LinkedCalendar } from './linked-calendar'

const muted = 'text-[rgb(var(--muted))]'
const listTexts = { calendar: 'CalendarViewsCalendarList', contacts: 'ContactsLists', tasks: 'TasksLists' } as const

interface CollectionInfo { name: string; description: string; color?: string }

function infoOf(collection: RemoteCollection): CollectionInfo {
  try {
    const { name, description, color } = (collection.getMeta() ?? {}) as Record<string, unknown>
    return {
      name: typeof name === 'string' ? name : '',
      description: typeof description === 'string' ? description : '',
      color: typeof color === 'string' && /^#[0-9a-f]{6}/i.test(color) ? color.slice(0, 7) : undefined,
    }
  } catch {
    return { name: '', description: '' }
  }
}

/** Everything about one collection in the Android app: name, color, sharing, entries with their versions, delete. */
export function CollectionDetailsPage() {
  const t = useTranslations('CollectionDetails')
  const guide = useTranslations('AndroidImportGuide')
  const lists = useTranslations('SystemSync')
  const route = parseCollectionHash(useAndroidSettingsHash())
  const ready = useEtebaseStore(state => state.isInitialized)
  const account = useEtebaseStore(state => state.account)
  const all = useEtebaseStore(state => state.collections)
  const collections = (route ? all[route.type] : []) as RemoteCollection[]
  if (!route || !ready) return <p role="status" className={`px-4 ${muted}`}>{ready ? t('gone') : guide('loading')}</p>
  // One address book needs no question.
  const uid = route.uid ?? (collections.length === 1 ? collections[0]!.uid : undefined)
  const collection = collections.find(candidate => candidate.uid === uid)
  if (!uid && collections.length) return (
    <Group label={route.type === 'notes' ? undefined : lists(`collections.${route.type}`)}>
      {collections.map(candidate => (
        <Row key={candidate.uid} label={infoOf(candidate).name || lists('untitled')}
          href={collectionHref({ ...route, uid: candidate.uid })} />
      ))}
    </Group>
  )
  // Linked calendars are not among the app's own; Android answers only for one of them.
  if (uid && !collection && route.type === 'calendar') return <LinkedCalendar key={uid} uid={uid} />
  if (!account || !collection) return <p role="status" className={`px-4 ${muted}`}>{t('gone')}</p>
  return route.deleted
    ? <CollectionEntries key={uid} type={route.type} collection={collection} writable={canRestore(collection)} deleted />
    : <Details key={uid} type={route.type} collection={collection} />
}

const canRestore = (collection: RemoteCollection) => canWriteCollection(collection) && !collectionPaused(collection.uid)

function Details({ type, collection }: { type: EntryType; collection: RemoteCollection }) {
  const t = useTranslations('CollectionDetails')
  const lists = useTranslations('SystemSync')
  const settings = useTranslations('SettingsNavigation')
  const transfer = useTranslations('AndroidTransfers')
  const router = useRouter()
  const fingerprint = useEtebaseStore(state => state.accountFingerprint)
  const markers = useBirthdayMarkerStore(state => state.snapshot)
  const signedInWritable = useAuthStore(state => state.canWrite())
  const [editing, setEditing] = useState(false)
  const { name, description, color } = infoOf(collection)
  // Birthdays writes its own calendars, so nothing here may change them.
  const birthdays = type === 'calendar' && [selectManagedBirthdayCalendarIds, selectRetiredBirthdayCalendarIds]
    .some(select => select(markers, getAccountEpoch(), fingerprint).includes(collection.uid))
  const writable = signedInWritable && !birthdays && canRestore(collection)
  const admin = signedInWritable && !birthdays && canDeleteCollection(collection)

  return (
    <div className="space-y-4">
      <Group>
        <div className="flex min-h-12 items-center gap-3 px-4 py-2">
          <span aria-hidden="true" className="h-4 w-4 shrink-0 rounded-sm border border-[rgb(var(--border))]" style={{ backgroundColor: color ?? PRESET_COLORS[0] }} />
          <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
            <bdi className="block font-medium text-[rgb(var(--foreground))]">{name || lists('untitled')}</bdi>
            {description && <bdi className={`block text-xs ${muted}`}>{description}</bdi>}
            {!writable && <span className={`block text-xs ${muted}`}>{lists('readOnly')}</span>}
          </div>
          {admin && !editing && <TextButton onClick={() => setEditing(true)}>{t('edit')}</TextButton>}
        </div>
        {editing && <EditForm type={type} uid={collection.uid} initial={{ name, description, color }} onClose={() => setEditing(false)} />}
      </Group>
      {!birthdays && (
        <Group>
          <Row label={settings('sharing')} href={collectionSharingHref(collection.uid)} />
          {type !== 'notes' && writable && <Row label={transfer('import')} onClick={() => {
            setImportTarget({ type, uid: collection.uid, name })
            router.push('/settings/android/#transfers')
          }} />}
        </Group>
      )}
      <CollectionEntries type={type} collection={collection} writable={writable} />
      {/* Deleting a notebook has checks of its own beside the notebook list. */}
      {type !== 'notes' && admin && <DeleteRow type={type} collection={collection} name={name} />}
    </div>
  )
}

function EditForm({ type, uid, initial, onClose }: { type: EntryType; uid: string; initial: CollectionInfo; onClose: () => void }) {
  const t = useTranslations('CollectionDetails')
  const chrome = useTranslations('SharedChrome')
  const android = useTranslations('AndroidSettings')
  const updateCollectionMeta = useEtebaseStore(state => state.updateCollectionMeta)
  const [opened] = useState(initial)
  const [name, setName] = useState(initial.name)
  const [description, setDescription] = useState(initial.description)
  const [color, setColor] = useState(initial.color ?? PRESET_COLORS[0]!)
  const [saving, setSaving] = useState(false)
  return (
    <form className="space-y-3 px-4 py-3" onSubmit={async event => {
      event.preventDefault()
      if (saving || !name.trim()) return
      // The collection can refresh while the form is open.
      const changes = {
        ...(name.trim() !== opened.name.trim() ? { name: name.trim() } : {}),
        ...(description.trim() !== opened.description.trim() ? { description: description.trim() } : {}),
        ...(color !== (opened.color ?? PRESET_COLORS[0]) ? { color } : {}),
      }
      if (!Object.keys(changes).length) return onClose()
      setSaving(true)
      const saved = await updateCollectionMeta(type, uid, changes)
      setSaving(false)
      if (saved) onClose()
    }}>
      <fieldset disabled={saving} className="min-w-0 space-y-3">
        <label className="block">{t('name')}<Input autoFocus value={name} onChange={event => setName(event.target.value)} /></label>
        <label className="block">{t('description')}<Input value={description} onChange={event => setDescription(event.target.value)} /></label>
        <CollectionColorPicker value={color} onChange={setColor} />
        <div className="flex justify-end gap-1">
          <TextButton onClick={onClose}>{chrome('cancel')}</TextButton>
          <button type="submit" disabled={!name.trim()} className="min-h-11 rounded-md bg-[rgb(var(--primary-strong))] px-4 font-medium text-white disabled:opacity-60">
            {android('setProxy')}
          </button>
        </div>
      </fieldset>
    </form>
  )
}

function DeleteRow({ type, collection, name }: { type: Exclude<EntryType, 'notes'>; collection: RemoteCollection; name: string }) {
  const t = useTranslations('CollectionDetails')
  const lists = useTranslations('SystemSync')
  const shared = useTranslations('SharedCollections')
  const texts = useTranslations(listTexts[type])
  const router = useRouter()
  const last = useEtebaseStore(state => state.collections[type].length <= 1)
  const deleteCollection = useEtebaseStore(state => state.deleteCollection)
  const [asking, setAsking] = useState(false)
  const [busy, setBusy] = useState(false)
  const [refused, setRefused] = useState(false)
  useEffect(() => { setRefused(false) }, [collection])
  const label = texts((type === 'calendar' ? 'deleteLabel' : 'delete') as never)
  return (
    <Group>
      {last
        ? <NoticeRow>{shared('createAnotherBeforeDeleting', { kind: type, type })}</NoticeRow>
        : <Row danger disabled={busy} label={label} onClick={() => setAsking(true)} />}
      {refused && <NoticeRow><span role="alert">{t('unsaved')}</span></NoticeRow>}
      {asking && <Confirm title={label} message={texts('deleteConfirm' as never, { name: name || lists('untitled') } as never)}
        onCancel={() => setAsking(false)} onConfirm={async () => {
          setAsking(false)
          setBusy(true)
          setRefused(false)
          const deleted = await deleteCollection(type, collection.uid, { onRefused: () => setRefused(true) })
          setBusy(false)
          if (deleted) router.replace(`/${type}/`)
        }} />}
    </Group>
  )
}
