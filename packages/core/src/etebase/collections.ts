import * as Etebase from 'etebase';
import { encode } from '@msgpack/msgpack';

import { admitCollections, admitReadableCollections } from './collection-key-pins.js';
import { EXTERNAL_CALDAV_TYPE } from './external-caldav-wire.js';
import { COLLECTION_TYPE_SHARING_APPROVALS } from './constants.js';
import { SyncReadTimeoutError } from './sync.js';

import type { ItemMeta } from './types.js';

// Internal collections reach only a listing of their own type, even when a server returns them in another.
const INTERNAL_TYPES = new Set<string>([EXTERNAL_CALDAV_TYPE, COLLECTION_TYPE_SHARING_APPROVALS]);

export interface CollectionMeta {
  name: string;
  description?: string;
  color?: string;
  mtime?: number;
}

export interface CollectionMetaUpdate {
  name?: string;
  description?: string;
  color?: string;
  mtime?: number;
}

/** Etebase notes identify plain notes by an empty item type, so never upload one. */
function toEtebaseItemMeta(meta: ItemMeta): ItemMeta {
  const next: ItemMeta = { ...meta };
  if (!next.type) delete next.type;
  return next;
}

/** An item's stored metadata is not a map of fields, so a save cannot merge into it. */
class ItemMetaNotAMapError extends Error {
  constructor() {
    super('Item metadata is not a map');
    this.name = 'ItemMetaNotAMapError';
  }
}

/**
 * `meta` merged over the item's current metadata, so fields other clients
 * wrote (e.g. EteSync Notes) survive. Metadata that is not a plain map (a
 * string, a list, an object with a foreign prototype) refuses the save, the
 * same way note moves refuse it, instead of spreading it into index keys.
 * Metadata that decodes to null or undefined holds no fields.
 */
function mergedItemMeta(current: unknown, meta: ItemMeta): ItemMeta {
  if (current == null) return toEtebaseItemMeta(meta);
  const prototype = typeof current === 'object' ? Object.getPrototypeOf(current) : undefined;
  if (prototype !== Object.prototype && prototype !== null) throw new ItemMetaNotAMapError();
  return toEtebaseItemMeta({ ...(current as ItemMeta), ...meta });
}

export interface ItemListResponse {
  items: Etebase.Item[];
  stoken: string | null;
  done: boolean;
}

/**
 * Create a new collection of the given type. Its key is pinned before upload,
 * so a later listing must present the key created here.
 */
export async function createCollection(
  account: Etebase.Account,
  collectionType: string,
  meta: CollectionMeta,
  beforeDispatch?: () => void,
): Promise<Etebase.Collection> {
  const collectionManager = account.getCollectionManager();
  const collection = await collectionManager.create(
    collectionType,
    {
      name: meta.name,
      description: meta.description,
      color: meta.color,
      ...(meta.mtime !== undefined ? { mtime: meta.mtime } : {}),
    },
    '',
  );
  await admitCollections(account, [collection]);
  beforeDispatch?.();
  await collectionManager.upload(collection);
  return collection;
}

/** Upper bound on server pages read by listCollections before it gives up. */
const MAX_COLLECTION_LIST_PAGES = 1000;

/** A listed collection this account cannot open: its content or its key fails verification. */
export interface UnavailableCollection {
  uid: string;
  accessLevel: Etebase.CollectionAccessLevel;
}

export interface ListCollectionsOptions {
  pageTimeoutMs?: number;
  /**
   * Leave collections that fail verification or type decoding out and report them here once the
   * listing is complete, instead of failing it. They are still members on the server: never
   * treat one as removed.
   */
  onUnavailable?: (collections: UnavailableCollection[]) => void;
}

type CollectionPage = Awaited<ReturnType<Etebase.CollectionManager['list']>>;

/** The SDK's own transport, which returns collections before they are verified. */
interface OnlineCollections {
  list(types: Uint8Array[], options?: { stoken: string }): Promise<Omit<CollectionPage, 'data'> & { data: Etebase.EncryptedCollection[] }>;
}

