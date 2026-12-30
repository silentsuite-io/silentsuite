import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import * as Etebase from 'etebase';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { admitCollections, collectionKeyFingerprints, setCollectionKeyPinStore } from './collection-key-pins.js';
import { COLLECTION_TYPE_NOTE_CONTACT_LINKS as COLLECTION_TYPE } from './constants.js';
import { createNoteContactLinkTransport, exportPrivateLinks, importPrivateLinks } from './note-contact-links.js';
import { inviteToCollection } from './sharing.js';
import { noteContactPairKey, serializeNoteContactRecord } from '../models/note-contact-link.js';
import type { NoteContactPair, NoteContactRef } from '../models/note-contact-link.js';

const uid = (seed: string) => seed.padEnd(43, '_');
const reference = (collection: string, item: string): NoteContactRef => ({ collectionUid: uid(collection), itemUid: uid(item) });
const pair = { note: reference('notebook', 'note'), contact: reference('address-book', 'contact') };
const anotherPair = { ...pair, contact: reference('address-book', 'another-contact') };
const permissiveGates = { assertCurrent() {}, assertWritable() {} };
const saveContent = { saveContent: true };
const admin = Etebase.CollectionAccessLevel.Admin;
// The stamp of the pinned fixture root under the fixture account. A change here means stamps already written no longer verify.
const PINNED_FIXTURE_STAMP = 'AnsidiI6MiwibWFjIjoiZDFGbEhBX3JsNFZWcG84VGdzNDgxSmh6aTBteFh2eGJMdU5XRWkxRXNZVSJ9';

beforeAll(async () => { await Etebase.ready; });

// Collection key pins for the synthetic accounts, fresh for each test.
beforeEach(() => {
  const accounts = new Map<string, Map<string, string>>();
  setCollectionKeyPinStore({
    async update(account, admit) {
      const pins = accounts.get(account) ?? new Map<string, string>();
      for (const [collectionUid, fingerprint] of admit(pins)) pins.set(collectionUid, fingerprint);
      accounts.set(account, pins);
    },
  });
});
afterAll(() => setCollectionKeyPinStore(null));

function fixtureAccount(seed = 42): Etebase.Account {
  // Build an inert synthetic account without contacting signup or login.
  const Constructor = Etebase.Account as unknown as new (key: Uint8Array, version: number) => Etebase.Account;
  const version = Etebase.CURRENT_VERSION;
  const key = new Uint8Array(32).fill(seed);
  const account = new Constructor(key, version);
  const username = `synthetic-fixture-${seed}@example.invalid`;
  account.user = {
    username,
    email: username,
    pubkey: new Uint8Array(32).fill(seed),
    encryptedContent: new Etebase.MainCryptoManager(key, version).encrypt(new Uint8Array(64).fill(seed + 1)),
  };
  account.serverUrl = 'https://links-fixture.example.invalid/';
  return account;
}

const utf8 = (text: string) => Uint8Array.from(new TextEncoder().encode(text));
const fingerprintOf = (account: Etebase.Account, collection: Etebase.Collection) =>
  collectionKeyFingerprints(account, [collection]).get(collection.uid)!;

/** The stamp written into a links collection's content, computed here without the transport's code. */
function stampFor(account: Etebase.Account, rootUid: string, fingerprint: string): Uint8Array {
  const key = account._getCryptoManager().deriveSubkey(utf8('silentsuite.note-contact-links.v2'));
  const mac = new Etebase.MinimalCollectionCryptoManager(key, 1).calculateMac(utf8(JSON.stringify([2, rootUid, fingerprint])));
  return Uint8Array.from([2, ...utf8(JSON.stringify({ v: 2, mac: Etebase.toBase64(mac) }))]);
}

async function markedRoot(account: Etebase.Account, manager = account.getCollectionManager()): Promise<Etebase.Collection> {
  const root = await manager.create(COLLECTION_TYPE, {}, '');
  await root.setContent(stampFor(account, root.uid, fingerprintOf(account, root)));
  return root;
}

/** A links collection in the format written before the stamp. */
async function legacyRoot(manager: Etebase.CollectionManager, version = 1): Promise<Etebase.Collection> {
  const root = await manager.create(COLLECTION_TYPE, {}, '');
  const marker = await manager.create(COLLECTION_TYPE, {}, JSON.stringify({ v: version, rootUid: root.uid }));
  await root.setContent(Uint8Array.from([1, ...manager.cacheSave(marker, saveContent)]));
  return root;
}

/** Another account's collection as this account's SDK holds it once it is a member. */
function memberCopy(
  account: Etebase.Account,
  creator: Etebase.Account,
  root: Etebase.Collection,
  accessLevel: Etebase.CollectionAccessLevel = Etebase.CollectionAccessLevel.ReadWrite,
): Etebase.Collection {
  const rawKey = root.encryptedCollection.getCollectionKey(creator._getCryptoManager());
  const crypto = account._getCryptoManager();
  const collectionType = crypto.colTypeToUid(COLLECTION_TYPE);
  const encrypted = Etebase.EncryptedCollection.deserialize({
    ...root.encryptedCollection.serialize(),
    collectionType,
    collectionKey: crypto.encrypt(rawKey, collectionType),
    accessLevel,
    stoken: null,
  });
  return new Etebase.Collection(encrypted.getCryptoManager(crypto), encrypted);
}

