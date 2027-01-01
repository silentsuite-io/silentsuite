import type { NoteContactPair as Pair, NoteContactRef as Ref } from '@silentsuite/core'
import { openQueuePayload, sealQueuePayload } from '../data-cache'
import { readReplicaName, saveReplicaName } from '../secure-storage'
import { casStub, generateId, readOutstanding, withLinkQueueWriter } from '../offline-queue'

export interface Change { pair: Pair; active: boolean; legacy: boolean }
export interface Move { domain: string; source: Ref; destination: Ref }
export interface LinkCopy { moves: Move[]; pairs: readonly Pair[]; pending: Change[] }

export class UnreadableLinkChanges extends Error {}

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
  writing: boolean, work: (copy: LinkCopy, save: () => Promise<boolean>) => Promise<T>,
): Promise<T> {
  const name = account + '|private-links|1'
  const copy: LinkCopy = { moves: [], pairs: [], pending: [] }
  if (!navigator.locks || !globalThis.indexedDB) return work(copy, async () => false)
  return navigator.locks.request(name, async () => {
    const guard = { accountEpoch: epoch, accountFingerprint: account }
    if (!writing && !(await readOutstanding(key, guard)).length) {
      copy.pairs = await cachedPairs(account, epoch).catch(() => [])
      return work(copy, async () => false)
    }
    return withLinkQueueWriter(guard, async insert => {
      const records = (await readOutstanding(key, guard)).sort((a, b) => a.createdAt - b.createdAt)
      const latest = records.at(-1)
      let id = latest?.id
      let rev = latest?.rev
      const changes = new Map<string, Change>()
      for (const record of records) {
        const result = await openQueuePayload(record.sealed, name, epoch)
        // A newer write must never bypass earlier intent we could replay later.
        if (record.type === 'private-links' && result.kind === 'unreadable') throw new UnreadableLinkChanges()
        if (record.type !== 'private-links' || result.kind !== 'opened' || !current()) throw new Error('Unavailable link changes')
        const payload: LinkCopy = JSON.parse(result.plaintext)
        for (const change of payload.pending) {
          const { note, contact } = change.pair
          changes.set(JSON.stringify([note.collectionUid, note.itemUid, contact.collectionUid, contact.itemUid]), change)
        }
        copy.moves.push(...payload.moves)
        if (record.keptId) await (await import('../kept-changes')).dropReturnedKeptChange(record.keptId)
      }
      copy.pending = [...changes.values()]
      copy.pairs = await cachedPairs(account, epoch).catch(() => [])
      if (!current()) throw new Error('Inactive link session')
      async function save() {
        if (!current()) return false
        if (!copy.moves.length && !copy.pending.length) {
          if (id && !await casStub(id, rev, 'delete', guard)) return false
          id = undefined
          return true
        }
        const sealed = await sealQueuePayload(JSON.stringify({ moves: copy.moves, pending: copy.pending }), name, epoch)
        if (!sealed || !current()) return false
        if (id) {
          if (!await casStub(id, rev, { sealed }, guard)) return false
          rev = rev! + 1
        } else {
          const next = generateId()
          if (!await insert({ ...key, id: next, type: 'private-links', sealed, rev: 1 }, guard, current)) return false
          id = next
          rev = 1
        }
        return true
      }
      // A delayed return from kept changes may accompany a newer local batch.
      // Persist the union before acknowledging the older records.
      if (records.length > 1) {
        if (!await save()) throw new Error('Cannot combine link changes')
        for (const old of records.slice(0, -1)) {
          if (!await casStub(old.id, old.rev, 'delete', guard)) throw new Error('Link changes changed')
        }
      }
      return work(copy, save)
    })
  })
}

export function pendingLinkChanges(accountFingerprint: string, accountEpoch: number) {
  return readOutstanding(key, { accountFingerprint, accountEpoch })
}

export async function discardLinkChanges(accountFingerprint: string, accountEpoch: number, expected: { id: string; rev?: number }[]) {
  const guard = { accountFingerprint, accountEpoch }
  await navigator.locks.request(accountFingerprint + '|private-links|1', () => withLinkQueueWriter(guard, async () => {
    const records = await readOutstanding(key, guard)
    for (const record of records) {
      // Keep any changes made in another tab since the confirmation was shown.
      if (record.type !== 'private-links' || !expected.some(r => r.id === record.id && r.rev === record.rev)) continue
      if (record.keptId) await (await import('../kept-changes')).dropReturnedKeptChange(record.keptId)
      if (!await casStub(record.id, record.rev, 'delete', guard)) throw new Error('Pending link changes changed')
    }
  }))
}
