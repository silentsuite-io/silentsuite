'use client'

import type { ItemMeta } from '@silentsuite/core'
import { assertCurrentAccountEpoch, getAccountEpoch } from '@/app/lib/account-epoch'
import { phoneEditsWaiting } from '@/app/lib/android-unsent-changes'
import { androidDomainVisible, captureAndroidNotesAccess, assertAndroidNotesAccess, runAndroidCollectionWrite } from '@/app/lib/android-presentation'
import { canWriteCollection } from '@/app/lib/collection-access'
import { collectionPaused } from '@/app/lib/hosted-plan'
import { getAll as getQueuedMutations } from '@/app/lib/offline-queue'
import { assertOfflineQueueAccountGuard, captureOfflineQueueAccountGuard } from '@/app/lib/offline-queue-account'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { refreshAndroidCollections, useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useSyncStore } from '@/app/stores/use-sync-store'

type Core = typeof import('@silentsuite/core')
export type RemoteCollection = Awaited<ReturnType<Core['getCollection']>>
type Item = Awaited<ReturnType<Core['listItems']>>['items'][number]
export type EntryType = 'calendar' | 'contacts' | 'tasks' | 'notes'

export interface CollectionEntry {
  uid: string
  /** Empty when the entry names nothing or can't be read. */
  title: string
  changedAt: number
  deleted: boolean
  item: Item
}

export interface EntryVersion {
  etag: string
  changedAt: number
  content: string
  meta: ItemMeta
}

export type RestoreResult = 'restored' | 'changed' | 'unsaved' | 'readOnly' | 'failed'

const changedAt = (meta: ItemMeta) => typeof meta.mtime === 'number' && Number.isFinite(meta.mtime) ? meta.mtime : 0

function metaOf(item: Item): ItemMeta {
  try {
    return (item.getMeta() ?? {}) as ItemMeta
  } catch {
    return {}
  }
}

async function textOf(item: { getContent(): Promise<Uint8Array | string> }): Promise<string> {
  const content = await item.getContent()
  return typeof content === 'string' ? content : new TextDecoder().decode(content)
}

/** The first `name` property of the entry itself, unfolded and unescaped. */
function property(content: string, component: string, name: string): string {
  const start = content.toUpperCase().indexOf(`BEGIN:${component}`)
  if (start < 0) return ''
  const value = new RegExp(`^${name}(?:;(?:"[^"\\r\\n]*"|[^":\\r\\n])*)?:(.*)$`, 'im')
    .exec(content.slice(start).replace(/\r?\n[ \t]/g, ''))?.[1]
  return (value ?? '').replace(/\\n/gi, ' ').replace(/\\(.)/g, '$1').trim()
}

const components = {
  calendar: ['VEVENT', 'SUMMARY'], tasks: ['VTODO', 'SUMMARY'], contacts: ['VCARD', 'FN'],
} as const

export function entryTitle(type: EntryType, content: string, meta: ItemMeta): string {
  if (type === 'notes') return typeof meta.name === 'string' ? meta.name.trim() : ''
  const [component, name] = components[type]
  return property(content, component, name)
}

const entryUid = (type: EntryType, content: string) =>
  type === 'notes' ? '' : property(content, components[type][0], 'UID')

/** The account and, for notes, the owner this page was opened for. Every answer is checked against them. */
function session(type: EntryType) {
  const { account } = useEtebaseStore.getState()
  if (!account) throw new Error('No account')
  const epoch = getAccountEpoch()
  const notes = captureAndroidNotesAccess(type)
  const check = () => {
    assertCurrentAccountEpoch(epoch)
    assertAndroidNotesAccess(notes)
    if (useEtebaseStore.getState().account !== account) throw new Error('Account changed')
  }
  check()
  return { account, check }
}

/**
 * Every entry of a collection, straight from the server: this page also works while Android keeps
 * the items. `onPage` receives the list so far. Deletions whose details were cleaned up for good
 * (empty and dated 0) are left out, because nothing of them can come back.
 */
export async function listCollectionEntries(
  type: EntryType, collection: RemoteCollection, onPage: (entries: CollectionEntry[]) => void,
): Promise<void> {
  const { account, check } = session(type)
  const core = await import('@silentsuite/core')
  const entries = new Map<string, CollectionEntry>()
  let stoken: string | null = null
  for (;;) {
    const page = await core.listItems(account, collection, stoken)
    check()
    for (const item of page.items) {
      const meta = metaOf(item)
      const content = await textOf(item).catch(() => '')
      // Links between notes and contacts are stored beside the notes and are no entries of their own.
      if ((item.isDeleted && !content && meta.mtime === 0) || (type === 'notes' && !core.isMarkdownNoteItem(meta))) {
        entries.delete(item.uid)
        continue
      }
      entries.set(item.uid, { uid: item.uid, title: entryTitle(type, content, meta), changedAt: changedAt(meta), deleted: item.isDeleted, item })
    }
    check()
    onPage([...entries.values()].sort((a, b) => b.changedAt - a.changedAt))
    if (page.done) return
    if (!page.stoken || page.stoken === stoken) throw new Error('The entry list did not advance')
    stoken = page.stoken
  }
}