function isRequestError(error: unknown): boolean {
  return [
    Etebase.HttpError, Etebase.NetworkError, Etebase.UnauthorizedError, Etebase.PermissionDeniedError,
    Etebase.ConflictError, Etebase.NotFoundError,
  ].some((type) => error instanceof type);
}

/**
 * The SDK verifies a whole page and fails it for one bad collection. Read such a page again
 * and make the SDK's own check on each collection.
 */
async function listReadablePage(
  account: Etebase.Account,
  collectionType: string | string[],
  stoken: string | undefined,
  skip: (collection: UnavailableCollection) => void,
): Promise<CollectionPage> {
  const manager = account.getCollectionManager();
  try {
    return await (stoken === undefined ? manager.list(collectionType) : manager.list(collectionType, { stoken }));
  } catch (error) {
    if (isRequestError(error)) throw error;
    // Not a refused request, so a collection on the page failed. Any other cause fails again below.
    const online = (manager as unknown as { onlineManager?: OnlineCollections }).onlineManager;
    if (!online) throw error;
    const crypto = account._getCryptoManager();
    const types = (Array.isArray(collectionType) ? collectionType : [collectionType]).map((type) => crypto.colTypeToUid(type));
    const page = await online.list(types, stoken === undefined ? undefined : { stoken });
    const data: Etebase.Collection[] = [];
    for (const encrypted of page.data) {
      try {
        const collection = new Etebase.Collection(encrypted.getCryptoManager(crypto), encrypted);
        collection.verify();
        data.push(collection);
      } catch {
        skip({ uid: encrypted.uid, accessLevel: encrypted.accessLevel });
      }
    }
    return { ...page, data };
  }
}

/**
 * List one type or group several types, following every server page.
 * Throws rather than returning a partial list if paging cannot complete, and
 * throws CollectionKeyPinError if any collection's key fails its pin, unless
 * `onUnavailable` takes the collections that fail verification.
 * With `pageTimeoutMs`, a page that has not settled by then fails the whole listing
 * (SyncReadTimeoutError); its late response is ignored and nothing is admitted.
 */
