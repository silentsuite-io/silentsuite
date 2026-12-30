import type { NoteContactPair as Pair, NoteContactRef as Ref } from '@silentsuite/core'
import { openQueuePayload, sealQueuePayload } from '../data-cache'
import { readReplicaName, saveReplicaName } from '../secure-storage'
import { casStub, generateId, insertIfNoOutstanding, readOutstanding, replaceStub } from '../offline-queue'

export interface Change { pair: Pair; active: boolean; legacy: boolean }
export interface Move { domain: string; source: Ref; destination: Ref }
export interface LinkCopy { moves: Move[]; pairs: readonly Pair[]; pending: Change[] }

const key = { collectionType: 'preferences', itemUid: 'private-links-v1' } as const
const snapshot = 'private-link-snapshot'

// Only server-confirmed references live in the disposable cache. A previous account's
// envelope cannot open under this account's binding and must never block a server read.
async function cachedPairs(account: string, epoch: number): Promise<readonly Pair[]> {
  const value = await readReplicaName(snapshot)
  if (!value) return []
  const result = await openQueuePayload(value, account + '|link-snapshot|1', epoch)
  return result.kind === 'opened' ? JSON.parse(result.plaintext) : []
}

export async function cachePairs(account: string, epoch: number, current: () => boolean, pairs: readonly Pair[]) {
  const value = await sealQueuePayload(JSON.stringify(pairs), account + '|link-snapshot|1', epoch)
  if (value && current()) await saveReplicaName(snapshot, value, current)
}

// Keep unsent changes in the normal queue so sign-out counts them and forced
// session end reseals them under the account key. No endpoint appears in its index.
export async function withLinkCopy<T>(
  account: string, epoch: number, current: () => boolean,
  work: (copy: LinkCopy, save: () => Promise<boolean>) => Promise<T>,
): Promise<T> {
  const name = account + '|private-links|1'
  const copy: LinkCopy = { moves: [], pairs: [], pending: [] }
  if (!navigator.locks || !globalThis.indexedDB) return work(copy, async () => false)
  return navigator.locks.request(name, async () => {
    const guard = { accountEpoch: epoch, accountFingerprint: account }
    const [record, duplicate] = await readOutstanding(key, guard)
    let id: string | undefined = record?.id
    let rev = record?.rev
    if (!current()) throw new Error('Inactive link session')
    if (record) {
      const result = await openQueuePayload(record.sealed, name, epoch)
      if (duplicate || record.type !== 'private-links' || result.kind !== 'opened') {
        // Leave the record for recovery. Never overwrite unreadable work.
        return work(copy, async () => false)
      }
      const payload = JSON.parse(result.plaintext)
      copy.pending = payload.pending
      copy.moves = payload.moves
      if (!current()) throw new Error('Inactive link session')
      if (record.keptId) await (await import('../kept-changes')).dropReturnedKeptChange(record.keptId)
    }
    copy.pairs = await cachedPairs(account, epoch).catch(() => [])
    if (!current()) throw new Error('Inactive link session')
    return work(copy, async () => {
      if (!current()) return false
      if (!copy.moves.length && !copy.pending.length) {
        if (id && !await casStub(id, rev, 'delete', guard)) return false
        id = undefined
        return true
      }
      const sealed = await sealQueuePayload(JSON.stringify({ moves: copy.moves, pending: copy.pending }), name, epoch)
      if (!sealed || !current()) return false
      if (id) {
        if (!await replaceStub(key, { id, rev }, sealed, guard)) return false
        rev = rev! + 1
      } else {
        const next = generateId()
        if (!await insertIfNoOutstanding({ ...key, id: next, type: 'private-links', sealed, rev: 1 }, guard, current)) return false
        id = next
        rev = 1
      }
      return true
    })
  })
}
