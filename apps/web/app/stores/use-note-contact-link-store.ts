'use client'

import { edge, linkTargets, neighbours, privateLinksEnabled, refKey } from './private-links'
import { useExperimentalStore } from './use-experimental-store'
import { cachePairs, UnreadableLinkChanges, withLinkCopy, type Change, type Move } from '@/app/lib/note-contact-links/offline'
import { useMemo } from 'react'
import { create } from 'zustand'
import type { NoteContactPair, NoteContactRef, createNoteContactLinkTransport } from '@silentsuite/core'
import { getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { bindNoteContactLinkSync } from '@/app/lib/note-contact-links/trigger'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useContactStore, type StoredContact } from '@/app/stores/use-contact-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useNoteStore, type StoredNote } from '@/app/stores/use-note-store'
import { useSyncStore } from '@/app/stores/use-sync-store'

type Result = 'saved' | 'unavailable' | 'failed'
type LinkStatus = 'idle' | 'loading' | 'ready' | 'error'
type Side = 'note' | 'contact'
type EtebaseState = ReturnType<typeof useEtebaseStore.getState>
type Transport = ReturnType<typeof createNoteContactLinkTransport>
type Account = Parameters<typeof createNoteContactLinkTransport>[0]

export interface NoteContactLink {
  noteId: string
  contactId: string
}

type LinkedEndpoint<T> =
  | { id: string; collectionId: string; item: T }
  | { id: string; collectionId: string; item: null; linkKey: string }

type MissingPair = { pair: NoteContactPair; side: Side }

interface LinkState {
  extra: readonly NoteContactPair[]
  offline: readonly NoteContactPair[] | null
  status: LinkStatus
  unreadableChanges: boolean
  links: readonly NoteContactLink[]
  pairs: readonly NoteContactPair[]
  missing: ReadonlyMap<string, MissingPair>
  refresh: () => Promise<void>
  setLinked: (noteId: string, contactId: string, linked: boolean) => Promise<Result>
  removeUnavailable: (linkKey: string) => Promise<Result>
}

interface LinkSession {
  account: Account
  fingerprint: string
  epoch: number
  tail: Promise<unknown>
  refresh?: Promise<void>
  transport?: Transport
  extended: boolean
  graph?: Transport
  moves: Move[]
}

class LinkUnavailable extends Error {}

const emptyPairs: readonly NoteContactPair[] = []
const emptyLinks: readonly NoteContactLink[] = []
const emptyMissing: ReadonlyMap<string, MissingPair> = new Map()
let session: LinkSession | undefined
const retiredAccounts = new WeakSet<Account>()

function pairKey({ note, contact }: NoteContactPair): string {
  return JSON.stringify([note.collectionUid, note.itemUid, contact.collectionUid, contact.itemUid])
}

function domain(side: Side): 'notes' | 'contacts' {
  return side === 'note' ? 'notes' : 'contacts'
}

/**
 * Links are read only once the account has a notebook, so an account that never used Notes
 * sends no links-type listings.
 */
function isEnabled(fingerprint: string): boolean {
  const etebase = useEtebaseStore.getState()
  return etebase.accountFingerprint === fingerprint && (privateLinksEnabled(fingerprint) || (!isAndroidBundle && etebase.collections.notes.length > 0))
}

function isCurrent(origin: LinkSession): boolean {
  const etebase = useEtebaseStore.getState()
  return session === origin && isCurrentAccountEpoch(origin.epoch)
    && etebase.isInitialized && etebase.account === origin.account && etebase.accountFingerprint === origin.fingerprint
    && isEnabled(origin.fingerprint) && origin.extended === privateLinksEnabled(origin.fingerprint)
}

function assertCurrent(origin: LinkSession): void {
  if (!isCurrent(origin) || !useSyncStore.getState().isOnline) throw new LinkUnavailable()
}

function canEditLinks() {
  const account = useAuthStore.getState()
  return account.hostedPlan !== 'free' && account.canWrite()
}

function assertWritable(origin: LinkSession): void {
  assertCurrent(origin)
  if (!canEditLinks()) throw new LinkUnavailable()
}

function currentSession(): LinkSession | undefined {
  return session && isCurrent(session) ? session : undefined
}

function hasReadableCollection(state: EtebaseState, side: Side, collectionUid: string): boolean {
  return state.collections[domain(side)].some((collection) => collection.uid === collectionUid
    && !collection.isDeleted && [0, 1, 2].includes(collection.accessLevel))
}