export function listCollections(
  account: Etebase.Account, collectionType: string[], options?: ListCollectionsOptions,
): Promise<Map<string, Etebase.Collection[]>>;
export function listCollections(
  account: Etebase.Account, collectionType: string, options?: ListCollectionsOptions,
): Promise<Etebase.Collection[]>;
export async function listCollections(
  account: Etebase.Account,
  collectionType: string | string[],
  options?: ListCollectionsOptions,
): Promise<Etebase.Collection[] | Map<string, Etebase.Collection[]>> {
  const collectionManager = account.getCollectionManager();
  const unavailable = new Map<string, UnavailableCollection>();
  const listPage = async (stoken?: string) => {
    const skipped: UnavailableCollection[] = [];
    const request = options?.onUnavailable
      ? listReadablePage(account, collectionType, stoken, (collection) => skipped.push(collection))
      : stoken === undefined
        ? collectionManager.list(collectionType)
        : collectionManager.list(collectionType, { stoken });
    const timeoutMs = options?.pageTimeoutMs;
    if (!timeoutMs) return { page: await request, skipped };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return { page: await Promise.race([request, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new SyncReadTimeoutError()), timeoutMs);
      })]), skipped };
    } finally {
      clearTimeout(timer);
    }
  };
  // Later pages win so a tombstone replaces the live copy seen on an earlier page.
  const byUid = new Map<string, Etebase.Collection>();
  // Every collection the server returned, including tombstones and memberships
  // removed on a later page, is checked against the pins: their keys still count.
  const seen: Etebase.Collection[] = [];
  const take = ({ page, skipped }: Awaited<ReturnType<typeof listPage>>) => {
    seen.push(...page.data);
    for (const collection of page.data) {
      byUid.set(collection.uid, collection);
      unavailable.delete(collection.uid);
    }
    for (const collection of skipped) {
      byUid.delete(collection.uid);
      unavailable.set(collection.uid, collection);
    }
    return page;
  };
  let response = take(await listPage());
  const seenStokens = new Set<string>();
  let pages = 1;
  while (response.done !== true) {
    if (pages >= MAX_COLLECTION_LIST_PAGES) {
      throw new Error(`Collection list exceeded ${MAX_COLLECTION_LIST_PAGES} pages`);
    }
    pages += 1;
    const stoken = response.stoken;
    if (!stoken) {
      throw new Error('Collection list is not done but returned no stoken');
    }
    if (seenStokens.has(stoken)) {
      throw new Error('Collection list returned a repeated stoken');
    }
    seenStokens.add(stoken);
    response = take(await listPage(stoken));
    for (const removed of response.removedMemberships ?? []) {
      byUid.delete(removed.uid);
      unavailable.delete(removed.uid);
    }
  }
  if (options?.onUnavailable) {
    for (const uid of await admitReadableCollections(account, seen)) {
      const collection = byUid.get(uid);
      if (!collection) continue;
      byUid.delete(uid);
      // Also when it says it is deleted: that comes from the copy just refused.
      unavailable.set(uid, { uid, accessLevel: collection.accessLevel });
    }
  } else {
    await admitCollections(account, seen);
  }
  // Legacy shares infer their type from metadata. Verification can succeed even
  // when this SDK cannot decode that metadata. Keep the membership for a retry.
  const unreadable = Symbol();
  function readType(collection: Etebase.Collection) {
    try {
      return Array.isArray(collectionType) ? collection.getCollectionType() : collection.getCollectionType?.();
    } catch (error) {
      if (!options?.onUnavailable || isRequestError(error)) throw error;
      unavailable.set(collection.uid, { uid: collection.uid, accessLevel: collection.accessLevel });
      return unreadable;
    }
  }
  if (Array.isArray(collectionType)) {
    const groups = new Map<string, Etebase.Collection[]>();
    for (const type of collectionType) groups.set(type, []);
    for (const collection of byUid.values()) {
      if (collection.isDeleted) continue;
      const type = readType(collection);
      if (type === unreadable) continue;
      if (INTERNAL_TYPES.has(type)) {
        groups.get(type)?.push(collection);
        continue;
      }
      // list_multi returns untyped memberships for every filter. The SDK may
      // still infer a type from legacy metadata, so check the membership itself.
      if (collection.encryptedCollection.serialize().collectionType == null) {
        for (const group of groups.values()) group.push(collection);
      } else {
        const group = groups.get(type);
        if (!group) throw new Error('Unexpected collection type in listing');
        group.push(collection);
      }
    }
    options?.onUnavailable?.([...unavailable.values()]);
    return groups;
  }
  const listed = [...byUid.values()].filter((collection) => {
    if (collection.isDeleted) return false;
    const type = readType(collection);
    return type !== unreadable && (type === collectionType || !INTERNAL_TYPES.has(type ?? ''));
  });
  options?.onUnavailable?.([...unavailable.values()]);
  return listed;
}

/**
 * Get a single collection by UID, refused if its key fails its pin.
 */
export async function getCollection(
  account: Etebase.Account,
  collectionUid: string,
): Promise<Etebase.Collection> {
  const collectionManager = account.getCollectionManager();
  const collection = await collectionManager.fetch(collectionUid);
  await admitCollections(account, [collection]);
  return collection;
}

/**
 * Update collection metadata and upload the collection.
 */
export async function updateCollectionMeta(
  account: Etebase.Account,
  collection: Etebase.Collection,
  meta: CollectionMetaUpdate,
  beforeDispatch?: () => void,
): Promise<Etebase.Collection> {
  const manager = account.getCollectionManager();
  // Never mutate the cached collection on a refused write. Reapply only the
  // fields the editor changed if another device saved a newer revision.
  const save = async (target: Etebase.Collection) => {
    if (target.isDeleted || target.uid !== collection.uid) throw new Error('Collection unavailable');
    target.setMeta({
      ...target.getMeta(),
      ...(meta.name !== undefined ? { name: meta.name } : {}),
      ...(meta.description !== undefined ? { description: meta.description } : {}),
      ...(meta.color !== undefined ? { color: meta.color } : {}),
      ...(meta.mtime !== undefined ? { mtime: meta.mtime } : {}),
    });
    beforeDispatch?.();
    await manager.transaction(target);
    return target;
  };

  try {
    return await save(manager.cacheLoad(manager.cacheSave(collection)));
  } catch (error) {
    if (!isConflictError(error)) throw error;
    return save(await getCollection(account, collection.uid));
  }
}