/** A collection under another UID that uses the same collection key. */
async function sameKeyCopy(account: Etebase.Account, root: Etebase.Collection): Promise<Etebase.Collection> {
  const serialized = root.encryptedCollection.serialize();
  const encrypted = Etebase.EncryptedCollection.deserialize({
    ...serialized,
    // A real collection UID: the SDK's cache format needs valid base64.
    item: { ...serialized.item, uid: Etebase.toBase64(Etebase.randomBytes(32)), etag: null },
    accessLevel: root.accessLevel,
    stoken: null,
  });
  const copy = new Etebase.Collection(encrypted.getCryptoManager(account._getCryptoManager()), encrypted);
  await copy.setMeta({});
  await copy.setContent(await root.getContent());
  return copy;
}

/** Damage the stored content, so decrypting it fails. */
function damageContent(collection: Etebase.Collection): void {
  const chunk = collection.encryptedCollection.item.content.chunks[0][1]!;
  chunk[chunk.length - 1] ^= 1;
}

interface StoredRoot {
  collection: Etebase.Collection;
  items: Map<string, Uint8Array>;
  members: Etebase.CollectionMember[];
  stoken: string;
}

/** Use real SDK items and crypto with a synthetic server that fences writes by stoken and etag. */
function memoryServer({ pageSize = 50 } = {}) {
  const roots = new Map<string, StoredRoot>();
  let version = 0;
  const nextVersion = () => `server-stoken-${++version}`;
  const rootUploads: string[] = [];
  const transactions: Array<{ rootUid: string; itemUids: string[]; stoken?: string | null }> = [];
  const hooks = {
    beforeUpload: async () => {},
    afterUpload: async () => {},
    beforeTransaction: async () => {},
    afterTransaction: async () => {},
  };

  function addRoot(collection: Etebase.Collection, username: string): StoredRoot {
    collection.encryptedCollection.__markSaved();
    const root = { collection, items: new Map(), members: [{ username, accessLevel: admin }], stoken: nextVersion() };
    roots.set(collection.uid, root);
    return root;
  }

  function page<T>(rows: T[], stoken?: string | null) {
    const offset = stoken ? Number(stoken) : 0;
    return {
      data: rows.slice(offset, offset + pageSize),
      stoken: String(offset + pageSize),
      done: rows.length <= offset + pageSize,
    };
  }

  function connect(account: Etebase.Account) {
    const manager = account.getCollectionManager();
    const realItemManager = manager.getItemManager.bind(manager);
    vi.spyOn(account, 'getCollectionManager').mockReturnValue(manager);
    const copyRoot = ({ collection, stoken }: StoredRoot) => {
      const copy = manager.cacheLoad(manager.cacheSave(collection, saveContent));
      copy.encryptedCollection.stoken = stoken;
      return copy;
    };

    vi.spyOn(manager, 'list').mockImplementation(async (type, options) => {
      expect(type).toBe(COLLECTION_TYPE);
      return page([...roots.values()].map(copyRoot), options?.stoken);
    });
    vi.spyOn(manager, 'fetch').mockImplementation(async (rootUid) => {
      const root = roots.get(rootUid);
      if (!root) throw new Etebase.NotFoundError('missing fixture root');
      return copyRoot(root);
    });
    vi.spyOn(manager, 'upload').mockImplementation(async (collection) => {
      rootUploads.push(collection.uid);
      await hooks.beforeUpload();
      if (roots.has(collection.uid)) throw new Etebase.ConflictError('fixture root exists');
      addRoot(collection, account.user.username);
      await hooks.afterUpload();
    });
    vi.spyOn(manager, 'getMemberManager').mockImplementation((collection) => ({
      list: vi.fn(async () => ({ data: roots.get(collection.uid)!.members, iterator: '1', done: true })),
    }) as unknown as Etebase.CollectionMemberManager);
    vi.spyOn(manager, 'getItemManager').mockImplementation((collection) => {
      const root = roots.get(collection.uid)!;
      const itemManager = realItemManager(collection);
      vi.spyOn(itemManager, 'list').mockImplementation(async (options) =>
        page([...root.items.values()].map((item) => itemManager.cacheLoad(item)), options?.stoken));
      vi.spyOn(itemManager, 'transaction').mockImplementation(async (items, deps, options) => {
        transactions.push({ rootUid: collection.uid, itemUids: items.map((item) => item.uid), stoken: options?.stoken });
        await hooks.beforeTransaction();
        if (root.stoken !== options?.stoken) throw new Etebase.ConflictError('fixture stoken differs');
        expect(deps?.map(({ uid, etag }) => ({ uid, etag }))).toEqual([
          { uid: root.collection.uid, etag: root.collection.etag },
        ]);
        expect(items.length).toBeLessThanOrEqual(200);
        for (const item of items) {
          const cached = root.items.get(item.uid);
          const expected = cached ? itemManager.cacheLoad(cached).etag : null;
          expect(item.encryptedItem.lastEtag).toBe(expected);
        }
        for (const item of items) {
          item.encryptedItem.__markSaved();
          root.items.set(item.uid, itemManager.cacheSave(item, saveContent));
        }
        root.stoken = nextVersion();
        await hooks.afterTransaction();
      });
      return itemManager;
    });

    async function seedPair(root: StoredRoot, pair: NoteContactPair, counter: number, active = true) {
      const itemManager = realItemManager(root.collection);
      const item = await itemManager.create({}, '');
      await item.setContent(serializeNoteContactRecord({ ...pair, v: 1, rootUid: root.collection.uid, itemUid: item.uid, counter, active }));
      item.encryptedItem.__markSaved();
      root.items.set(item.uid, itemManager.cacheSave(item, saveContent));
      root.stoken = nextVersion();
      return item;
    }

    return { manager, seedPair, transport: createNoteContactLinkTransport(account, permissiveGates) };
  }

  return { roots, rootUploads, transactions, hooks, addRoot, connect };
}

