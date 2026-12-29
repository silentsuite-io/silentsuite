import { getAccountEpoch, isCurrentAccountEpoch } from './account-epoch'

/** A note, or a new note in a notebook or in the usual one (null). */
export type NoteTarget = { note: string } | { notebook: string | null }

export const NOTE_TARGET_EVENT = 'silentsuite-note-target'
const LIFETIME = 60_000
// A home screen widget asked for it (AppRoutes.note). Its private ID stays out of the address and the history.
let waiting: { target: NoteTarget; epoch: number; until: number } | null = null

/** Keeps the note place in [path] for the Notes page. False when [path] is another place. */
export function offerNoteTarget(path: string): boolean {
  const [, kind, id] = /^\/notes\/#(note|new)(?:\/([A-Za-z0-9_-]{1,128}))?$/.exec(path) ?? []
  if (!kind || (kind === 'note' && !id)) return false
  waiting = {
    target: kind === 'note' ? { note: id! } : { notebook: id ?? null },
    epoch: getAccountEpoch(), until: Date.now() + LIFETIME,
  }
  window.dispatchEvent(new Event(NOTE_TARGET_EVENT))
  return true
}

/** Once, for the account it was offered to, and only while the tap is recent. */
export function takeNoteTarget(): NoteTarget | null {
  const offered = waiting
  waiting = null
  return offered && isCurrentAccountEpoch(offered.epoch) && Date.now() < offered.until ? offered.target : null
}