/**
 * Upload a tombstone for a collection. The delete is made on a copy, so a
 * refused or failed upload leaves the caller's collection as it was and a
 * later metadata edit can't carry the delete with it.
 */
export async function deleteCollection(
  account: Etebase.Account,
  collection: Etebase.Collection,
): Promise<void> {
  const collectionManager = account.getCollectionManager();
  const tombstone = collectionManager.cacheLoad(collectionManager.cacheSave(collection));
  (tombstone as any).delete();
  await collectionManager.upload(tombstone);
}

/**
 * Create a new item in a collection.
 */
export async function createItem(
  account: Etebase.Account,
  collection: Etebase.Collection,
  content: string,
  meta?: ItemMeta,
  beforeDispatch?: () => void,
): Promise<Etebase.Item> {
  const collectionManager = account.getCollectionManager();
  const itemManager = collectionManager.getItemManager(collection);
  const item = await prepareItem(itemManager, content, meta);
  beforeDispatch?.();
  await itemManager.batch([item]);
  return item;
}

/** Prepare an encrypted item locally so a caller can reuse its identity and revision. */
export async function prepareItem(itemManager: Etebase.ItemManager, content: string, meta?: ItemMeta): Promise<Etebase.Item> {
  const item = await itemManager.create(toEtebaseItemMeta(meta ?? {}), content);
  // Ensure meta.name is set for bridge/EteSync compatibility.
  const itemMeta = item.getMeta();
  if (!itemMeta.name) {
    itemMeta.name = item.uid;
    item.setMeta(itemMeta);
  }
  return item;
}

/**
 * List items in a collection, optionally resuming from a sync token.
 */
export async function listItems(
  account: Etebase.Account,
  collection: Etebase.Collection,
  stoken?: string | null,
  limit?: number,
): Promise<ItemListResponse> {
  const collectionManager = account.getCollectionManager();
  const itemManager = collectionManager.getItemManager(collection);
  const response = await itemManager.list({
    stoken: stoken ?? undefined,
    ...(limit === undefined ? {} : { limit }),
  });
  return {
    items: response.data,
    stoken: response.stoken ?? null,
    done: response.done,
  };
}

/** The stored versions of an item, newest first. Pass the last answer's iterator for the next page. */
export async function listItemRevisions(
  account: Etebase.Account,
  collection: Etebase.Collection,
  item: Etebase.Item,
  iterator?: string | null,
): Promise<{ items: Etebase.Item[]; iterator: string | null; done: boolean }> {
  const itemManager = account.getCollectionManager().getItemManager(collection);
  const response = await itemManager.itemRevisions(item, { iterator: iterator ?? undefined, limit: 50 });
  return { items: response.data, iterator: response.iterator ?? null, done: response.done };
}

/**
 * Update an existing item's content and optionally its metadata.
 */
export async function updateItem(
  account: Etebase.Account,
  collection: Etebase.Collection,
  item: Etebase.Item,
  content: string,
  meta?: ItemMeta,
  beforeDispatch?: () => void,
): Promise<Etebase.Item> {
  const collectionManager = account.getCollectionManager();
  const itemManager = collectionManager.getItemManager(collection);
  if (meta) {
    // Merge so metadata written by other clients (e.g. EteSync Notes) survives.
    await item.setMeta(mergedItemMeta(item.getMeta?.(), meta));
  }
  await item.setContent(content);
  beforeDispatch?.();
  await itemManager.batch([item]);
  return item;
}