function releaseTogether() {
  let releases!: () => void;
  const shared = new Promise<void>((resolve) => { releases = resolve; });
  let waiting = 0;
  return async () => {
    if (++waiting === 2) releases();
    await shared;
  };
}

describe('private Notes–Contacts Etebase transport', () => {
  it('sends the observed stoken in the pinned SDK transaction query and a null etag for a new item', async () => {
    const account = fixtureAccount();
    const manager = account.getCollectionManager();
    const root = await markedRoot(account, manager);
    root.encryptedCollection.__markSaved();
    const items = manager.getItemManager(root);
    const item = await items.create({}, 'fixture');
    // Intercept the installed SDK at its network boundary, after it encodes request options.
    const { onlineManager } = items as unknown as {
      onlineManager: { newCall(path: string[], request: { body: Uint8Array }, endpoint: URL): Promise<unknown> };
    };
    const send = vi.spyOn(onlineManager, 'newCall').mockResolvedValue({});

    await items.transaction([item], [root.item], { stoken: 'observed-stoken' });
    const [path, request, endpoint] = send.mock.calls[0];
    const { msgpackDecode } = createRequire(import.meta.url)('etebase/dist/lib-cjs/Helpers.js');
    expect(path).toEqual(['transaction']);
    expect(new URL(endpoint.toString()).searchParams.get('stoken')).toBe('observed-stoken');
    expect(msgpackDecode(request.body)).toMatchObject({
      items: [{ uid: item.uid, etag: null }],
      deps: [{ uid: root.uid, etag: root.etag }],
    });
  });

  it('blocks sharing even when the SDK collection is available to the invite helper', async () => {
    const account = fixtureAccount();
    const root = await markedRoot(account);
    const invitationManager = vi.spyOn(account, 'getInvitationManager');
    await expect(inviteToCollection(account, root, 'friend@example.invalid', new Uint8Array(32), 'readOnly'))
      .rejects.toThrow('Private link collections cannot be shared');
    expect(invitationManager).not.toHaveBeenCalled();
  });

  it('keeps new pairs invisible to old readers and follows moves on either end', async () => {
    const account = fixtureAccount();
    const server = memoryServer();
    const old = server.connect(account).transport;
    const graph = createNoteContactLinkTransport(account, permissiveGates, 'all');
    await old.setLinked(pair, true);
    expect(await graph.read()).toEqual([]);
    const a = reference('a', 'event');
    const b = reference('b', 'task');
    const c = reference('c', 'event');
    expect(await graph.setLinked({ note: b, contact: a }, true)).toEqual([{ note: a, contact: b }]);
    expect(await old.read()).toEqual([pair]);
    expect(await graph.remapNote(a, c)).toEqual([{ note: b, contact: c }]);
    expect(await graph.remapNote(c, a)).toEqual([{ note: a, contact: b }]);
    const other = await Etebase.Account.restore(await account.save());
    server.connect(other);
    await createNoteContactLinkTransport(other, permissiveGates, 'all').setLinked({ note: b, contact: a }, false);
    expect(await graph.read()).toEqual([]);
    await expect(graph.setLinked({ note: b, contact: b }, true)).rejects.toThrow();
    expect(await old.read()).toEqual([pair]);
  });

  it('creates only on explicit Link, restores scoped pairs across sessions, and retains an idempotent unlink', async () => {
    const account = fixtureAccount();
    const server = memoryServer();
    const first = server.connect(account);
    const second = server.connect(await Etebase.Account.restore(await account.save()));
    expect(await first.transport.read()).toEqual([]);
    expect(await first.transport.setLinked(pair, false)).toEqual([]);
    expect(server.rootUploads).toEqual([]);

    expect(await first.transport.setLinked(pair, true)).toEqual([pair]);
    expect(await second.transport.read()).toEqual([pair]);
    expect(await second.transport.setLinked(pair, true)).toEqual([pair]);
    expect(server.transactions).toHaveLength(1);

    expect(await second.transport.setLinked(pair, false)).toEqual([]);
    expect(await first.transport.read()).toEqual([]);
    expect(await first.transport.setLinked(pair, false)).toEqual([]);
    expect(server.transactions).toHaveLength(2);
    expect(server.transactions[0].itemUids).toEqual(server.transactions[1].itemUids);
    expect(server.rootUploads).toHaveLength(1);
  });

  it('reads a pinned pre-update collection after an account save/restore, skips a copied marker, and changes links only in a new collection', async () => {
    const fixture = JSON.parse(readFileSync(new URL('../../fixtures/note-contact-link-root-v1.json', import.meta.url), 'utf8'));
    expect(fixture.sdkVersion).toBe('0.43.1');
    const original = await Etebase.Account.restore(fixture.savedSyntheticAccount);
    const restored = await Etebase.Account.restore(await original.save());
    const manager = original.getCollectionManager();
    const real = manager.cacheLoad(Etebase.fromBase64(fixture.rootCache));
    expect(real.uid).toBe(fixture.rootUid);
    const copied = await manager.create(COLLECTION_TYPE, {}, await real.getContent());
    const server = memoryServer({ pageSize: 1 });
    const authenticatedRoot = server.addRoot(real, original.user.username);
    const copiedRoot = server.addRoot(copied, original.user.username);
    const { transport, seedPair } = server.connect(restored);
    const movedNote = reference('destination-notebook', 'moved-note');
    const thirdPair = { ...pair, contact: reference('address-book', 'third-contact') };
    await seedPair(authenticatedRoot, pair, Number.MAX_SAFE_INTEGER);
    await seedPair(authenticatedRoot, { ...anotherPair, note: reference('notebook', 'another-note') }, 1);
    await seedPair(copiedRoot, anotherPair, 2);
    const keys = (pairs: readonly NoteContactPair[]) => new Set(pairs.map(noteContactPairKey));

    expect(keys(await transport.read())).toEqual(keys([pair, { ...anotherPair, note: reference('notebook', 'another-note') }]));
    expect(await transport.setLinked(pair, false)).toEqual([{ ...anotherPair, note: reference('notebook', 'another-note') }]);
    expect(await transport.remapNote(reference('notebook', 'another-note'), movedNote)).toEqual([{ ...anotherPair, note: movedNote }]);
    expect(keys(await transport.setLinked(thirdPair, true))).toEqual(keys([{ ...anotherPair, note: movedNote }, thirdPair]));
    expect(server.rootUploads).toHaveLength(1);
    expect(server.transactions.map(({ rootUid }) => rootUid)).toEqual([server.rootUploads[0], server.rootUploads[0], server.rootUploads[0]]);
    expect(authenticatedRoot.items.size).toBe(2);
    expect(copiedRoot.items.size).toBe(1);
  });

  it('skips and never writes into a root whose outer key is known to another account but whose marker belongs to its creator', async () => {
    const owner = fixtureAccount();
    const foreign = fixtureAccount(45);
    const outer = await legacyRoot(owner.getCollectionManager());
    const rawKey = outer.encryptedCollection.getCollectionKey(owner._getCryptoManager());
    const foreignCrypto = foreign._getCryptoManager();
    const encryptedType = foreignCrypto.colTypeToUid(COLLECTION_TYPE);
    const foreignEncrypted = Etebase.EncryptedCollection.deserialize({
      ...outer.encryptedCollection.serialize(),
      collectionType: encryptedType,
      collectionKey: foreignCrypto.encrypt(rawKey, encryptedType),
      accessLevel: admin,
      stoken: null,
    });
    const foreignRead = new Etebase.Collection(foreignEncrypted.getCryptoManager(foreignCrypto), foreignEncrypted);
    expect(await foreignRead.getContent()).toEqual(await outer.getContent());
    const server = memoryServer();
    server.addRoot(foreignRead, foreign.user.username);
    const { transport } = server.connect(foreign);

    expect(await transport.read()).toEqual([]);
    expect(await transport.setLinked(pair, true)).toEqual([pair]);
    expect(server.rootUploads).toHaveLength(1);
    expect(server.transactions.map(({ rootUid }) => rootUid)).toEqual([server.rootUploads[0]]);
    expect(server.roots.get(outer.uid)?.items.size).toBe(0);
  });

  it.each([
    'unknown outer format',
    'unknown marker content version',
    'missing marker bytes',
    'extra member',
    'a key already pinned for another collection',
  ])('skips and never writes into a root with %s', async (kind) => {
    const account = fixtureAccount();
    const server = memoryServer();
    const { transport, manager, seedPair } = server.connect(account);
    const root = await legacyRoot(manager, kind === 'unknown marker content version' ? 2 : 1);
    if (kind === 'unknown outer format') await root.setContent(Uint8Array.of(2, 1));
    if (kind === 'missing marker bytes') await root.setContent('');
    if (kind === 'a key already pinned for another collection') await admitCollections(account, [await sameKeyCopy(account, root)]);
    const stored = server.addRoot(root, account.user.username);
    if (kind === 'extra member') stored.members.push({ username: 'other@example.invalid', accessLevel: admin });
    await seedPair(stored, anotherPair, 1);

    expect(await transport.read()).toEqual([]);
    expect(await transport.setLinked(pair, true)).toEqual([pair]);
    expect(server.rootUploads).toHaveLength(1);
    expect(server.transactions.map(({ rootUid }) => rootUid)).toEqual([server.rootUploads[0]]);
    expect(stored.items.size).toBe(1);
  });

  it('stamps a new collection with a pinned derivation from the account key and writes only into stamped collections', async () => {
    const fixture = JSON.parse(readFileSync(new URL('../../fixtures/note-contact-link-root-v1.json', import.meta.url), 'utf8'));
    const account = await Etebase.Account.restore(fixture.savedSyntheticAccount);
    const real = account.getCollectionManager().cacheLoad(Etebase.fromBase64(fixture.rootCache));
    const stamp = stampFor(account, real.uid, fingerprintOf(account, real));
    expect(Etebase.toBase64(stamp)).toBe(PINNED_FIXTURE_STAMP);

    await real.setContent(stamp);
    const server = memoryServer();
    const stored = server.addRoot(real, account.user.username);
    const { transport } = server.connect(account);
    expect(await transport.setLinked(pair, true)).toEqual([pair]);
    expect(server.rootUploads).toEqual([]);
    expect(server.transactions.map(({ rootUid }) => rootUid)).toEqual([real.uid]);
    expect(stored.items.size).toBe(1);

    const fresh = fixtureAccount();
    const empty = memoryServer();
    await empty.connect(fresh).transport.setLinked(pair, true);
    const created = empty.roots.get(empty.rootUploads[0])!.collection;
    expect(await created.getContent()).toEqual(stampFor(fresh, created.uid, fingerprintOf(fresh, created)));
  });

  it.each(['another collection UID', 'another collection key'])('skips and never writes into a collection stamped for %s', async (kind) => {
    const account = fixtureAccount();
    const server = memoryServer();
    const { manager, transport, seedPair } = server.connect(account);
    const root = await manager.create(COLLECTION_TYPE, {}, '');
    const elsewhere = await manager.create(COLLECTION_TYPE, {}, '');
    await root.setContent(kind === 'another collection UID'
      ? stampFor(account, elsewhere.uid, fingerprintOf(account, root))
      : stampFor(account, root.uid, fingerprintOf(account, elsewhere)));
    const stored = server.addRoot(root, account.user.username);
    await seedPair(stored, pair, 1);

    expect(await transport.read()).toEqual([]);
    expect(await transport.setLinked(anotherPair, true)).toEqual([anotherPair]);
    expect(server.transactions.map(({ rootUid }) => rootUid)).toEqual([server.rootUploads[0]]);
    expect(stored.items.size).toBe(1);
  });

  it('refuses to read a stamped collection that lists another member', async () => {
    const account = fixtureAccount();
    const server = memoryServer();
    const { manager, transport } = server.connect(account);
    const stored = server.addRoot(await markedRoot(account, manager), account.user.username);
    stored.members.push({ username: 'other@example.invalid', accessLevel: admin });

    await expect(transport.read()).rejects.toThrow('Private links could not be read');
    await expect(transport.setLinked(pair, true)).rejects.toThrow('Private links could not be read');
    expect(server.rootUploads).toEqual([]);
    expect(server.transactions).toEqual([]);
  });

  it('writes only into a stamped collection when a pre-update one is listed as this account\'s alone', async () => {
    const account = fixtureAccount();
    const other = fixtureAccount(45);
    const otherManager = other.getCollectionManager();
    const otherRoot = await otherManager.create(COLLECTION_TYPE, {}, '');
    await otherRoot.setContent(JSON.stringify({ v: 1, rootUid: otherRoot.uid }));
    const server = memoryServer();
    const { manager, transport } = server.connect(account);
    await otherRoot.setContent(Uint8Array.from([1, ...manager.cacheSave(memberCopy(account, other, otherRoot, admin), saveContent)]));
    const stored = server.addRoot(memberCopy(account, other, otherRoot, admin), account.user.username);

    expect(await transport.setLinked(pair, true)).toEqual([pair]);
    expect(server.transactions.map(({ rootUid }) => rootUid)).toEqual([server.rootUploads[0]]);
    expect(stored.items.size).toBe(0);
    const otherItems = otherManager.getItemManager(otherRoot);
    for (const { items } of server.roots.values()) {
      for (const bytes of items.values()) await expect(otherItems.cacheLoad(bytes).getContent()).rejects.toThrow();
    }
  });

  it.each(['pre-update', 'stamped'])('reads this account\'s %s links and never touches a links collection another account shared', async (kind) => {
    const account = fixtureAccount();
    const other = fixtureAccount(45);
    const server = memoryServer({ pageSize: 1 });
    const { manager, transport, seedPair } = server.connect(account);
    const own = server.addRoot(kind === 'stamped' ? await markedRoot(account, manager) : await legacyRoot(manager), account.user.username);
    await seedPair(own, pair, 1);
    const shared = server.addRoot(memberCopy(account, other, await legacyRoot(other.getCollectionManager())), other.user.username);
    shared.members.push({ username: account.user.username, accessLevel: Etebase.CollectionAccessLevel.ReadWrite });
    await seedPair(shared, anotherPair, 9);

    expect(await transport.read()).toEqual([pair]);
    expect(new Set((await transport.setLinked(anotherPair, true)).map(noteContactPairKey))).toEqual(new Set([pair, anotherPair].map(noteContactPairKey)));
    expect(server.transactions.map(({ rootUid }) => rootUid)).not.toContain(shared.collection.uid);
    expect(shared.items.size).toBe(1);
    expect(vi.mocked(manager.getItemManager).mock.calls.map(([collection]) => collection.uid)).not.toContain(shared.collection.uid);
  });

  it.each(['stamped', 'unreadable'])('skips another account\'s shared %s links collection and never pins its key', async (kind) => {
    const account = fixtureAccount();
    const other = fixtureAccount(45);
    const server = memoryServer();
    const { manager, transport, seedPair } = server.connect(account);
    const own = server.addRoot(await markedRoot(account, manager), account.user.username);
    await seedPair(own, pair, 1);
    const copy = memberCopy(account, other, await markedRoot(other));
    const twin = await sameKeyCopy(account, copy);
    if (kind === 'unreadable') damageContent(copy);
    const shared = server.addRoot(copy, other.user.username);
    shared.members.push({ username: account.user.username, accessLevel: Etebase.CollectionAccessLevel.ReadWrite });
    await seedPair(shared, anotherPair, 9);

    expect(await transport.read()).toEqual([pair]);
    expect(new Set((await transport.setLinked(anotherPair, true)).map(noteContactPairKey))).toEqual(new Set([pair, anotherPair].map(noteContactPairKey)));
    expect(server.transactions.map(({ rootUid }) => rootUid)).toEqual([own.collection.uid]);
    expect(shared.items.size).toBe(1);
    // A pinned key would make this collection, which uses the same one, refused.
    await expect(admitCollections(account, [twin])).resolves.toBeUndefined();
  });

  it.each(['pre-update', 'stamped'])('fails the read when this account\'s %s collection is unreadable', async (kind) => {
    const account = fixtureAccount();
    const server = memoryServer();
    const { manager, transport } = server.connect(account);
    const own = kind === 'stamped' ? await markedRoot(account, manager) : await legacyRoot(manager);
    damageContent(own);
    server.addRoot(own, account.user.username);

    await expect(transport.read()).rejects.toThrow('Private links could not be read');
    await expect(transport.setLinked(pair, true)).rejects.toThrow('Private links could not be read');
    expect(server.rootUploads).toEqual([]);
  });

  it.each(['two shared collections with one key', 'a shared collection with a pinned calendar key'])('keeps links readable and writable with %s', async (kind) => {
    const account = fixtureAccount();
    const other = fixtureAccount(45);
    const server = memoryServer();
    const { manager, transport, seedPair } = server.connect(account);
    const own = server.addRoot(await legacyRoot(manager), account.user.username);
    await seedPair(own, pair, 1);
    const shared = memberCopy(account, other, await legacyRoot(other.getCollectionManager()));
    const twin = await sameKeyCopy(account, shared);
    for (const collection of kind === 'two shared collections with one key' ? [shared, twin] : [shared]) {
      const stored = server.addRoot(collection, other.user.username);
      stored.members.push({ username: account.user.username, accessLevel: Etebase.CollectionAccessLevel.ReadWrite });
    }
    if (kind !== 'two shared collections with one key') await admitCollections(account, [twin]);

    expect(await transport.read()).toEqual([pair]);
    expect(new Set((await transport.setLinked(anotherPair, true)).map(noteContactPairKey))).toEqual(new Set([pair, anotherPair].map(noteContactPairKey)));
    expect(server.transactions.map(({ rootUid }) => rootUid)).toEqual([server.rootUploads[0]]);
  });

  it.each(['a deleted item', 'an item bound to another item UID'])('skips a pre-update collection holding %s and keeps links writable', async (kind) => {
    const account = fixtureAccount();
    const server = memoryServer();
    const { manager, transport, seedPair } = server.connect(account);
    const old = server.addRoot(await legacyRoot(manager), account.user.username);
    const item = await seedPair(old, pair, 1);
    const itemManager = manager.getItemManager(old.collection);
    const extra = kind === 'a deleted item' ? await itemManager.create({}, '') : await itemManager.create({}, await item.getContent());
    if (kind === 'a deleted item') extra.delete();
    old.items.set(extra.uid, itemManager.cacheSave(extra, saveContent));

    expect(await transport.read()).toEqual([]);
    expect(await transport.setLinked(anotherPair, true)).toEqual([anotherPair]);
    expect(server.transactions.map(({ rootUid }) => rootUid)).toEqual([server.rootUploads[0]]);
    expect(old.items.size).toBe(2);
  });

  it('refuses a valid record transplanted to another item UID', async () => {
    const account = fixtureAccount();
    const server = memoryServer();
    const { manager, transport, seedPair } = server.connect(account);
    const root = server.addRoot(await markedRoot(account, manager), account.user.username);
    const item = await seedPair(root, pair, 1);
    const itemManager = manager.getItemManager(root.collection);
    const copied = await itemManager.create({}, await item.getContent());
    root.items.set(copied.uid, itemManager.cacheSave(copied, saveContent));

    await expect(transport.read()).rejects.toThrow('Private links could not be read');
    expect(server.transactions).toHaveLength(0);
  });

  it('requires complete discovery and retries a changed root before returning a snapshot', async () => {
    const account = fixtureAccount();
    const server = memoryServer({ pageSize: 1 });
    const { manager, transport, seedPair } = server.connect(account);
    const root = server.addRoot(await markedRoot(account, manager), account.user.username);
    await seedPair(root, pair, 1);
    await seedPair(root, anotherPair, 1);
    const fetch = vi.mocked(manager.fetch).getMockImplementation()!;
    let fetched = 0;
    vi.mocked(manager.fetch).mockImplementation(async (uid) => {
      if (++fetched === 2) root.stoken = 'advanced-while-paging';
      return fetch(uid);
    });
    expect(await transport.read()).toEqual([pair, anotherPair]);
    expect(fetched).toBe(4);

    vi.mocked(manager.list).mockResolvedValue({ data: [], done: false, stoken: '' });
    await expect(transport.setLinked(pair, false)).rejects.toThrow('Private links could not be read');
    expect(server.transactions).toHaveLength(0);
  });

  it('reconciles simultaneous first roots and limits stale same-pair writers to one physical insert', async () => {
    const account = fixtureAccount();
    const server = memoryServer();
    const first = server.connect(account);
    const second = server.connect(await Etebase.Account.restore(await account.save()));
    server.hooks.beforeUpload = releaseTogether();
    server.hooks.beforeTransaction = releaseTogether();

    expect(await Promise.all([first.transport.setLinked(pair, true), second.transport.setLinked(pair, true)]))
      .toEqual([[pair], [pair]]);
    expect(server.rootUploads).toHaveLength(2);
    expect(new Set(server.rootUploads).size).toBe(2);
    const chosenUid = [...server.rootUploads].sort()[0];
    expect(server.transactions).toHaveLength(2);
    expect(server.transactions.every((write) => write.rootUid === chosenUid)).toBe(true);
    expect(server.transactions[0].stoken).toBe(server.transactions[1].stoken);
    expect(server.roots.get(chosenUid)?.items.size).toBe(1);
  });

  it('merges divergent roots with unlink winning a same-counter tie and only a newer link restoring it', async () => {
    const account = fixtureAccount();
    const server = memoryServer({ pageSize: 1 });
    const { manager, transport, seedPair } = server.connect(account);
    const left = server.addRoot(await markedRoot(account, manager), account.user.username);
    const right = server.addRoot(await markedRoot(account, manager), account.user.username);
    await seedPair(left, pair, 5);
    await seedPair(right, pair, 5, false);
    await seedPair(right, anotherPair, 2);

    expect(await transport.read()).toEqual([anotherPair]);
    expect(new Set((await transport.setLinked(pair, true)).map(noteContactPairKey))).toEqual(new Set([pair, anotherPair].map(noteContactPairKey)));
    expect(await transport.setLinked(pair, false)).toEqual([anotherPair]);
    expect(server.transactions.every(({ rootUid }) => rootUid === [left.collection.uid, right.collection.uid].sort()[0])).toBe(true);
  });

  it.each(['before', 'after'] as const)('reconciles root and item timeouts %s commit', async (timing) => {
    const account = fixtureAccount();
    const server = memoryServer();
    const { transport } = server.connect(account);
    const failOnce = () => vi.fn().mockRejectedValueOnce(new Etebase.NetworkError('fixture timeout')).mockResolvedValue(undefined);
    server.hooks[timing === 'before' ? 'beforeUpload' : 'afterUpload'] = failOnce();
    server.hooks[timing === 'before' ? 'beforeTransaction' : 'afterTransaction'] = failOnce();

    expect(await transport.setLinked(pair, true)).toEqual([pair]);
    expect(server.rootUploads).toHaveLength(timing === 'before' ? 2 : 1);
    expect(new Set(server.rootUploads).size).toBe(1);
    expect(server.transactions).toHaveLength(timing === 'before' ? 2 : 1);
    expect([...server.roots.values()][0].items.size).toBe(1);
  });

  it('remaps large moves in bounded transactions, keeping each source and destination together across retries', async () => {
    const account = fixtureAccount();
    const server = memoryServer();
    const { manager, transport, seedPair } = server.connect(account);
    const root = server.addRoot(await markedRoot(account, manager), account.user.username);
    const destination = reference('destination-notebook', 'destination-note');
    const sourcePairs = Array.from({ length: 103 }, (_, index) => ({ note: pair.note, contact: reference('address-book', `contact-${index}`) }));
    const movedPairs = sourcePairs.map(({ contact }) => ({ note: destination, contact }));
    for (const [index, sourcePair] of sourcePairs.entries()) await seedPair(root, sourcePair, index + 1);
    await seedPair(root, movedPairs[0], 104);
    const sameNoteUidOtherScope = { ...pair, note: reference('another-notebook', 'note') };
    await seedPair(root, sameNoteUidOtherScope, 105);
    server.hooks.afterTransaction = vi.fn().mockRejectedValueOnce(new Etebase.NetworkError('fixture timeout after commit')).mockResolvedValue(undefined);
    const recheck = vi.fn().mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('fixture write proof expired')).mockResolvedValue(undefined);

    await expect(transport.remapNote(pair.note, destination, recheck)).rejects.toThrow('fixture write proof expired');
    expect(server.transactions.map((transaction) => transaction.itemUids.length)).toEqual([199]);
    const midway = await transport.read();
    expect(new Set(midway.map(noteContactPairKey))).toEqual(new Set([
      ...movedPairs.slice(0, 100), ...sourcePairs.slice(100), sameNoteUidOtherScope,
    ].map(noteContactPairKey)));

    const result = await transport.remapNote(pair.note, destination, recheck);
    expect(new Set(result.map(noteContactPairKey))).toEqual(new Set([...movedPairs, sameNoteUidOtherScope].map(noteContactPairKey)));
    expect(server.transactions.map((transaction) => transaction.itemUids.length)).toEqual([199, 6]);
    expect(server.transactions[0].stoken).not.toBe(server.transactions[1].stoken);
    expect(recheck).toHaveBeenCalledTimes(3);
    expect(root.items.size).toBe(207);
  });

  it('stops work invalidated during a list or asynchronous proof before another SDK dispatch', async () => {
    const account = fixtureAccount();
    const server = memoryServer();
    const { manager } = server.connect(account);
    const state = { allowed: true };
    const guard = () => { if (!state.allowed) throw new Error('fixture gate closed'); };
    const transport = createNoteContactLinkTransport(account, { assertCurrent: guard, assertWritable: guard });
    vi.mocked(manager.list).mockImplementationOnce(async () => {
      state.allowed = false;
      return { data: [], done: true, stoken: '' };
    });
    await expect(transport.read()).rejects.toThrow('fixture gate closed');
    expect(manager.fetch).not.toHaveBeenCalled();

    state.allowed = true;
    await expect(transport.setLinked(pair, true, async () => { state.allowed = false; })).rejects.toThrow('fixture gate closed');
    expect(server.rootUploads).toEqual([]);
    expect(server.transactions).toEqual([]);
  });
});