function committedRef(state: EtebaseState, side: Side, itemUid: string): NoteContactRef | undefined {
  const type = domain(side)
  const collectionUid = state.itemCollectionMap.get(itemUid)
  const item = state.itemCache.get(itemUid)
  if (state.domainLoadState[type] !== 'loaded' || state.itemTypeMap.get(itemUid) !== type
    || !collectionUid || !item || item.isDeleted || !hasReadableCollection(state, side, collectionUid)) return
  return { collectionUid, itemUid }
}

function resolves(state: EtebaseState, side: Side, ref: NoteContactRef): boolean {
  return committedRef(state, side, ref.itemUid)?.collectionUid === ref.collectionUid
}

function hasEndpointRow(side: Side, ref: NoteContactRef): boolean {
  return side === 'note'
    ? useNoteStore.getState().notes.some((row) => row.id === ref.itemUid && row.notebookId === ref.collectionUid)
    : useContactStore.getState().contacts.some((row) => row.id === ref.itemUid && row.listId === ref.collectionUid)
}

function liveRef(state: EtebaseState, side: Side, itemUid: string): NoteContactRef | undefined {
  const ref = committedRef(state, side, itemUid)
  return ref && hasEndpointRow(side, ref) ? ref : undefined
}

function missingSide(pair: NoteContactPair, state = useEtebaseStore.getState()): Side | undefined {
  if (state.domainLoadState.notes !== 'loaded' || state.domainLoadState.contacts !== 'loaded') return
  const hasNote = resolves(state, 'note', pair.note)
  const hasContact = resolves(state, 'contact', pair.contact)
  if (hasNote === hasContact) return
  const side = hasNote ? 'contact' : 'note'
  if (hasReadableCollection(state, side, pair[side].collectionUid)) return side
}

async function proveMissing(origin: LinkSession, { pair, side }: MissingPair): Promise<boolean> {
  assertCurrent(origin)
  if (missingSide(pair) !== side) return false
  const ref = pair[side]
  try {
    const manager = origin.account.getCollectionManager()
    const collection = await manager.fetch(ref.collectionUid)
    assertCurrent(origin)
    if (collection.uid !== ref.collectionUid || collection.isDeleted || ![0, 1, 2].includes(collection.accessLevel)) return false
    const items = manager.getItemManager(collection)
    let absent: boolean
    try {
      const item = await items.fetch(ref.itemUid)
      absent = item.uid === ref.itemUid && item.isDeleted && item.verify()
    } catch (error) {
      absent = error instanceof Error && error.name === 'NotFoundError'
    }
    assertCurrent(origin)
    if (!absent) return false
    // An item fetch can also return 404 after membership was lost. Recheck the
    // same collection and revision before interpreting it as an absent item.
    const current = await manager.fetch(ref.collectionUid)
    assertCurrent(origin)
    return current.uid === ref.collectionUid && !current.isDeleted && [0, 1, 2].includes(current.accessLevel)
      && Boolean(collection.stoken) && current.stoken === collection.stoken && missingSide(pair) === side
  } catch (error) {
    if (error instanceof LinkUnavailable) throw error
    return false
  }
}

function projection(pairs: readonly NoteContactPair[]): readonly NoteContactLink[] {
  const etebase = useEtebaseStore.getState()
  return pairs.filter((pair) => resolves(etebase, 'note', pair.note) && resolves(etebase, 'contact', pair.contact))
    .map((pair) => ({ noteId: pair.note.itemUid, contactId: pair.contact.itemUid }))
}

async function publish(origin: LinkSession, pairs: readonly NoteContactPair[]): Promise<void> {
  assertCurrent(origin)
  const missing = new Map<string, MissingPair>()
  const checked = new Map<string, boolean>()
  for (const pair of pairs) {
    const side = missingSide(pair)
    if (!side) continue
    const candidate = { pair, side }
    const endpoint = pair[side]
    const key = JSON.stringify([side, endpoint.collectionUid, endpoint.itemUid])
    const absent = checked.get(key) ?? await proveMissing(origin, candidate)
    checked.set(key, absent)
    if (absent && missingSide(pair) === side) missing.set(pairKey(pair), candidate)
  }
  assertCurrent(origin)
  useNoteContactLinkStore.setState({ status: 'ready', unreadableChanges: false, pairs, links: projection(pairs), missing })
}

