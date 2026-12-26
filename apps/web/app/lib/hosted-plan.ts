import { create } from 'zustand'
import { getAccountEpoch } from './account-epoch'

export type HostedPlan = 'free' | 'premium' | null

// A missing plan is the legacy contract. planId also defaults to "free" for
// accounts without a known plan, so it is never evidence of a limit.
export function parseHostedPlan(value: unknown): HostedPlan {
  return value === 'free' || value === 'premium' ? value : null
}

export interface FreeUsage {
  revision: number
  storagePercent: number | null
  editableCollections: string[]
  ownedCollections: string[]
  incomingCollections: string[]
}

function ids(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(id => typeof id === 'string' && id.length > 0)
}

export function parseFreeUsage(value: unknown): FreeUsage | null {
  if (!value || typeof value !== 'object') return null
  const body = value as Record<string, unknown>
  const storagePercent = body.plan === 'premium' ? null : body.storagePercent
  const { revision, editableCollections, ownedCollections, incomingCollections } = body
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0
    || (body.plan !== 'premium' && body.plan !== 'free')
    || (body.plan === 'free' && (typeof storagePercent !== 'number' || !Number.isInteger(storagePercent)
      || storagePercent < 0 || storagePercent > 100)) || !ids(editableCollections)
    || !ids(ownedCollections) || !ids(incomingCollections)) return null
  return { revision, storagePercent: typeof storagePercent === 'number' ? storagePercent : null, editableCollections, ownedCollections, incomingCollections }
}

export const FREE_NOTES = 10

// Note choices travel only inside encrypted preferences. Avoid duplicating
// them in localStorage or including them in the opaque selection API.
interface Selection {
  epoch: number
  usage: FreeUsage | null
  notes: string[] | null
  noteRevision?: string
}
export const useFreeSelection = create<Selection>(() => ({ epoch: -1, usage: null, notes: null }))

export function currentUsage() {
  const selection = useFreeSelection.getState()
  return selection.epoch === getAccountEpoch() ? selection.usage : null
}

export function collectionPaused(uid: string | undefined, usage = currentUsage()) {
  return !!uid && !!usage && !usage.editableCollections.includes(uid)
    && (usage.ownedCollections.includes(uid) || usage.incomingCollections.includes(uid))
}

/** Collections that count towards the account's own Free limit; the access level until the usage is known. */
export function ownedCollections<T extends { uid: string; accessLevel?: number }>(rows: readonly T[], usage: FreeUsage | null) {
  return rows.filter(row => usage?.ownedCollections.includes(row.uid) ?? row.accessLevel === 1)
}

interface Row { id: string; notebookId?: string }
/**
 * Notes listed only because this browser still holds text of them: the server no longer lists them
 * (deleted elsewhere), so they take up none of the notes Free includes. The note store keeps this.
 */
export const unlistedNoteIds = new Set<string>()

export function ownNotes<T extends Row>(notes: readonly T[], usage: FreeUsage | null) {
  return notes.filter(note => !unlistedNoteIds.has(note.id) && !usage?.incomingCollections.includes(note.notebookId ?? ''))
}

export function editableNotes(notes: readonly Row[], selection = useFreeSelection.getState()) {
  const active = selection.epoch === getAccountEpoch()
  const usage = active ? selection.usage : null
  const available = ownNotes(notes, usage).filter(note => !collectionPaused(note.notebookId, usage))
    .map(note => note.id).sort()
  if (active && selection.notes && available.length > FREE_NOTES) {
    return selection.notes.filter(id => available.includes(id)).slice(0, FREE_NOTES)
  }
  return available.length > FREE_NOTES ? [] : available
}

// A separate encrypted item keeps preference edits and older preference writers
// from overwriting the selection. Its non-JSON prefix makes older readers skip it.
export const NOTE_CHOICE_PREFIX = 'silentsuite-note-choice-v1\n'

export function parseNoteChoice(content: string) {
  if (!content.startsWith(NOTE_CHOICE_PREFIX)) return null
  const value = JSON.parse(content.slice(NOTE_CHOICE_PREFIX.length))
  if (!ids(value?.notes) || value.notes.length > FREE_NOTES || new Set(value.notes).size !== value.notes.length
    || typeof value.revision !== 'string' || !value.revision) throw new Error('Invalid encrypted choice')
  return { notes: value.notes as string[], noteRevision: value.revision as string }
}

const OFFLINE_CHOICES = 'hosted-choices-v1'

// Only the encrypted account cache receives UIDs. It is cleared with the
// account, and the payload itself binds the choices to the restored key.
export async function cacheFreeChoices(fingerprint: string, selection: Selection) {
  const { usage, notes, noteRevision, epoch } = selection
  if (!usage || usage.storagePercent === null || epoch !== getAccountEpoch()) return
  const { putItem } = await import('./data-cache')
  if (epoch !== getAccountEpoch() || selection !== useFreeSelection.getState()) return
  await putItem({
    collectionType: 'preferences', collectionUid: OFFLINE_CHOICES, itemUid: OFFLINE_CHOICES,
    lastModified: Date.now(), content: JSON.stringify({ fingerprint, usage, notes, noteRevision }),
  }, epoch)
}

export async function restoreFreeChoices(fingerprint: string, epoch: number) {
  const { getItemsByType } = await import('./data-cache')
  const rows = await getItemsByType('preferences')
  const row = rows.find(item => item.itemUid === OFFLINE_CHOICES && item.collectionUid === OFFLINE_CHOICES)
  if (!row || epoch !== getAccountEpoch() || currentUsage()) return
  const stored = JSON.parse(row.content)
  if (stored?.fingerprint !== fingerprint) return
  const usage = parseFreeUsage({ ...stored.usage, plan: 'free' })
  if (!usage) return
  const choice = stored.notes === null ? null : parseNoteChoice(NOTE_CHOICE_PREFIX + JSON.stringify({
    notes: stored.notes, revision: stored.noteRevision,
  }))
  useFreeSelection.setState({ epoch, usage, notes: choice?.notes ?? null, noteRevision: choice?.noteRevision })
}