it('restores encrypted links only for the owner and only through explicit import mappings', () => {
  const account = fixtureAccount();
  const bytes = exportPrivateLinks(account, [pair, anotherPair]);
  expect(new TextDecoder().decode(bytes)).not.toContain(pair.note.itemUid);
  expect(() => importPrivateLinks(fixtureAccount(7), bytes, ref => ref)).toThrow();
  const destination = reference('moved', 'copy');
  const restored = importPrivateLinks(account, bytes, ref =>
    ref.itemUid === pair.note.itemUid ? destination : ref.itemUid === pair.contact.itemUid ? ref : undefined);
  expect(restored).toEqual([{ note: destination, contact: pair.contact }]);
});

it('converges when two devices first link the same records from opposite ends', async () => {
  const account = fixtureAccount();
  const other = await Etebase.Account.restore(await account.save());
  const server = memoryServer();
  server.connect(account);
  server.connect(other);
  const a = createNoteContactLinkTransport(account, permissiveGates, 'all');
  const b = createNoteContactLinkTransport(other, permissiveGates, 'all');
  server.hooks.beforeUpload = releaseTogether();
  server.hooks.beforeTransaction = releaseTogether();
  const event = reference('calendar', 'master');
  const task = reference('tasks', 'task');
  await Promise.all([a.setLinked({ note: event, contact: task }, true), b.setLinked({ note: task, contact: event }, true)]);
  expect(await a.read()).toEqual([{ note: event, contact: task }]);
  expect(await b.read()).toEqual(await a.read());
  expect([...server.roots.values()].reduce((count, root) => count + root.items.size, 0)).toEqual(1);
});