/** The readable versions of an entry, newest first. A web deletion keeps no content itself, only earlier versions do. */
export async function listEntryVersions(type: EntryType, collection: RemoteCollection, entry: CollectionEntry): Promise<EntryVersion[]> {
  const { account, check } = session(type)
  const core = await import('@silentsuite/core')
  const versions = new Map<string, EntryVersion>()
  const add = async (item: Item) => {
    try {
      const content = await textOf(item)
      if (content || (type === 'notes' && !item.isDeleted)) {
        versions.set(item.etag, { etag: item.etag, changedAt: changedAt(metaOf(item)), content, meta: metaOf(item) })
      }
    } catch {
      // A version that can't be read can't be restored either.
    }
  }
  await add(entry.item)
  let iterator: string | null = null
  for (;;) {
    const page = await core.listItemRevisions(account, collection, entry.item, iterator)
    check()
    for (const item of page.items) if (!versions.has(item.etag)) await add(item)
    if (page.done || !page.iterator || page.iterator === iterator) break
    iterator = page.iterator
  }
  check()
  return [...versions.values()]
}

/**
 * Puts a version back. An existing entry is replaced only while the server still has the version
 * shown here. A deleted one can't be revived (its deletion stays), so it returns as a new entry.
 */
export function restoreEntryVersion(
  type: EntryType, collectionUid: string, entry: CollectionEntry, version: EntryVersion,
): Promise<RestoreResult> {
  return runAndroidCollectionWrite<RestoreResult>(type, 'failed', async () => {
    const { account, check } = session(type)
    if (!useAuthStore.getState().canWrite()
      || (useAuthStore.getState().hostedPlan === 'free' && collectionPaused(collectionUid))) return 'readOnly'
    const state = useEtebaseStore.getState()
    const guard = captureOfflineQueueAccountGuard(state, type)
    if (!guard) return 'failed'
    const queued = await getQueuedMutations(guard)
    if (queued.some(edit => edit.collectionType === type && edit.itemUid === entry.uid)) return 'unsaved'
    // The phone's next sync would put its edit back on top.
    if (!entry.deleted && await phoneEditsWaiting(type, collectionUid, entry.uid)) return 'unsaved'
    check()
    const core = await import('@silentsuite/core')
    // Access can have changed since the page opened, so both it and the marker come fresh from the server.
    const collection = await core.getCollection(account, collectionUid)
    check()
    if (collection.isDeleted || !canWriteCollection(collection)) return 'readOnly'
    if (type === 'calendar' && core.parseBirthdayMarker(await textOf(collection))) return 'readOnly'
    const meta = { ...version.meta, mtime: Date.now() }
    const beforeDispatch = () => {
      check()
      assertOfflineQueueAccountGuard(guard, useEtebaseStore.getState())
    }
    if (entry.deleted) {
      const uid = entryUid(type, version.content)
      if (uid && await liveUidExists(type, account, collection, uid, check)) return 'changed'
      // The item name is an id of the deleted item, except for notes, where it is the title.
      const { name, ...rest } = meta
      await core.createItem(account, collection, version.content, type === 'notes' ? { ...rest, name } : rest, beforeDispatch)
    } else {
      const saved = await core.updateItemIfUnchanged(account, collection, entry.item, version.content, meta, { beforeDispatch })
      if (saved.kind === 'conflict') return 'changed'
    }
    if (androidDomainVisible(type)) useSyncStore.getState().simulateSyncCycle()
    else refreshAndroidCollections()
    return 'restored'
  }).catch(() => 'failed' as const)
}

/** Restoring the same deletion twice, or one already recreated elsewhere, would leave two copies. */
async function liveUidExists(
  type: EntryType, account: Parameters<Core['listItems']>[0], collection: RemoteCollection, uid: string, check: () => void,
): Promise<boolean> {
  const core = await import('@silentsuite/core')
  let stoken: string | null = null
  for (;;) {
    const page = await core.listItems(account, collection, stoken)
    check()
    for (const item of page.items) {
      if (!item.isDeleted && entryUid(type, await textOf(item).catch(() => '')) === uid) return true
    }
    if (page.done) return false
    if (!page.stoken || page.stoken === stoken) throw new Error('The entry list did not advance')
    stoken = page.stoken
  }
}