/**
 * The server revision an SDK item was saved at, or null when it is unknown or
 * the object has local, unsaved changes.
 */
export function savedRevisionOf(item: Etebase.Item | null | undefined): string | null {
  if (!item) return null;
  const lastEtag = (item as any).encryptedItem?.lastEtag;
  if (typeof lastEtag !== 'string' || lastEtag.length === 0) return null;
  return lastEtag === item.etag ? lastEtag : null;
}

/**
 * Fetch one item fresh from the server. A NotFoundError resolves null;
 * everything else is rethrown. Callers never read null as proof of absence.
 */
export async function fetchItemFresh(
  account: Etebase.Account,
  collection: Etebase.Collection,
  itemUid: string,
): Promise<Etebase.Item | null> {
  try {
    return await account.getCollectionManager().getItemManager(collection).fetch(itemUid);
  } catch (err) {
    if (err instanceof Etebase.NotFoundError || (err instanceof Error && err.name === 'NotFoundError')) return null;
    throw err;
  }
}

export type ConditionalUpdateResult =
  | { kind: 'saved'; item: Etebase.Item; etag: string }
  | { kind: 'conflict' };

function isConflictError(err: unknown): boolean {
  return err instanceof Etebase.ConflictError || (err instanceof Error && err.name === 'ConflictError');
}

/**
 * Write `content` only if the server still holds the given revision. The
 * write goes through a clone, so the source item is never mutated. `deps` are
 * sent as transaction dependencies at their own saved revisions. A 409 is
 * reported as a conflict; every other error is rethrown. `beforeDispatch` runs
 * after the content is encrypted; when it throws or rejects, nothing is sent.
 */
export async function updateItemIfUnchanged(
  account: Etebase.Account,
  collection: Etebase.Collection,
  item: Etebase.Item,
  content: string,
  meta: ItemMeta | undefined,
  options: { etagOverride?: string; deps?: Etebase.Item[]; beforeDispatch?: () => void | Promise<void> } = {},
): Promise<ConditionalUpdateResult> {
  const itemManager = account.getCollectionManager().getItemManager(collection);
  const clone = (item as any)._clone() as Etebase.Item;
  (clone as any).encryptedItem.lastEtag = options.etagOverride ?? (item as any).encryptedItem.lastEtag;
  if (meta) {
    await clone.setMeta(mergedItemMeta(clone.getMeta?.(), meta));
  }
  await clone.setContent(content);
  // Awaited only when it is asynchronous, so a plain check and the write stay one step.
  const pendingCheck = options.beforeDispatch?.();
  if (pendingCheck) await pendingCheck;
  try {
    await itemManager.transaction([clone], options.deps);
  } catch (err) {
    if (isConflictError(err)) return { kind: 'conflict' };
    throw err;
  }
  return { kind: 'saved', item: clone, etag: (clone as any).encryptedItem.lastEtag };
}

export interface ScopedCalendarItems {
  master: Etebase.Item;
  copy: Etebase.Item;
  baseRevision: string;
}

type SavedScopedCalendarItems = { kind: 'saved'; master: Etebase.Item; copy: Etebase.Item };

/** Prepare both items without mutating the cached master, using the revision shown to the editor. */
export async function prepareScopedCalendarItems(
  account: Etebase.Account,
  collection: Etebase.Collection,
  item: Etebase.Item,
  baseRevision: string,
  masterContent: string,
  copyContent: string,
): Promise<ScopedCalendarItems> {
  const itemManager = account.getCollectionManager().getItemManager(collection);
  const master = (item as any)._clone() as Etebase.Item;
  (master as any).encryptedItem.lastEtag = baseRevision;
  await master.setContent(masterContent);
  const copy = await prepareItem(itemManager, copyContent);
  return { master, copy, baseRevision };
}

