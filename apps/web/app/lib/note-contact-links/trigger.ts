import type { NoteContactRef } from '@silentsuite/core'

type LinkMove = { domain?: string; epoch: number; source: NoteContactRef; destination: NoteContactRef }
type LinkSync = {
  refresh: (epoch: number) => void
  reset: () => void
  allDomains?: () => boolean
  moved: (move: LinkMove) => void
}

let current: LinkSync | undefined

export function bindNoteContactLinkSync(sync: LinkSync): () => void {
  current = sync
  return () => {
    if (current === sync) current = undefined
  }
}

export function requestNoteContactLinkRefresh(epoch: number): void {
  current?.refresh(epoch)
}

export function resetNoteContactLinks(): void {
  current?.reset()
}

export function tracksLinkMoves(domain = 'notes'): boolean {
  return domain === 'notes' || domain === 'contacts' || !!current?.allDomains?.()
}

export function noteContactLinkMoveCommitted(move: LinkMove): void {
  if (!tracksLinkMoves(move.domain)) return
  current?.moved(move)
}