function reset(): void {
  if (!session) return
  session.moves.length = 0
  session = undefined
  useNoteContactLinkStore.setState({ status: 'idle', unreadableChanges: false, extra: [], offline: null, pairs: emptyPairs, links: emptyLinks, missing: emptyMissing })
}

function enqueue<T>(origin: LinkSession, work: (transport: Transport) => Promise<T>): Promise<T> {
  const next = origin.tail.then(async () => {
    assertCurrent(origin)
    if (!origin.transport) {
      const core = await import('@silentsuite/core')
      assertCurrent(origin)
      origin.transport = core.createNoteContactLinkTransport(origin.account, {
        assertCurrent: () => assertCurrent(origin),
        assertWritable: () => assertWritable(origin),
      })
    }
    return work(origin.transport)
  })
  origin.tail = next.catch(() => undefined)
  return next
}

function fail(origin: LinkSession, error?: unknown): void {
  if (isCurrent(origin)) useNoteContactLinkStore.setState({ status: 'error', unreadableChanges: error instanceof UnreadableLinkChanges, missing: emptyMissing })
}

function syncGraph(origin: LinkSession, change?: Change, allowQueue = true): Promise<Result | 'queued'> {
  const current = () => isCurrent(origin) && origin.extended
  const work = origin.tail.then(() => withLinkCopy<Result | 'queued'>(origin.fingerprint, origin.epoch, current, !!change || origin.moves.length > 0, async (copy, save) => {
    if (!current()) throw new LinkUnavailable()
    const state = useNoteContactLinkStore.getState()
    const online = useSyncStore.getState().isOnline && !useEtebaseStore.getState().offlineReplayBlocked
    // Save confirmed moves before a network read can fail. Without local encrypted
    // storage the session retains its receipts until the transaction succeeds.
    const receipts = canEditLinks() ? origin.moves.slice() : []
    copy.moves.push(...receipts)
    const persisted = receipts.length > 0 && await save()
    if (persisted) origin.moves.splice(0, receipts.length)
    if (change && (!canEditLinks() || !edge(change.pair.note, change.pair.contact))) throw new LinkUnavailable()
    if (!online) {
      if (!allowQueue) throw new LinkUnavailable()
      if (change) {
        copy.pending = copy.pending.filter(c => pairKey(c.pair) !== pairKey(change.pair))
        copy.pending.push(change)
        if (!await save()) throw new LinkUnavailable()
      }
      if (!current()) throw new LinkUnavailable()
      const pairs = new Map((state.status === 'ready' ? [...state.pairs, ...state.extra] : copy.pairs).map(p => [pairKey(p), p]))
      for (const c of copy.pending) {
        if (c.active) pairs.set(pairKey(c.pair), c.pair)
        else pairs.delete(pairKey(c.pair))
      }
      useNoteContactLinkStore.setState({ offline: [...pairs.values()], unreadableChanges: false })
      return 'queued'
    }

    assertCurrent(origin)
    const core = await import('@silentsuite/core')
    assertCurrent(origin)
    const gates = { assertCurrent: () => assertCurrent(origin), assertWritable: () => assertWritable(origin) }
    const legacy = origin.transport ??= core.createNoteContactLinkTransport(origin.account, gates)
    const graph = origin.graph ??= core.createNoteContactLinkTransport(origin.account, gates, 'all')
    let pairs = await legacy.read()
    let extra = await graph.read()
    while (copy.moves.length && canEditLinks()) {
      const receipt = copy.moves[0]!
      const { source, destination, domain } = receipt
      if (domain === 'notes') pairs = await legacy.remapNote(source, destination)
      if (domain === 'contacts') pairs = await legacy.remapContact(source, destination)
      extra = await graph.remapNote(source, destination)
      for (const c of copy.pending) {
        for (const side of ['note', 'contact'] as const) {
          if (refKey(c.pair[side]) === refKey(source)) c.pair[side] = destination
        }
      }
      copy.moves.shift()
      if (!persisted && origin.moves[0] === receipt) origin.moves.shift()
      if (!await save() && (persisted || copy.pending.length)) throw new LinkUnavailable()
    }
    for (const c of [...copy.pending, ...(change ? [change] : [])]) {
      const check = () => {
        assertWritable(origin)
        if (useEtebaseStore.getState().offlineReplayBlocked) throw new LinkUnavailable()
        if (edge(c.pair.note, c.pair.contact)?.legacy !== c.legacy) throw new LinkUnavailable()
      }
      if (c !== change && (!canEditLinks() || !edge(c.pair.note, c.pair.contact))) continue
      check()
      if (c.legacy) pairs = await legacy.setLinked(c.pair, c.active, check)
      else extra = await graph.setLinked(c.pair, c.active, check)
      if (c !== change) {
        copy.pending.splice(copy.pending.indexOf(c), 1)
        if (!await save()) throw new LinkUnavailable()
      }
    }
    await publish(origin, pairs)
    assertCurrent(origin)
    useNoteContactLinkStore.setState({ extra, offline: null })
    await cachePairs(origin.fingerprint, origin.epoch, current, [...pairs, ...extra]).catch(() => undefined)
    return 'saved'
  }))
  origin.tail = work.catch(() => undefined)
  return work.catch((error): Result => {
    if (error instanceof LinkUnavailable || !current()) return 'unavailable'
    fail(origin, error)
    return 'failed'
  })
}