/** Commit a series edit and its additional event together within the source calendar. */
export async function commitScopedCalendarItems(
  account: Etebase.Account,
  collection: Etebase.Collection,
  attempt: ScopedCalendarItems,
): Promise<SavedScopedCalendarItems | { kind: 'conflict' | 'refused' | 'unconfirmed' }> {
  const itemManager = account.getCollectionManager().getItemManager(collection);
  const { master, copy } = attempt;
  try {
    await itemManager.transaction([master, copy]);
    return { kind: 'saved', master, copy };
  } catch (err) {
    if (isConflictError(err)) return { kind: 'conflict' };
    if (err instanceof Etebase.PermissionDeniedError || err instanceof Etebase.UnauthorizedError
      || err instanceof Etebase.NotFoundError) return { kind: 'refused' };
    return { kind: 'unconfirmed' };
  }
}

/** An uncertain attempt can be retried with these same items only if its starting state still holds. */
export async function reconcileScopedCalendarItems(
  account: Etebase.Account,
  collection: Etebase.Collection,
  attempt: ScopedCalendarItems,
): Promise<SavedScopedCalendarItems | { kind: 'retry' | 'conflict' | 'unconfirmed' }> {
  // Read the copy after the master so a transaction between reads cannot look like
  // a changed master with an absent copy.
  const master = await fetchItemFresh(account, collection, attempt.master.uid);
  const copy = await fetchItemFresh(account, collection, attempt.copy.uid);
  if (master && !master.isDeleted && master.etag === attempt.master.etag
    && copy && !copy.isDeleted && copy.etag === attempt.copy.etag) return { kind: 'saved', master, copy };
  if (master && !master.isDeleted && copy === null) {
    const revision = savedRevisionOf(master);
    if (revision === attempt.baseRevision) return { kind: 'retry' };
    if (revision && master.etag !== attempt.master.etag) return { kind: 'conflict' };
  }
  return { kind: 'unconfirmed' };
}

export type ConditionalDeleteResult = { kind: 'deleted' } | { kind: 'conflict' };

/**
 * Delete an item only if the server still holds the given revision. The
 * tombstone goes through a clone, so the source item is never mutated. A 409
 * is reported as a conflict; every other error is rethrown.
 */
export async function deleteItemIfUnchanged(
  account: Etebase.Account,
  collection: Etebase.Collection,
  item: Etebase.Item,
  options: { etagOverride?: string; deps?: Etebase.Item[]; beforeDispatch?: () => void } = {},
): Promise<ConditionalDeleteResult> {
  const itemManager = account.getCollectionManager().getItemManager(collection);
  const clone = (item as any)._clone() as Etebase.Item;
  (clone as any).encryptedItem.lastEtag = options.etagOverride ?? (item as any).encryptedItem.lastEtag;
  clone.delete();
  options.beforeDispatch?.();
  try {
    await itemManager.transaction([clone], options.deps);
  } catch (err) {
    if (isConflictError(err)) return { kind: 'conflict' };
    throw err;
  }
  return { kind: 'deleted' };
}

interface DeletedItemRef {
  uid: string;
  etag: string;
}

/** Upper bound on purge requests for one collection before purgeDeletedItems gives up. */
const MAX_PURGE_REQUESTS = 1000;

/**
 * Remove what the server still keeps of items that were deleted long enough ago (the server
 * decides, and lists them): the content and metadata of the deletion, then every earlier
 * version. The item and its emptied deletion stay, so other devices still learn about it.
 *
 * Only the collection's owner can do this. Resolves `unsupported` when the server has no such
 * route, has it turned off or refuses this account. Every listed deletion is checked with the
 * keys first; one that fails its checks is left alone and the rest go on. A failed request, a
 * conflict included, rejects. `beforeDispatch` runs before each request; when it throws,
 * nothing more is sent.
 */
