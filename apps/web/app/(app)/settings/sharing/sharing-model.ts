import type { CollectionAccessLevel } from '@silentsuite/core'
import type { useTranslations } from 'next-intl'

export type SharingCollectionType = 'calendar' | 'tasks' | 'contacts' | 'notes'

export type CollectionCard = {
  type: SharingCollectionType
  uid: string
  name: string
  accessLevel?: number
  /** The generated Birthdays calendar: listed for information, never shareable. */
  managed?: boolean
}

export type Member = { username: string; accessLevel: number }

/** Page order of the collection groups. */
export const COLLECTION_TYPES: readonly SharingCollectionType[] = ['calendar', 'contacts', 'tasks', 'notes']

/** `useTranslations('SettingsInvitations')`: every text of this page. */
export type SharingText = ReturnType<typeof useTranslations>

/** Option order for access selects: the least access first, so the default is the safest. */
export const ACCESS_LEVEL_OPTIONS: readonly CollectionAccessLevel[] = ['readOnly', 'readWrite', 'admin']

export function collectionName(collection: any, fallback: string): string {
  try {
    return collection?.getMeta?.()?.name || collection?.meta?.name || fallback
  } catch {
    return fallback
  }
}

export function accessLevelLabel(t: SharingText, accessLevel?: number): string {
  return t(accessLevel === 1 ? 'admin' : accessLevel === 0 ? 'readOnly' : accessLevel === 2 ? 'readWrite' : 'unknownAccess')
}

export function accessLevelValue(accessLevel?: number): CollectionAccessLevel {
  if (accessLevel === 1) return 'admin'
  if (accessLevel === 2) return 'readWrite'
  return 'readOnly'
}

export function outgoingInvitationTitle(t: SharingText, invitation: any): string {
  return invitation?.username || invitation?.toUsername || t('unknownRecipient')
}

/** "A", "A and B", "A, B and C". */
export function joinNames(t: SharingText, names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? ''
  return t('and', { names: names.slice(0, -1).join(', '), last: names[names.length - 1]! })
}

/** First two names, then "+N more". */
export function shortNameList(t: SharingText, names: readonly string[]): string {
  if (names.length <= 2) return names.join(', ')
  return t('more', { names: names.slice(0, 2).join(', '), count: names.length - 2 })
}

export function sameName(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false
  return a.trim().toLowerCase() === b.trim().toLowerCase()
}

export type AccessSummary =
  | { state: 'loading' }
  | { state: 'shared' | 'unshared' | 'unknown'; summary: string }

/**
 * Who can see a collection, as one row summary. A collection counts as shared when it has
 * members other than you, a pending sent invitation, or you are not its admin.
 * Each list is undefined while loading and null when it could not be read. "Only you" is
 * claimed only when both lists were read; a collection with an unreadable list is unknown.
 */
export function accessSummary(
  t: SharingText,
  card: CollectionCard,
  otherMembers: readonly Member[] | null | undefined,
  pendingNames: readonly string[] | null | undefined,
): AccessSummary {
  if (card.managed) return { state: 'unshared', summary: t('birthdaysSummary') }
  if (card.accessLevel !== 1) {
    return { state: 'shared', summary: t('sharedWithYou', { access: accessLevelLabel(t, card.accessLevel) }) }
  }
  const pending = pendingNames ?? []
  const members = otherMembers?.map((member) => member.username) ?? []
  if (members.length > 0 && pending.length > 0) {
    return { state: 'shared', summary: `${shortNameList(t, members)} · ${t('invitesPending', { count: pending.length })}` }
  }
  if (members.length > 0) return { state: 'shared', summary: shortNameList(t, members) }
  if (pending.length > 0) {
    return { state: 'shared', summary: t('namesInvited', { names: shortNameList(t, pending), count: pending.length }) }
  }
  if (otherMembers === null || pendingNames === null) return { state: 'unknown', summary: t('unknownMembers') }
  if (otherMembers === undefined || pendingNames === undefined) return { state: 'loading' }
  return { state: 'unshared', summary: t('onlyYou') }
}

/**
 * Labels that tell collections apart in one message: the name alone when it is unique, the
 * type when names collide across types, and a number when they collide within one type.
 * Every label is unique, even against a collection literally named like a generated label.
 */
export function distinctLabels(t: SharingText, cards: readonly CollectionCard[]): Map<string, string> {
  const labels = new Map<string, string>()
  const used = new Set<string>()
  const duplicates: CollectionCard[] = []
  // Unique names keep their text and are reserved first.
  for (const card of cards) {
    if (cards.filter((other) => other.name === card.name).length === 1) {
      labels.set(card.uid, card.name)
      used.add(card.name)
    } else {
      duplicates.push(card)
    }
  }
  for (const card of duplicates) {
    const type = t('kindInText', { type: card.type })
    const sameType = duplicates.filter((other) => other.name === card.name && other.type === card.type)
    const candidate = (n: number) => (n === 0 ? `${card.name} (${type})` : `${card.name} (${type} ${n})`)
    let n = sameType.length === 1 ? 0 : sameType.indexOf(card) + 1
    while (used.has(candidate(n))) n = n === 0 ? 2 : n + 1
    labels.set(card.uid, candidate(n))
    used.add(candidate(n))
  }
  // Callers list labels in map order, so return them in the original card order.
  return new Map(cards.map((card) => [card.uid, labels.get(card.uid) ?? card.name]))
}

/** Honest outcome of a share: names exactly what was sent and what was not. */
export function shareResultMessage(t: SharingText, username: string, sent: readonly string[], failed: readonly string[], managed: readonly string[]): string {
  const parts: string[] = []
  if (sent.length > 0) parts.push(t('shareSent', { collections: joinNames(t, sent), username }))
  if (failed.length > 0) parts.push(t('shareNotSent', { collections: joinNames(t, failed) }))
  if (managed.length > 0) parts.push(t('shareBirthdays', { collections: joinNames(t, managed) }))
  return parts.join(' ')
}

export function groupCards<T extends { card: CollectionCard }>(rows: readonly T[]): { type: SharingCollectionType; rows: T[] }[] {
  return COLLECTION_TYPES
    .map((type) => ({ type, rows: rows.filter((row) => row.card.type === type) }))
    .filter((group) => group.rows.length > 0)
}
