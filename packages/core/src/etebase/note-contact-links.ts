import * as Etebase from 'etebase';

import { admitCollections, collectionKeyFingerprints, CollectionKeyPinError } from './collection-key-pins.js';
import { COLLECTION_TYPE_NOTE_CONTACT_LINKS as COLLECTION_TYPE } from './constants.js';
import {
  deserializeNoteContactRecord,
  isNoteContactRef,
  isNoteContactUid,
  noteContactPairKey,
  noteContactRefKey,
  serializeNoteContactRecord,
} from '../models/note-contact-link.js';
import type { NoteContactPair, NoteContactRecord, NoteContactRef } from '../models/note-contact-link.js';

// Roots are written only with the stamp (version 2). Version 1 roots are read and never written.
const ROOT_STAMP_VERSION = 2;
const LEGACY_ROOT_MARKER_VERSION = 1;
const ROOT_STAMP_LABEL = 'silentsuite.note-contact-links.v2';
// The SDK crypto manager's key derivation ignores its version today; re-check on an Etebase upgrade.
const ROOT_STAMP_CRYPTO_VERSION = 1;
const MAX_ROOT_MARKER_BYTES = 4096;
const MAX_PAGES = 1000;
const MAX_ATTEMPTS = 3;
// Matches the item transaction limit in the server's collection router.
const MAX_TRANSACTION_ITEMS = 200;

interface Gates {
  assertCurrent(): void;
  assertWritable(): void;
}

type BeforeWrite = () => void | Promise<void>;

interface PairChange {
  pair: NoteContactPair;
  active: boolean;
}

interface RootSnapshot {
  collection: Etebase.Collection;
  stoken: string;
  items: Map<string, Etebase.Item>;
}

interface Inventory {
  root?: RootSnapshot;
  records: Map<string, NoteContactRecord>;
  counter: number;
}

interface Page<T> {
  data: T[];
  done: boolean;
  stoken?: string | null;
  iterator?: string | null;
}

class SnapshotChangedError extends Error {}

/** An item that a version 1 root cannot hold. Such a root is skipped; a stamped root fails the read. */
class InvalidRootItemError extends Error {}

type RootKind = 'stamped' | 'legacy' | 'other';

interface RootRead {
  records: Map<string, NoteContactRecord>;
  items: Map<string, Etebase.Item>;
  counter: number;
}

async function listComplete<T>(
  assertCurrent: () => void,
  list: (cursor?: string) => Promise<Page<T>>,
  cursorField: 'stoken' | 'iterator',
): Promise<T[]> {
  const rows: T[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let pageIndex = 0; pageIndex < MAX_PAGES; pageIndex += 1) {
    assertCurrent();
    const page = await list(cursor);
    assertCurrent();
    rows.push(...page.data);
    const next = page[cursorField];
    if (page.done === true) {
      if (rows.length === 0 || next) return rows;
      break;
    }
    if (!next || seen.has(next)) break;
    seen.add(next);
    cursor = next;
  }
  throw new Error('Incomplete private link listing');
}

/** Encoded per call into the current realm's Uint8Array, which libsodium requires. */
function utf8(text: string): Uint8Array {
  return Uint8Array.from(new TextEncoder().encode(text));
}

function keyFingerprint(account: Etebase.Account, collection: Etebase.Collection): string | undefined {
  return collectionKeyFingerprints(account, [collection]).get(collection.uid);
}

/**
 * The content of a root this account writes: a MAC under a key derived from the account key, over the
 * root's UID and the fingerprint of its collection key. It verifies only on the collection it was made for.
 */
function rootStamp(account: Etebase.Account, rootUid: string, fingerprint: string): Uint8Array {
  const stampKey = account._getCryptoManager().deriveSubkey(utf8(ROOT_STAMP_LABEL));
  const mac = new Etebase.MinimalCollectionCryptoManager(stampKey, ROOT_STAMP_CRYPTO_VERSION)
    .calculateMac(utf8(JSON.stringify([ROOT_STAMP_VERSION, rootUid, fingerprint])));
  const body = utf8(JSON.stringify({ v: ROOT_STAMP_VERSION, mac: Etebase.toBase64(mac) }));
  const content = new Uint8Array(1 + body.length);
  content[0] = ROOT_STAMP_VERSION;
  content.set(body, 1);
  return content;
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) difference |= left[index] ^ right[index];
  return difference === 0;
}

