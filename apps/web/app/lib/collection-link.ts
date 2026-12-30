import { getAccountEpoch, isCurrentAccountEpoch } from './account-epoch'
import type { EntryType } from './collection-entries'

const types: readonly EntryType[] = ['calendar', 'contacts', 'tasks', 'notes']
const collectionUid = /^[A-Za-z0-9_-]{1,128}$/

export interface CollectionRoute { type: EntryType; uid?: string; deleted: boolean }

/** The fragment names the collection, like the other Android settings pages. Without a uid the page asks which one. */
export function collectionHref({ type, uid, deleted }: { type: EntryType; uid?: string; deleted?: boolean }): string {
  return `/settings/collection/#${type}${uid ? '/' + uid : ''}${deleted ? '/deleted' : ''}`
}

export function parseCollectionHash(hash: string): CollectionRoute | null {
  const [type, ...rest] = hash.replace(/^#/, '').split('/')
  const deleted = rest.at(-1) === 'deleted'
  if (deleted) rest.pop()
  const [uid, ...more] = rest
  if (!types.includes(type as EntryType) || more.length || (uid !== undefined && !collectionUid.test(uid))) return null
  return { type: type as EntryType, uid, deleted }
}

const SHARING_HASH = '#collection='

export const collectionSharingHref = (uid: string) => '/settings/sharing/' + SHARING_HASH + uid

export function sharingCollection(hash: string): string | null {
  const uid = hash.startsWith(SHARING_HASH) ? hash.slice(SHARING_HASH.length) : ''
  return collectionUid.test(uid) ? uid : null
}

export interface ImportTarget { type: 'calendar' | 'contacts' | 'tasks'; uid: string; name: string }

// Android admits imports only on the exact Import and export address, so the chosen
// collection can't travel in it. It is taken once and never outlives this document.
let importTarget: { epoch: number; target: ImportTarget } | null = null

export function setImportTarget(target: ImportTarget) {
  importTarget = { epoch: getAccountEpoch(), target }
}

export function takeImportTarget(): ImportTarget | null {
  const taken = importTarget
  importTarget = null
  return taken && isCurrentAccountEpoch(taken.epoch) ? taken.target : null
}