export function setPrivateLink(a: NoteContactRef, b: NoteContactRef, active: boolean) {
  const origin = currentSession()
  const target = origin?.extended && edge(a, b)
  if (!origin || !target || typeof active !== 'boolean') return Promise.resolve('unavailable' as const)
  return syncGraph(origin, { ...target, active })
}

export function privateLinkTimeline(anchor: NoteContactRef, query = '') {
  if (!currentSession()?.extended) return []
  const { pairs, extra, offline } = useNoteContactLinkStore.getState()
  return neighbours(anchor, offline ?? [...pairs, ...extra], query)
}

export function searchPrivateLinkTargets(anchor: NoteContactRef, query: string) {
  if (!currentSession()?.extended) return []
  const targets = linkTargets()
  const linked = new Set(privateLinkTimeline(anchor).map(row => refKey(row.ref)))
  const filter = query.trim().toLowerCase()
  return [...targets.values()].filter(row => edge(anchor, row.ref, targets)
    && !linked.has(refKey(row.ref)) && row.title.toLowerCase().includes(filter))
}

export async function exportPrivateLinkArchive() {
  const origin = currentSession()
  if (!origin?.extended) throw new LinkUnavailable()
  const core = await import('@silentsuite/core')
  assertCurrent(origin)
  const { status, pairs, extra, offline } = useNoteContactLinkStore.getState()
  if (status !== 'ready' || offline) throw new LinkUnavailable()
  const targets = linkTargets()
  return core.exportPrivateLinks(origin.account, [...pairs, ...extra].filter(p => edge(p.note, p.contact, targets)))
}

export async function restorePrivateLinkArchive(bytes: Uint8Array, resolve: (old: NoteContactRef) => NoteContactRef | undefined) {
  const origin = currentSession()
  if (!origin?.extended) throw new LinkUnavailable()
  const core = await import('@silentsuite/core')
  assertWritable(origin)
  const pairs = core.importPrivateLinks(origin.account, bytes, resolve)
  for (const { note, contact } of pairs) {
    assertWritable(origin)
    const target = edge(note, contact)
    if (!target || await syncGraph(origin, { ...target, active: true }, false) !== 'saved') throw new LinkUnavailable()
  }
  return pairs.length
}

function refresh(origin: LinkSession): Promise<void> {
  if (origin.refresh) return origin.refresh
  if (!isCurrent(origin) || (!origin.extended && !useSyncStore.getState().isOnline)) return Promise.resolve()
  if (useNoteContactLinkStore.getState().status === 'idle') useNoteContactLinkStore.setState({ status: 'loading' })
  const work = origin.extended ? syncGraph(origin).then(() => undefined) : enqueue(origin, async (transport) => {
    let pairs = await transport.read()
    while (origin.moves.length > 0 && canEditLinks()) {
      assertWritable(origin)
      const move = origin.moves[0]!
      pairs = await (move.domain === 'contacts' ? transport.remapContact : transport.remapNote)(move.source, move.destination)
      origin.moves.shift()
    }
    await publish(origin, pairs)
  }).catch((error) => {
    if (!(error instanceof LinkUnavailable)) fail(origin)
  })
  const settled = work.finally(() => {
    if (origin.refresh === settled) origin.refresh = undefined
  })
  origin.refresh = settled
  return settled
}

