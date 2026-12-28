import { z } from 'zod'
import { COLLECTION_TYPE_SHARING_APPROVALS, createCollection, listCollections } from '@silentsuite/core'
import { SOURCE_KINDS } from './kinds'
import type { Grant } from './control'
import type { AssertCurrent } from './native'
import type { NativeAccount, NativeCollection, NativeItem, NativeItemManager } from './wire'

/**
 * Owner approvals for External sharing. The server lists each share's sources, but only an
 * end-to-end encrypted approval written by the owner's own app lets a publisher publish them,
 * so a server cannot add a collection to a share. Other apps list collections by type and never
 * show this one.
 */
export const APPROVALS_COLLECTION_TYPE = COLLECTION_TYPE_SHARING_APPROVALS
const APPROVALS_NAME = 'Sharing approvals'
// Etebase access level of a collection the account owns.
const ADMIN = 1
const PAGE_SIZE = 64
const MAX_PAGES = 32
const MAX_APPROVAL_BYTES = 4096

const opaque = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
const approval = z.object({
  v: z.literal(1),
  grantId: opaque,
  mode: z.enum(['full', 'scheduler']),
  accessLevel: z.enum(['read_only', 'read_write']),
  sources: z.array(z.object({ uid: opaque, kind: z.enum(SOURCE_KINDS) }).strict()).min(1).max(8),
}).strict()

export type GrantApproval = z.infer<typeof approval>
/** Approvals by grant ID; several records can exist when two tabs wrote one at the same time. */
export type Approvals = ReadonlyMap<string, readonly GrantApproval[]>
export type ApprovalState = 'approved' | 'needs_confirmation' | 'mismatch'
export type ApprovalGrant = Pick<Grant, 'id' | 'mode' | 'accessLevel' | 'sources'>
export interface ApprovalContext { account: NativeAccount; assertCurrent: AssertCurrent }

interface Entry { items: NativeItemManager; item: NativeItem; grantId: string; content: string | null }

const decoder = new TextDecoder('utf-8', { fatal: true })

/** Canonical record content: fixed key order, sources in grant order. */
export function approvalContent(grant: ApprovalGrant): string {
  const record: GrantApproval = {
    v: 1, grantId: grant.id, mode: grant.mode, accessLevel: grant.accessLevel,
    sources: grant.sources.map(({ uid, kind }) => ({ uid, kind })),
  }
  return JSON.stringify(record)
}

function parseApproval(content: string | null, grantId: string): GrantApproval | null {
  if (content === null) return null
  try {
    const parsed = approval.safeParse(JSON.parse(content))
    return parsed.success && parsed.data.grantId === grantId ? parsed.data : null
  } catch {
    return null
  }
}

async function ownedCollections({ account, assertCurrent }: ApprovalContext): Promise<NativeCollection[]> {
  assertCurrent()
  const listed = await listCollections(account, APPROVALS_COLLECTION_TYPE)
  assertCurrent()
  return listed.filter((collection) => collection.accessLevel === ADMIN && !collection.isDeleted
    && collection.getCollectionType() === APPROVALS_COLLECTION_TYPE && collection.verify())
}

async function readContent(items: NativeItemManager, item: NativeItem, assertCurrent: AssertCurrent) {
  if (item.isMissingContent) {
    await items.downloadContent(item)
    assertCurrent()
  }
  const bytes = await item.getContent()
  assertCurrent()
  if (bytes.byteLength > MAX_APPROVAL_BYTES) return null
  try { return decoder.decode(bytes) }
  catch { return null }
}

/** Every live approval item in every owned approvals collection. A partial listing throws. */
async function readEntries(context: ApprovalContext, collections: readonly NativeCollection[], exactName?: string): Promise<Entry[]> {
  const { account, assertCurrent } = context
  const manager = account.getCollectionManager()
  const entries: Entry[] = []
  for (const collection of collections) {
    const items = manager.getItemManager(collection)
    const seen = new Set<string>()
    let cursor: string | undefined
    for (let page = 0; ; page++) {
      if (page >= MAX_PAGES) throw new Error('Incomplete sharing approvals')
      assertCurrent()
      const listed = await items.list({ stoken: cursor, limit: PAGE_SIZE })
      assertCurrent()
      if (!Array.isArray(listed.data) || listed.data.length > PAGE_SIZE) throw new Error('Incomplete sharing approvals')
      for (const item of listed.data) {
        if (item.isDeleted || item.collectionUid !== collection.uid || !item.verify()) continue
        const grantId = item.getMeta().name
        if (typeof grantId !== 'string' || (exactName ? grantId !== exactName : !opaque.safeParse(grantId).success)) continue
        entries.push({ items, item, grantId, content: await readContent(items, item, assertCurrent) })
      }
      if (listed.done === true) break
      if (listed.done !== false || !listed.stoken || seen.has(listed.stoken)) throw new Error('Incomplete sharing approvals')
      seen.add(listed.stoken)
      cursor = listed.stoken
    }
  }
  return entries
}

export async function loadApprovals(context: ApprovalContext): Promise<Approvals> {
  const approvals = new Map<string, GrantApproval[]>()
  for (const { grantId, content } of await readEntries(context, await ownedCollections(context))) {
    const record = parseApproval(content, grantId)
    if (record) approvals.set(grantId, [...approvals.get(grantId) ?? [], record])
  }
  return approvals
}