async function prepareRoot(account: Etebase.Account, manager: Etebase.CollectionManager): Promise<Etebase.Collection> {
  const root = await manager.create(COLLECTION_TYPE, {}, '');
  await admitCollections(account, [root]);
  const fingerprint = keyFingerprint(account, root);
  if (fingerprint === undefined) throw new Error('Private link collection could not be prepared');
  await root.setContent(rootStamp(account, root.uid, fingerprint));
  return root;
}

/** A version 1 marker must open with this account's key and name this root. */
async function hasLegacyMarker(manager: Etebase.CollectionManager, root: Etebase.Collection, content: Uint8Array): Promise<boolean> {
  try {
    const marker = manager.cacheLoad(content.subarray(1));
    if (marker.isDeleted || marker.getCollectionType() !== COLLECTION_TYPE) return false;
    const payload = JSON.parse(await marker.getContent(Etebase.OutputFormat.String));
    return payload?.v === LEGACY_ROOT_MARKER_VERSION && isNoteContactUid(payload.rootUid)
      && Object.keys(payload).length === 2 && payload.rootUid === root.uid;
  } catch {
    return false;
  }
}

/**
 * A root whose own content cannot be decrypted fails the read if this account is its admin, since it can then
 * be this account's own: a creator starts as admin. Any other unrecognized root is skipped.
 */
async function rootKind(account: Etebase.Account, manager: Etebase.CollectionManager, root: Etebase.Collection): Promise<RootKind> {
  if (root.isDeleted || root.getCollectionType() !== COLLECTION_TYPE) return 'other';
  let content: Uint8Array;
  try {
    content = await root.getContent();
  } catch (error) {
    if (root.accessLevel !== Etebase.CollectionAccessLevel.Admin) return 'other';
    throw error;
  }
  if (content.length > MAX_ROOT_MARKER_BYTES) return 'other';
  if (content[0] === ROOT_STAMP_VERSION) {
    const fingerprint = keyFingerprint(account, root);
    return fingerprint !== undefined && sameBytes(content, rootStamp(account, root.uid, fingerprint)) ? 'stamped' : 'other';
  }
  if (content[0] === LEGACY_ROOT_MARKER_VERSION && await hasLegacyMarker(manager, root, content)) return 'legacy';
  return 'other';
}

async function itemRecord(item: Etebase.Item, rootUid: string): Promise<NoteContactRecord> {
  if (item.isDeleted) throw new InvalidRootItemError('Invalid private link item');
  let record: NoteContactRecord;
  try {
    record = deserializeNoteContactRecord(await item.getContent(Etebase.OutputFormat.String));
  } catch {
    throw new InvalidRootItemError('Invalid private link item');
  }
  if (record.rootUid !== rootUid || record.itemUid !== item.uid) throw new InvalidRootItemError('Invalid private link item binding');
  return record;
}

function mergeRecord(records: Map<string, NoteContactRecord>, key: string, record: NoteContactRecord): void {
  const winner = records.get(key);
  if (!winner || record.counter > winner.counter || (record.counter === winner.counter && !record.active)) {
    records.set(key, record);
  }
}

function activePairs(inventory: Inventory): NoteContactPair[] {
  return [...inventory.records.values()].flatMap(({ note, contact, active }) => active ? [{ note, contact }] : []);
}

function retryableWrite(error: unknown): boolean {
  return error instanceof Etebase.ConflictError || error instanceof Etebase.NetworkError
    || error instanceof Etebase.TemporaryServerError || error instanceof Etebase.ServerError;
}

