import type { NoteContactPair as Pair, NoteContactRef as Ref } from '@silentsuite/core'
import { openQueuePayload, sealQueuePayload } from '../data-cache'
import { readReplicaName, saveReplicaName } from '../secure-storage'

export interface Change { pair: Pair; active: boolean; legacy: boolean }
export interface Move { domain: string; source: Ref; destination: Ref }
export interface LinkCopy { moves: Move[]; pairs: readonly Pair[]; pending: Change[] }

// A separate sealed value keeps endpoint identifiers out of queue indexes and public exports.
// Serialize read/modify/write across tabs. Never acknowledge an offline edit without a commit.
export async function withLinkCopy<T>(
  account: string, epoch: number, current: () => boolean,
  work: (copy: LinkCopy, save: () => Promise<boolean>) => Promise<T>,
): Promise<T> {
  const name = account + '|private-links|1'
  if (!navigator.locks || !globalThis.indexedDB) return work({ moves: [], pairs: [], pending: [] }, async () => false)
  return navigator.locks.request(name, async () => {
    if (!current()) throw new Error('Inactive link session')
    const sealed = await readReplicaName(name)
    let copy: LinkCopy = { moves: [], pairs: [], pending: [] }
    if (sealed) {
      const result = await openQueuePayload(sealed, name, epoch)
      if (result.kind !== 'opened') throw new Error('Private links unavailable')
      copy = JSON.parse(result.plaintext)
    }
    if (!current()) throw new Error('Inactive link session')
    return work(copy, async () => {
      const value = await sealQueuePayload(JSON.stringify(copy), name, epoch)
      if (!value || !current()) return false
      await saveReplicaName(name, value, current)
      return true
    })
  })
}