function covers(record: GrantApproval, grant: ApprovalGrant) {
  return record.grantId === grant.id && record.mode === grant.mode
    // Records keep grant order, and a scheduling share writes bookings to its first calendar only.
    && (grant.mode !== 'scheduler' || record.sources[0]?.uid === grant.sources[0]?.uid)
    // A read-only approval never allows a share the server now lists as read and write.
    && (grant.accessLevel === 'read_only' || record.accessLevel === 'read_write')
    && grant.sources.every(({ uid, kind }) => record.sources.some((source) => source.uid === uid && source.kind === kind))
}

/** 'needs_confirmation' when no approval exists, 'mismatch' when the server lists more than the owner approved. */
export function grantApprovalState(grant: ApprovalGrant, approvals: Approvals): ApprovalState {
  const records = approvals.get(grant.id)
  if (!records?.length) return 'needs_confirmation'
  return records.some((record) => covers(record, grant)) ? 'approved' : 'mismatch'
}

// Older apps preserve unknown encrypted metadata when replacing an approval.
// Require the original content as well, so broader permissions cannot inherit color consent.
function colorsApproved(entries: Entry[], expected: string) {
  return entries.length > 0 && entries.every(({ item, content }) =>
    content === expected && item.getMeta<{ shareCalendarColors?: unknown }>().shareCalendarColors === expected)
}

export async function publicationApproval(context: ApprovalContext, grant: ApprovalGrant) {
  if (!opaque.safeParse(grant.id).success) return false
  const entries = await readEntries(context, await ownedCollections(context), grant.id)
  context.assertCurrent()
  if (!entries.some(({ content }) => {
    const record = parseApproval(content, grant.id)
    return record && covers(record, grant)
  })) return false
  return grant.mode === 'full' && colorsApproved(entries, approvalContent(grant)) ? 'colors' : 'approved'
}

function byManager(entries: readonly Entry[]) {
  const groups = new Map<NativeItemManager, NativeItem[]>()
  for (const { items, item } of entries) groups.set(items, [...groups.get(items) ?? [], item])
  return groups
}

export class ExistingApprovalError extends Error {}

/** Approve the grant's current sources, mode and access, creating the approvals collection when needed. */
export async function writeGrantApproval(grant: ApprovalGrant, context: ApprovalContext, mode: 'create' | 'replace' = 'replace', shareCalendarColors = false): Promise<void> {
  await writeApprovalRecord(grant.id, approvalContent(grant), context, mode, shareCalendarColors)
}

// A colon is outside the v1 grant ID alphabet, so even identical IDs cannot share an approval.
function approvalNameV2(id: string) {
  return 'v2:' + opaque.parse(id)
}

export async function verifyApprovalV2(id: string, content: string, context: ApprovalContext) {
  const entries = await readEntries(context, await ownedCollections(context), approvalNameV2(id))
  context.assertCurrent()
  if (!entries.length || entries.some((entry) => entry.content !== content)) throw new Error('Unverified sharing approval')
  return colorsApproved(entries, content)
}

export async function saveApprovalV2(id: string, content: string, context: ApprovalContext, mode: 'create' | 'replace', shareCalendarColors = false) {
  if (new TextEncoder().encode(content).byteLength > MAX_APPROVAL_BYTES) throw new Error('Invalid sharing approval')
  await writeApprovalRecord(approvalNameV2(id), content, context, mode, shareCalendarColors)
  await verifyApprovalV2(id, content, context)
}

export async function deleteApprovalV2(id: string, context: ApprovalContext) {
  await removeApproval(approvalNameV2(id), context)
}

async function writeApprovalRecord(name: string, content: string, context: ApprovalContext, mode: 'create' | 'replace', shareCalendarColors = false) {
  const { account, assertCurrent } = context
  const collections = await ownedCollections(context)
  const existing = await readEntries(context, collections, name)
  const mtime = Date.now()
  if (existing.length) {
    // Creation can only add a new grant. Even a malformed existing item reserves its ID.
    if (mode === 'create') throw new ExistingApprovalError()
    if (existing.every((entry) => entry.content === content)) return
    // Rewrite every record for this grant so none keeps an older, wider approval.
    for (const entry of existing) {
      await entry.item.setContent(content)
      // Changed scope requires fresh color consent. Identical records returned above keep it.
      const meta = { ...entry.item.getMeta<{ shareCalendarColors?: unknown }>(), mtime }
      delete meta.shareCalendarColors
      entry.item.setMeta(meta)
    }
    for (const [items, changed] of byManager(existing)) {
      assertCurrent()
      await items.batch(changed)
    }
    assertCurrent()
    return
  }
  const collection = collections[0] ?? await createCollection(account, APPROVALS_COLLECTION_TYPE, { name: APPROVALS_NAME }, assertCurrent)
  assertCurrent()
  const items = account.getCollectionManager().getItemManager(collection)
  // Older clients copy metadata on replacement. Bind consent to the exact approved scope.
  const item = await items.create({
    name, mtime, ...(mode === 'create' && shareCalendarColors ? { shareCalendarColors: content } : {}),
  }, content)
  assertCurrent()
  await items.batch([item])
  assertCurrent()
}

/** Remove a grant's approvals. A leftover approval for a revoked grant approves nothing. */
export async function deleteGrantApproval(grantId: string, context: ApprovalContext): Promise<void> {
  await removeApproval(opaque.parse(grantId), context)
}

async function removeApproval(name: string, context: ApprovalContext) {
  const { assertCurrent } = context
  const existing = await readEntries(context, await ownedCollections(context), name)
  for (const { item } of existing) item.delete()
  for (const [items, removed] of byManager(existing)) {
    assertCurrent()
    await items.batch(removed)
  }
  assertCurrent()
}