function mutation(
  origin: LinkSession,
  pair: NoteContactPair,
  linked: boolean,
  beforeWrite: () => void | Promise<void>,
): Promise<Result> {
  return enqueue(origin, async (transport) => {
    assertWritable(origin)
    if (useNoteContactLinkStore.getState().status !== 'ready') throw new LinkUnavailable()
    await beforeWrite()
    const pairs = await transport.setLinked(pair, linked, beforeWrite)
    await publish(origin, pairs)
    return 'saved' as const
  }).catch((error): Result => {
    if (error instanceof LinkUnavailable || !isCurrent(origin)) return 'unavailable'
    fail(origin)
    return 'failed'
  })
}

export const useNoteContactLinkStore = create<LinkState>((_set, get) => ({
  status: 'idle',
  unreadableChanges: false,
  extra: [],
  offline: null,
  pairs: emptyPairs,
  links: emptyLinks,
  missing: emptyMissing,
  refresh: () => {
    const origin = currentSession()
    return origin ? refresh(origin) : Promise.resolve()
  },
  setLinked: (noteId, contactId, linked) => {
    const origin = currentSession()
    const state = useEtebaseStore.getState()
    const note = liveRef(state, 'note', noteId)
    const contact = liveRef(state, 'contact', contactId)
    if (!origin || !note || !contact) return Promise.resolve('unavailable')
    return mutation(origin, { note, contact }, linked, () => {
      const current = useEtebaseStore.getState()
      if (liveRef(current, 'note', noteId)?.collectionUid !== note.collectionUid
        || liveRef(current, 'contact', contactId)?.collectionUid !== contact.collectionUid) throw new LinkUnavailable()
    })
  },
  removeUnavailable: (key) => {
    const origin = currentSession()
    const missing = get().missing.get(key)
    if (!origin || !missing) return Promise.resolve('unavailable')
    const survivingSide = missing.side === 'note' ? 'contact' : 'note'
    return mutation(origin, missing.pair, false, async () => {
      if (get().pairs.some((pair) => pairKey(pair) === key)
        && hasEndpointRow(survivingSide, missing.pair[survivingSide]) && await proveMissing(origin, missing)) return
      if (isCurrent(origin)) {
        const proofs = new Map(get().missing)
        proofs.delete(key)
        useNoteContactLinkStore.setState({ missing: proofs })
      }
      throw new LinkUnavailable()
    })
  },
}))

/** Bound to the web sync provider. The ordinary sync cycle supplies the cadence. */
export function startNoteContactLinkSession(): () => void {
  if (isAndroidBundle) useExperimentalStore.getState().hydrate()
  function reconcile() {
    const etebase = useEtebaseStore.getState()
    if (etebase.account && retiredAccounts.has(etebase.account)) return
    const origin = currentSession()
    if (origin || !etebase.isInitialized || !etebase.account || !etebase.accountFingerprint || !isEnabled(etebase.accountFingerprint)
      || !isCurrentAccountEpoch(getAccountEpoch())) {
      if (!origin) reset()
      return
    }
    reset()
    session = {
      account: etebase.account,
      fingerprint: etebase.accountFingerprint,
      epoch: getAccountEpoch(),
      tail: Promise.resolve(),
      extended: privateLinksEnabled(etebase.accountFingerprint),
      moves: [],
    }
    void refresh(session)
  }
  const unbind = bindNoteContactLinkSync({
    refresh: (epoch) => {
      const origin = currentSession()
      if (origin?.epoch === epoch) void refresh(origin)
    },
    reset: () => {
      const account = useEtebaseStore.getState().account
      if (account) retiredAccounts.add(account)
      reset()
    },
    allDomains: () => !!currentSession()?.extended,
    moved: (move) => {
      const origin = currentSession()
      if (origin?.epoch !== move.epoch) return
      const domain = move.domain ?? 'notes'
      const receipt = { domain, source: move.source, destination: move.destination }
      origin.moves.push(receipt)
      // Keep the receipt in this session until a writable refresh can save it.
      if (origin.extended && !canEditLinks()) return
      if (!origin.refresh) {
        void refresh(origin)
        return
      }
      // A receipt can arrive after this refresh has finished draining moves but
      // while it is still checking unavailable endpoints.
      void origin.refresh.then(() => {
        if (origin.moves.includes(receipt) && useNoteContactLinkStore.getState().status === 'ready'
          && canEditLinks()) void refresh(origin)
      })
    },
  })
  const observeSettings = useExperimentalStore.subscribe(reconcile)
  const observeEtebase = useEtebaseStore.subscribe((next, previous) => {
    reconcile()
    const origin = currentSession()
    if (!origin) return
    if (next.itemCache !== previous.itemCache || next.collections !== previous.collections || next.domainLoadState !== previous.domainLoadState) {
      const { pairs, links: previousLinks } = useNoteContactLinkStore.getState()
      const links = projection(pairs)
      if (links.length !== previousLinks.length || links.some((link, index) => link.noteId !== previousLinks[index]?.noteId
        || link.contactId !== previousLinks[index]?.contactId)) useNoteContactLinkStore.setState({ links })
    }
  })
  reconcile()
  return () => {
    observeSettings()
    observeEtebase()
    unbind()
    reset()
  }
}