export function createNoteContactLinkTransport(account: Etebase.Account, gates: Gates) {
  const manager = account.getCollectionManager();
  const assertCurrent = () => gates.assertCurrent();
  let preparedRoot: Etebase.Collection | undefined;

  async function isSoleAdmin(collection: Etebase.Collection): Promise<boolean> {
    if (collection.accessLevel !== Etebase.CollectionAccessLevel.Admin) return false;
    const memberManager = manager.getMemberManager(collection);
    const members = await listComplete(assertCurrent, (iterator) => memberManager.list({ iterator, limit: 2 }), 'iterator');
    return members.length === 1 && members[0].username === account.user.username
      && members[0].accessLevel === Etebase.CollectionAccessLevel.Admin;
  }

  /** Pin a version 1 root on its own; a key that another pinned collection uses makes it skipped. */
  async function admitLegacyRoot(collection: Etebase.Collection): Promise<boolean> {
    try {
      await admitCollections(account, [collection]);
      return true;
    } catch (error) {
      if (error instanceof CollectionKeyPinError) return false;
      throw error;
    }
  }

  async function readRoot(collection: Etebase.Collection): Promise<RootRead> {
    const itemManager = manager.getItemManager(collection);
    const rows = await listComplete(assertCurrent, (stoken) => itemManager.list({ stoken }), 'stoken');
    const read: RootRead = { records: new Map(), items: new Map(), counter: 0 };
    for (const item of new Map(rows.map((item) => [item.uid, item])).values()) {
      assertCurrent();
      const record = await itemRecord(item, collection.uid);
      assertCurrent();
      const key = noteContactPairKey(record);
      if (read.items.has(key)) throw new InvalidRootItemError('Invalid private link item binding');
      read.items.set(key, item);
      read.records.set(key, record);
      read.counter = Math.max(read.counter, record.counter);
    }
    return read;
  }

  async function inventoryOnce(): Promise<Inventory> {
    const roots = await listComplete(assertCurrent, (stoken) => manager.list(COLLECTION_TYPE, { stoken }), 'stoken');
    const uids = [...new Set(roots.map((root) => root.uid))].sort();
    const inventory: Inventory = { records: new Map(), counter: 0 };
    const stampedRecords = new Map<string, NoteContactRecord>();
    const legacyRecords = new Map<string, NoteContactRecord>();

    // Only roots that are this account's own are pinned and read. Others are skipped before pinning,
    // so their keys are never pinned.
    for (const uid of uids) {
      assertCurrent();
      if (!isNoteContactUid(uid)) continue;
      const collection = await manager.fetch(uid);
      assertCurrent();
      if (collection.uid !== uid) throw new Error('Invalid private link collection');
      const kind = await rootKind(account, manager, collection);
      assertCurrent();
      if (kind === 'other') continue;

      const { stoken } = collection;
      if (!stoken || !await isSoleAdmin(collection)) {
        if (kind === 'stamped') throw new Error('Private link collection membership could not be verified');
        continue;
      }
      assertCurrent();
      if (kind === 'stamped') await admitCollections(account, [collection]);
      else if (!await admitLegacyRoot(collection)) continue;
      assertCurrent();

      let read: RootRead;
      try {
        read = await readRoot(collection);
      } catch (error) {
        if (kind === 'legacy' && error instanceof InvalidRootItemError) continue;
        throw error;
      }

      assertCurrent();
      const after = await manager.fetch(uid);
      await admitCollections(account, [after]);
      assertCurrent();
      if (after.uid !== uid || after.isDeleted || after.etag !== collection.etag || after.stoken !== stoken
        || after.accessLevel !== collection.accessLevel || after.getCollectionType() !== COLLECTION_TYPE) {
        throw new SnapshotChangedError();
      }
      after.verify();

      const records = kind === 'stamped' ? stampedRecords : legacyRecords;
      for (const [key, record] of read.records) mergeRecord(records, key, record);
      if (kind === 'stamped') {
        // Counters continue from stamped roots only; version 1 counters never limit new writes.
        inventory.counter = Math.max(inventory.counter, read.counter);
        inventory.root ??= { collection: after, stoken, items: read.items };
      }
    }
    assertCurrent();
    // A record in a stamped root replaces the version 1 record for the same pair.
    inventory.records = new Map([...legacyRecords, ...stampedRecords]);
    if (inventory.root) preparedRoot = undefined;
    return inventory;
  }

  async function readInventory(): Promise<Inventory> {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      try {
        return await inventoryOnce();
      } catch (error) {
        assertCurrent();
        if (!(error instanceof SnapshotChangedError)) break;
      }
    }
    // SDK and parser errors can contain identifiers or decrypted content.
    throw new Error('Private links could not be read');
  }

  async function dispatch(write: () => Promise<void>, beforeWrite?: BeforeWrite): Promise<'saved' | 'retry' | 'refused'> {
    gates.assertWritable();
    const proof = beforeWrite?.();
    if (proof) await proof;
    gates.assertWritable();
    try {
      await write();
      return 'saved';
    } catch (error) {
      return retryableWrite(error) ? 'retry' : 'refused';
    }
  }

  async function mutate(
    changesFor: (inventory: Inventory) => PairChange[],
    beforeWrite?: BeforeWrite,
  ): Promise<readonly NoteContactPair[]> {
    let rootAcknowledged = false;
    let lastTransaction: { changes: PairChange[]; acknowledged: boolean } | undefined;
    let rootAttempts = 0;
    let itemAttempts = 0;
    while (true) {
      gates.assertWritable();
      const inventory = await readInventory();
      gates.assertWritable();
      if (lastTransaction) {
        const applied = lastTransaction.changes.every(({ pair, active }) =>
          inventory.records.get(noteContactPairKey(pair))?.active === active);
        if (applied) itemAttempts = 0;
        else if (lastTransaction.acknowledged) break;
      }
      const changes = changesFor(inventory);
      if (changes.length === 0) return activePairs(inventory);

      const { root } = inventory;
      if (!root) {
        if (rootAcknowledged || rootAttempts >= MAX_ATTEMPTS) break;
        rootAttempts += 1;
        // With no stamped root yet, any change creates one first, including an unlink or a move of a link
        // read from a version 1 root.
        const collection = preparedRoot ??= await prepareRoot(account, manager);
        const outcome = await dispatch(() => manager.upload(collection), beforeWrite);
        if (outcome === 'refused') break;
        rootAcknowledged = outcome === 'saved';
        if (rootAcknowledged) preparedRoot = undefined;
        // Rediscover after any outcome. Keep this UID if an upload needs retrying.
        continue;
      }

      if (itemAttempts >= MAX_ATTEMPTS || inventory.counter >= Number.MAX_SAFE_INTEGER) break;
      itemAttempts += 1;
      const itemManager = manager.getItemManager(root.collection);
      const items: Etebase.Item[] = [];
      for (const { pair, active } of changes) {
        gates.assertWritable();
        const existing = root.items.get(noteContactPairKey(pair));
        const item = existing?._clone() ?? await itemManager.create({}, '');
        await item.setContent(serializeNoteContactRecord({
          note: pair.note,
          contact: pair.contact,
          v: 1,
          rootUid: root.collection.uid,
          itemUid: item.uid,
          counter: inventory.counter + 1,
          active,
        }));
        items.push(item);
      }
      const outcome = await dispatch(
        () => itemManager.transaction(items, [root.collection.item], { stoken: root.stoken }),
        beforeWrite,
      );
      if (outcome === 'refused') break;
      lastTransaction = { changes, acknowledged: outcome === 'saved' };
    }
    throw new Error('Private link change could not be confirmed');
  }

  return {
    async read(): Promise<readonly NoteContactPair[]> {
      const inventory = await readInventory();
      assertCurrent();
      return activePairs(inventory);
    },

    async setLinked(pair: NoteContactPair, active: boolean, beforeWrite?: BeforeWrite): Promise<readonly NoteContactPair[]> {
      if (!isNoteContactRef(pair.note) || !isNoteContactRef(pair.contact) || typeof active !== 'boolean') {
        throw new Error('Invalid private link endpoints');
      }
      const key = noteContactPairKey(pair);
      return mutate(({ records }) => (records.get(key)?.active ?? false) === active ? [] : [{ pair, active }], beforeWrite);
    },

    async remapNote(source: NoteContactRef, destination: NoteContactRef, beforeWrite?: BeforeWrite): Promise<readonly NoteContactPair[]> {
      if (!isNoteContactRef(source) || !isNoteContactRef(destination)) throw new Error('Invalid private link endpoints');
      const sourceKey = noteContactRefKey(source);
      return mutate(({ records }) => {
        if (sourceKey === noteContactRefKey(destination)) return [];
        const changes: PairChange[] = [];
        for (const { note, contact, active } of records.values()) {
          if (!active || noteContactRefKey(note) !== sourceKey) continue;
          const pair = { note: destination, contact };
          const needsDestination = !records.get(noteContactPairKey(pair))?.active;
          if (changes.length + (needsDestination ? 2 : 1) > MAX_TRANSACTION_ITEMS) break;
          // Keep the source tombstone and destination link together on either side of the cap.
          changes.push({ pair: { note, contact }, active: false });
          if (needsDestination) changes.push({ pair, active: true });
        }
        return changes;
      }, beforeWrite);
    },
  };
}