export async function purgeDeletedItems(
  account: Etebase.Account,
  collection: Etebase.Collection,
  beforeDispatch: () => void,
): Promise<'done' | 'unsupported'> {
  const itemManager = account.getCollectionManager().getItemManager(collection);

  /** Purges `emptied`, then lists the next deletions after `iterator`. */
  const purge = async (emptied: DeletedItemRef[], iterator: string | null) => {
    beforeDispatch();
    // The SDK's own request, so a session is renewed here like anywhere else.
    return await (itemManager as any).onlineManager.newCall(['purge'], {
      method: 'post',
      body: encode({ items: emptied, iterator, client: 'web-v1' }),
    }) as { data: DeletedItemRef[]; iterator: string | null; done: boolean };
  };

  /** Empties the listed deletions that still hold something and returns the ones ready to purge. */
  const empty = async (listed: DeletedItemRef[]): Promise<DeletedItemRef[]> => {
    const etags = new Map(listed.map(({ uid, etag }) => [uid, etag]));
    beforeDispatch();
    // Medium: the content is not needed, only what the signature covers. The SDK does not export its enum.
    const options = { prefetch: 'medium' } as Parameters<typeof itemManager.fetchMulti>[1];
    const { data } = await itemManager.fetchMulti([...etags.keys()], options);
    const ready: Etebase.Item[] = [];
    const changed: Etebase.Item[] = [];
    for (const item of data) {
      try {
        // Reading the metadata verifies the item's signature, which covers its uid and the deletion.
        const meta = item.getMeta() as Record<string, unknown> | null;
        if (!item.isDeleted || etags.get(item.uid) !== item.etag) continue;
        etags.delete(item.uid);
        const emptied = meta?.mtime === 0 && Object.keys(meta).every((key) => key === 'name' || key === 'mtime')
          && (item as any).encryptedItem.content.chunks.length === 0;
        if (!emptied) {
          // Apps match a deletion by its name, and mtime 0 tells them nothing is left to restore.
          // Android and the Bridge read only a few fixed fields, so the mark has to be one of those.
          item.setMeta({ ...(typeof meta?.name === 'string' ? { name: meta.name } : {}), mtime: 0 });
          item.delete();
          changed.push(item);
        }
        ready.push(item);
      } catch {
        // Unreadable or altered: never write over it. The next page starts after it.
      }
    }
    if (changed.length > 0) {
      beforeDispatch();
      // Only against the listed revisions: an item that is live again conflicts and stays.
      await itemManager.transaction(changed);
    }
    return ready.map(({ uid, etag }) => ({ uid, etag }));
  };

  let emptied: DeletedItemRef[] = [];
  let iterator: string | null = null;
  for (let requests = 0; requests < MAX_PURGE_REQUESTS; requests += 1) {
    let page: Awaited<ReturnType<typeof purge>>;
    try {
      page = await purge(emptied, iterator);
    } catch (err) {
      if (err instanceof Etebase.NotFoundError || (err instanceof Etebase.HttpError && err.status === 405)) return 'unsupported';
      throw err;
    }
    emptied = page.data.length > 0 ? await empty(page.data) : [];
    if (emptied.length === 0 && (page.done || page.data.length === 0)) return 'done';
    iterator = page.iterator ?? iterator;
  }
  throw new Error(`Purging deleted items exceeded ${MAX_PURGE_REQUESTS} requests`);
}

/**
 * Tombstone a collection only if its main item is still at the revision it was
 * fetched at and nothing in the collection changed since `stoken`. Pass a
 * freshly fetched collection: it is marked deleted. A 409 is reported as a
 * conflict; every other error is rethrown.
 */
export async function deleteCollectionIfUnchanged(
  account: Etebase.Account,
  collection: Etebase.Collection,
  stoken: string,
  options: { beforeDispatch?: () => void } = {},
): Promise<ConditionalDeleteResult> {
  (collection as any).delete();
  options.beforeDispatch?.();
  try {
    await account.getCollectionManager().transaction(collection, { stoken });
  } catch (err) {
    if (isConflictError(err)) return { kind: 'conflict' };
    throw err;
  }
  return { kind: 'deleted' };
}

/**
 * Mark an item as deleted and upload the change.
 */
export async function deleteItem(
  account: Etebase.Account,
  collection: Etebase.Collection,
  item: Etebase.Item,
): Promise<void> {
  const collectionManager = account.getCollectionManager();
  const itemManager = collectionManager.getItemManager(collection);
  item.delete();
  await itemManager.batch([item]);
}