function useLinkedEndpoints<T extends StoredContact | StoredNote>(
  anchorId: string,
  side: Side,
  items: readonly T[],
): LinkedEndpoint<T>[] {
  const etebase = useEtebaseStore((state) => state)
  const { pairs, missing, status } = useNoteContactLinkStore()
  const anchorSide = side === 'note' ? 'contact' : 'note'
  return useMemo(() => {
    if (!currentSession()) return []
    const result: LinkedEndpoint<T>[] = []
    for (const pair of pairs) {
      if (pair[anchorSide].itemUid !== anchorId || !resolves(etebase, anchorSide, pair[anchorSide])) continue
      const { itemUid, collectionUid } = pair[side]
      if (resolves(etebase, side, pair[side])) {
        const item = items.find((row) => row.id === itemUid && ('notebookId' in row ? row.notebookId : (row as StoredContact).listId) === collectionUid)
        if (item) result.push({ id: itemUid, collectionId: collectionUid, item })
      } else {
        const linkKey = pairKey(pair)
        if (status === 'ready' && missing.get(linkKey)?.side === side && missingSide(pair, etebase) === side) {
          result.push({ id: itemUid, collectionId: collectionUid, item: null, linkKey })
        }
      }
    }
    return result
  }, [anchorId, anchorSide, etebase, items, missing, pairs, side, status])
}

export function useLinkedContacts(noteId: string): LinkedEndpoint<StoredContact>[] {
  return useLinkedEndpoints(noteId, 'contact', useContactStore((state) => state.contacts))
}

export function useLinkedNotes(contactId: string): LinkedEndpoint<StoredNote>[] {
  return useLinkedEndpoints(contactId, 'note', useNoteStore((state) => state.notes))
}

export function useLinkableContacts(): readonly StoredContact[] {
  const etebase = useEtebaseStore((state) => state)
  const contacts = useContactStore((state) => state.contacts)
  const status = useNoteContactLinkStore((state) => state.status)
  return useMemo(() => {
    if (status === 'idle' || !currentSession()) return []
    return contacts.filter((contact) => !!contact.listId
      && committedRef(etebase, 'contact', contact.id)?.collectionUid === contact.listId)
  }, [contacts, etebase, status])
}

function useCanMutate(): boolean {
  const status = useNoteContactLinkStore((state) => state.status)
  const canWrite = useAuthStore((state) => state.hostedPlan !== 'free' && state.canWrite())
  const online = useSyncStore((state) => state.isOnline)
  return status === 'ready' && canWrite && online && Boolean(currentSession())
}

export function useCanLinkNoteContact(noteId?: string, contactId?: string): boolean {
  const canMutate = useCanMutate()
  const etebase = useEtebaseStore((state) => state)
  const notes = useNoteStore((state) => state.notes)
  const contacts = useContactStore((state) => state.contacts)
  if (!canMutate) return false
  const note = noteId ? committedRef(etebase, 'note', noteId) : undefined
  const contact = contactId ? committedRef(etebase, 'contact', contactId) : undefined
  return (!noteId || !!note && notes.some((row) => row.id === noteId && row.notebookId === note.collectionUid))
    && (!contactId || !!contact && contacts.some((row) => row.id === contactId && row.listId === contact.collectionUid))
}

export function useCanRemoveUnavailableNoteContactLink(linkKey: string): boolean {
  const canMutate = useCanMutate()
  const missing = useNoteContactLinkStore((state) => state.missing.get(linkKey))
  useEtebaseStore((state) => state)
  return canMutate && !!missing && missingSide(missing.pair) === missing.side
}
