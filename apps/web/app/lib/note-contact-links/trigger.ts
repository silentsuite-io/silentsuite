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

export function noteContactLinkMoveCommitted(move: LinkMove): void {
  if (move.domain && move.domain !== 'notes' && !current?.allDomains?.()) return
  current?.moved(move)
}
