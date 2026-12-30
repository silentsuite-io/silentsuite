import { createRequire } from 'node:module';
import { encode as msgpackEncode } from '@msgpack/msgpack';
import * as Etebase from 'etebase';
import { beforeEach, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { CollectionKeyPinError, collectionKeyFingerprints, setCollectionKeyPinStore } from './collection-key-pins.js';
import { getAccountFingerprint } from './client.js';
import {
  COLLECTION_TYPE_CALENDAR,
  COLLECTION_TYPE_CONTACTS,
  COLLECTION_TYPE_LABEL_INDEX,
  COLLECTION_TYPE_NOTE_CONTACT_LINKS,
  COLLECTION_TYPE_NOTES,
  COLLECTION_TYPE_PREFERENCES,
  COLLECTION_TYPE_SHARING_APPROVALS,
  COLLECTION_TYPE_TASKS,
} from './constants.js';
import { EXTERNAL_CALDAV_TYPE } from './external-caldav-wire.js';
import {
  acceptInvitation,
  cancelOutgoingInvitation,
  fetchUserProfile,
  getPublicKeyFingerprint,
  InvalidSharingInvitationError,
  InvalidSharingKeyError,
  invitationCollectionType,
  inviteToCollection,
  isSupportedInvitationType,
  leaveCollection,
  listCollectionMembers,
  listIncomingInvitations,
  listOutgoingInvitations,
  modifyCollectionMemberAccess,
  rejectInvitation,
  removeCollectionMember,
  snapshotInvitation,
  UnsupportedInvitationTypeError,
} from './sharing.js';

function pagedManager<T>(pages: Array<{ data: T[]; iterator?: string | null; done: boolean }>) {
  const fn = vi.fn(async () => pages.shift());
  return fn;
}

function sharingKey(seed: number): Uint8Array {
  return new Uint8Array(32).map((_, index) => (seed + index) & 0xff);
}

function signedInvitation(overrides: Record<string, unknown> = {}): Etebase.SignedInvitation {
  return {
    uid: 'invite-1',
    version: 1,
    username: 'me@example.com',
    collection: 'collection-1',
    accessLevel: Etebase.CollectionAccessLevel.ReadWrite,
    signedEncryptionKey: new Uint8Array([9, 8, 7, 6]),
    fromUsername: 'friend@example.com',
    fromPubkey: sharingKey(40),
    ...overrides,
  } as Etebase.SignedInvitation;
}

beforeAll(async () => { await Etebase.ready; });

const pins = new Map<string, string>();
beforeEach(() => {
  pins.clear();
  setCollectionKeyPinStore({ async update(_, admit) {
    for (const [uid, fingerprint] of admit(pins)) pins.set(uid, fingerprint);
  } });
});
afterEach(() => setCollectionKeyPinStore(null));

function fixtureAccount(seed: number): Etebase.Account {
  // An inert synthetic account with real keys, built without signup or login.
  const Constructor = Etebase.Account as unknown as new (key: Uint8Array, version: number) => Etebase.Account;
  const version = Etebase.CURRENT_VERSION;
  const key = new Uint8Array(32).fill(seed);
  const account = new Constructor(key, version);
  const username = `synthetic-sharing-${seed}@example.invalid`;
  account.user = {
    username,
    email: username,
    pubkey: new Uint8Array(32).fill(seed),
    encryptedContent: new Etebase.MainCryptoManager(key, version).encrypt(new Uint8Array(64).fill(seed + 1)),
  };
  account.serverUrl = 'https://sharing-fixture.example.invalid/';
  return account;
}

/** An invitation made by the SDK's own invite code, as the recipient lists it. */
async function sdkInvitation(
  collectionType: string,
  sender: Etebase.Account,
  recipient: Etebase.Account,
  existing?: Etebase.Collection,
): Promise<Etebase.SignedInvitation> {
  const collection = existing ?? await sender.getCollectionManager().create(collectionType, {}, '');
  const senderIdentity = sender._getIdentityCryptoManager();
  const invitation = await collection.encryptedCollection.createInvitation(
    sender._getCryptoManager(),
    senderIdentity,
    recipient.user.username,
    recipient._getIdentityCryptoManager().pubkey,
    Etebase.CollectionAccessLevel.ReadWrite,
  );
  return { ...invitation, fromUsername: sender.user.username, fromPubkey: senderIdentity.pubkey } as Etebase.SignedInvitation;
}

/** ISO/IEC 7816-4 padding as the SDK adds it: one 0x80 byte, then zero bytes. */
function padded(content: Uint8Array, zeros: number): Uint8Array {
  return Uint8Array.from([...content, 0x80, ...new Array<number>(zeros).fill(0)]);
}

/** An invitation from sender to recipient whose sealed content is exactly these bytes. */
async function sealedInvitation(
  sender: Etebase.Account,
  recipient: Etebase.Account,
  content: Uint8Array,
): Promise<Etebase.SignedInvitation> {
  const base = await sdkInvitation(COLLECTION_TYPE_CALENDAR, sender, recipient);
  const signedEncryptionKey = sender._getIdentityCryptoManager().encrypt(content, recipient._getIdentityCryptoManager().pubkey);
  return { ...base, signedEncryptionKey } as Etebase.SignedInvitation;
}

/** The account's real invitation manager, with its requests recorded instead of sent. */
function recordInvitationRequests(account: Etebase.Account) {
  const manager = new Etebase.CollectionInvitationManager(account);
  const { onlineManager } = manager as unknown as {
    onlineManager: { newCall(path: string[], extra?: { body?: Uint8Array }): Promise<unknown> };
  };
  const newCall = vi.spyOn(onlineManager, 'newCall').mockResolvedValue({});
  vi.spyOn(account, 'getInvitationManager').mockReturnValue(manager);
  return newCall;
}

const SUPPORTED_TYPES = [
  COLLECTION_TYPE_CALENDAR,
  COLLECTION_TYPE_TASKS,
  COLLECTION_TYPE_CONTACTS,
  COLLECTION_TYPE_NOTES,
];
const UNSUPPORTED_TYPES = [
  COLLECTION_TYPE_PREFERENCES,
  COLLECTION_TYPE_LABEL_INDEX,
  COLLECTION_TYPE_NOTE_CONTACT_LINKS,
  COLLECTION_TYPE_SHARING_APPROVALS,
  EXTERNAL_CALDAV_TYPE,
  'example.unknown-type',
];

describe('invitation collection types', () => {
  it.each(UNSUPPORTED_TYPES)('refuses an invitation for a %s collection before any request', async (collectionType) => {
    const sender = fixtureAccount(61);
    const recipient = fixtureAccount(62);
    const invitation = await sdkInvitation(collectionType, sender, recipient);
    const newCall = recordInvitationRequests(recipient);

    await expect(acceptInvitation(recipient, invitation, invitation.fromPubkey)).rejects.toThrow(UnsupportedInvitationTypeError);
    expect(newCall).not.toHaveBeenCalled();
  });

  it.each(SUPPORTED_TYPES)('accepts an invitation for a %s collection under that type', async (collectionType) => {
    const sender = fixtureAccount(63);
    const recipient = fixtureAccount(64);
    const invitation = await sdkInvitation(collectionType, sender, recipient);
    const newCall = recordInvitationRequests(recipient);

    await acceptInvitation(recipient, invitation, invitation.fromPubkey);

    expect(newCall).toHaveBeenCalledTimes(1);
    const [path, extra] = newCall.mock.calls[0];
    expect(path).toEqual(['incoming', invitation.uid, 'accept']);
    const { msgpackDecode } = createRequire(import.meta.url)('etebase/dist/lib-cjs/Helpers.js');
    const body = msgpackDecode(extra!.body) as { collectionType: Uint8Array };
    const expectedTypeUid = recipient._getCryptoManager().colTypeToUid(collectionType);
    expect(Array.from(body.collectionType)).toEqual(Array.from(expectedTypeUid));
  });

  it.each([...SUPPORTED_TYPES, ...UNSUPPORTED_TYPES])('reads the %s type sealed in an SDK-made invitation', async (collectionType) => {
    const recipient = fixtureAccount(68);
    const invitation = await sdkInvitation(collectionType, fixtureAccount(67), recipient);

    expect(invitationCollectionType(recipient, invitation)).toBe(collectionType);
    expect(isSupportedInvitationType(collectionType)).toBe(SUPPORTED_TYPES.includes(collectionType as never));
  });

  it('checks existing pins before accepting and never pins an unverified invitation', async () => {
    const recipient = fixtureAccount(95);
    const sender = fixtureAccount(96);
    const collection = await sender.getCollectionManager().create(COLLECTION_TYPE_CALENDAR, {}, '');
    const fingerprint = collectionKeyFingerprints(sender, [collection]).get(collection.uid)!;
    const invitation = await sdkInvitation(COLLECTION_TYPE_CALENDAR, sender, recipient);
    const request = recordInvitationRequests(recipient);
    pins.set(invitation.collection, fingerprint);
    await expect(acceptInvitation(recipient, invitation, invitation.fromPubkey)).rejects.toThrow(CollectionKeyPinError);
    expect(request).not.toHaveBeenCalled();
    pins.clear();
    await acceptInvitation(recipient, invitation, invitation.fromPubkey);
    expect(pins.size).toBe(0);
  });

  it('accepts a matching re-invite but refuses the same key under a different collection ID', async () => {
    const recipient = fixtureAccount(97);
    const sender = fixtureAccount(98);
    const collection = await sender.getCollectionManager().create(COLLECTION_TYPE_CALENDAR, {}, '');
    const invitation = await sdkInvitation(COLLECTION_TYPE_CALENDAR, sender, recipient, collection);
    const request = recordInvitationRequests(recipient);
    const fingerprint = collectionKeyFingerprints(sender, [collection]).get(collection.uid)!;
    pins.set('other', fingerprint);
    await expect(acceptInvitation(recipient, invitation, invitation.fromPubkey)).rejects.toThrow(CollectionKeyPinError);
    expect(request).not.toHaveBeenCalled();
    pins.clear();
    pins.set(collection.uid, fingerprint);
    await acceptInvitation(recipient, invitation, invitation.fromPubkey);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('reads the type when the padding ends in zero bytes', async () => {
    const sender = fixtureAccount(69);
    const recipient = fixtureAccount(70);
    const content = msgpackEncode({ encryptionKey: new Uint8Array(32).fill(5), collectionType: COLLECTION_TYPE_TASKS });
    const invitation = await sealedInvitation(sender, recipient, padded(content, 7));
    const newCall = recordInvitationRequests(recipient);

    expect(invitationCollectionType(recipient, invitation)).toBe(COLLECTION_TYPE_TASKS);
    await acceptInvitation(recipient, invitation, invitation.fromPubkey);
    expect(newCall).toHaveBeenCalledTimes(1);
  });

  const calendarContent = () => msgpackEncode({ encryptionKey: new Uint8Array(32).fill(5), collectionType: COLLECTION_TYPE_CALENDAR });
  it.each([
    ['no padding', () => calendarContent()],
    ['a final byte that is not the padding byte', () => Uint8Array.from([...calendarContent(), 1])],
    ['a byte after the padding', () => Uint8Array.from([...padded(calendarContent(), 2), 1])],
    ['only zero bytes', () => new Uint8Array(16)],
    ['no content', () => new Uint8Array(0)],
    ['a list instead of a map', () => padded(msgpackEncode([COLLECTION_TYPE_CALENDAR]), 0)],
    ['missing key', () => padded(msgpackEncode({ collectionType: COLLECTION_TYPE_NOTES }), 0)],
    ['short key', () => padded(msgpackEncode({ collectionType: COLLECTION_TYPE_NOTES, encryptionKey: new Uint8Array(31) }), 0)],
    ['no collection type', () => padded(msgpackEncode({ encryptionKey: new Uint8Array(32) }), 0)],
    ['a numeric collection type', () => padded(msgpackEncode({ collectionType: 5 }), 0)],
    ['an empty collection type', () => padded(msgpackEncode({ collectionType: '' }), 0)],
    ['extra bytes after the content', () => padded(Uint8Array.from([...calendarContent(), 0xc0]), 0)],
  ])('refuses an invitation whose sealed content has %s, before any request', async (_label, content) => {
    const sender = fixtureAccount(71);
    const recipient = fixtureAccount(72);
    const invitation = await sealedInvitation(sender, recipient, content());
    const newCall = recordInvitationRequests(recipient);

    expect(() => invitationCollectionType(recipient, invitation)).toThrow(InvalidSharingInvitationError);
    await expect(acceptInvitation(recipient, invitation, invitation.fromPubkey)).rejects.toThrow(InvalidSharingInvitationError);
    expect(newCall).not.toHaveBeenCalled();
  });

  it('refuses an invitation sealed for another account, before any request', async () => {
    const recipient = fixtureAccount(74);
    const invitation = await sdkInvitation(COLLECTION_TYPE_CALENDAR, fixtureAccount(73), fixtureAccount(75));
    const newCall = recordInvitationRequests(recipient);

    expect(() => invitationCollectionType(recipient, invitation)).toThrow(InvalidSharingInvitationError);
    await expect(acceptInvitation(recipient, invitation, invitation.fromPubkey)).rejects.toThrow(InvalidSharingInvitationError);
    expect(newCall).not.toHaveBeenCalled();
  });

  it('refuses an invitation whose sender key is not the key that sealed it, before any request', async () => {
    const recipient = fixtureAccount(77);
    const invitation = await sdkInvitation(COLLECTION_TYPE_CALENDAR, fixtureAccount(76), recipient);
    const otherKey = fixtureAccount(78)._getIdentityCryptoManager().pubkey;
    const relabeled = { ...invitation, fromPubkey: otherKey } as Etebase.SignedInvitation;
    const newCall = recordInvitationRequests(recipient);

    expect(() => invitationCollectionType(recipient, relabeled)).toThrow(InvalidSharingInvitationError);
    await expect(acceptInvitation(recipient, relabeled, otherKey)).rejects.toThrow(InvalidSharingInvitationError);
    expect(newCall).not.toHaveBeenCalled();
  });
});

describe('sharing invitation wrappers', () => {
  it('lists incoming invitations across iterator pages', async () => {
    const first = { uid: 'invite-1' } as Etebase.SignedInvitation;
    const second = { uid: 'invite-2' } as Etebase.SignedInvitation;
    const listIncoming = pagedManager([
      { data: [first], iterator: 'next-page', done: false },
      { data: [second], iterator: null, done: true },
    ]);
    const account = {
      getInvitationManager: vi.fn().mockReturnValue({ listIncoming }),
    } as any;

    await expect(listIncomingInvitations(account, { limit: 1 })).resolves.toEqual([first, second]);
    expect(listIncoming).toHaveBeenNthCalledWith(1, { iterator: null, limit: 1 });
    expect(listIncoming).toHaveBeenNthCalledWith(2, { iterator: 'next-page', limit: 1 });
  });

  it('lists outgoing invitations through the invitation manager', async () => {
    const invitation = { uid: 'outgoing' } as Etebase.SignedInvitation;
    const listOutgoing = pagedManager([{ data: [invitation], iterator: null, done: true }]);
    const account = {
      getInvitationManager: vi.fn().mockReturnValue({ listOutgoing }),
    } as any;

    await expect(listOutgoingInvitations(account)).resolves.toEqual([invitation]);
    expect(listOutgoing).toHaveBeenCalledWith({ iterator: null, limit: undefined });
  });

  it('accepts with a confirmed sender key, rejects, and cancels invitations', async () => {
    const account = fixtureAccount(66);
    const invitation = await sdkInvitation(COLLECTION_TYPE_CALENDAR, fixtureAccount(65), account);
    const accept = vi.fn().mockResolvedValue({});
    const reject = vi.fn().mockResolvedValue({});
    const disinvite = vi.fn().mockResolvedValue({});
    vi.spyOn(account, 'getInvitationManager').mockReturnValue({ accept, reject, disinvite, pubkey: account._getIdentityCryptoManager().pubkey } as any);

    await acceptInvitation(account, invitation, invitation.fromPubkey.slice());
    await rejectInvitation(account, invitation);
    await cancelOutgoingInvitation(account, invitation);

    expect(accept).toHaveBeenCalledTimes(1);
    expect(accept.mock.calls[0][0]).not.toBe(invitation);
    expect(accept.mock.calls[0][0]).toEqual(invitation);
    expect(reject).toHaveBeenCalledWith(invitation);
    expect(disinvite).toHaveBeenCalledWith(invitation);
  });

  it('fetches a user profile through the invitation manager', async () => {
    const pubkey = new Uint8Array([1, 2, 3]);
    const fetchUserProfileMock = vi.fn().mockResolvedValue({ pubkey });
    const account = {
      getInvitationManager: vi.fn().mockReturnValue({ fetchUserProfile: fetchUserProfileMock }),
    } as any;

    await expect(fetchUserProfile(account, 'friend@example.com')).resolves.toEqual({ pubkey });
    expect(fetchUserProfileMock).toHaveBeenCalledWith('friend@example.com');
  });

  it('invites with the explicitly confirmed public key and never fetches a replacement', async () => {
    const confirmedPubkey = new Uint8Array(32).map((_, i) => i + 1);
    const serverPubkey = new Uint8Array(32).fill(0xee);
    const collection = { uid: 'collection-1', getCollectionType: () => 'etebase.vcard' } as Etebase.Collection;
    const fetchUserProfileMock = vi.fn().mockResolvedValue({ pubkey: serverPubkey });
    const invite = vi.fn().mockResolvedValue(undefined);
    const account = {
      getInvitationManager: vi.fn().mockReturnValue({ fetchUserProfile: fetchUserProfileMock, invite }),
    } as any;

    await inviteToCollection(account, collection, 'friend@example.com', confirmedPubkey, 'readWrite');

    expect(fetchUserProfileMock).not.toHaveBeenCalled();
    expect(invite).toHaveBeenCalledTimes(1);
    const [invitedCollection, invitedUsername, invitedPubkey, invitedAccess] = invite.mock.calls[0];
    expect(invitedCollection).toBe(collection);
    expect(invitedUsername).toBe('friend@example.com');
    expect(invitedPubkey).toBeInstanceOf(Uint8Array);
    expect(Array.from(invitedPubkey as Uint8Array)).toEqual(Array.from(confirmedPubkey));
    expect(invitedAccess).toBe(Etebase.CollectionAccessLevel.ReadWrite);
  });

  it('sends a private copy of the confirmed key that later caller mutation cannot change', async () => {
    const confirmedPubkey = sharingKey(7);
    const expected = Array.from(confirmedPubkey);
    let release!: () => void;
    const invite = vi.fn(() => new Promise<void>((resolve) => { release = resolve; }));
    const account = { getInvitationManager: vi.fn().mockReturnValue({ invite }) } as any;

    const collection = { uid: 'c', getCollectionType: () => 'etebase.vcard' } as Etebase.Collection;
    const pending = inviteToCollection(account, collection, 'friend@example.com', confirmedPubkey, 'readOnly');
    confirmedPubkey.fill(0);
    await vi.waitFor(() => expect(invite).toHaveBeenCalledTimes(1));
    release();
    await pending;

    const sent = invite.mock.calls[0] as unknown[];
    expect(sent[2]).not.toBe(confirmedPubkey);
    expect(Array.from(sent[2] as Uint8Array)).toEqual(expected);
  });

  it.each([
    ['missing', undefined],
    ['plain array', Array.from(sharingKey(1))],
    ['short', new Uint8Array(31)],
    ['long', new Uint8Array(33)],
  ])('rejects a %s confirmed key without inviting', async (_label, key) => {
    const invite = vi.fn();
    const fetchUserProfileMock = vi.fn();
    const account = { getInvitationManager: vi.fn().mockReturnValue({ invite, fetchUserProfile: fetchUserProfileMock }) } as any;

    await expect(
      inviteToCollection(account, { uid: 'c' } as Etebase.Collection, 'friend@example.com', key as Uint8Array, 'readOnly'),
    ).rejects.toThrow();
    expect(invite).not.toHaveBeenCalled();
    expect(fetchUserProfileMock).not.toHaveBeenCalled();
  });

  it('formats a public key fingerprint identically to the own-account fingerprint', async () => {
    await Etebase.ready;
    const key = sharingKey(90);
    const own = getAccountFingerprint({ getInvitationManager: () => ({ pubkey: key }) } as any);

    expect(getPublicKeyFingerprint(key)).toBe(own);
    expect(getPublicKeyFingerprint(key)).toBe(Etebase.getPrettyFingerprint(key));
    expect(getPublicKeyFingerprint(sharingKey(91))).not.toBe(own);
    expect(() => getPublicKeyFingerprint(new Uint8Array(31))).toThrow();
  });

  it('snapshots invitations so later mutation of the original cannot change accepted bytes', async () => {
    const invitation = signedInvitation();
    const snapshot = snapshotInvitation(invitation);
    (invitation.fromPubkey as Uint8Array).fill(0);
    (invitation.signedEncryptionKey as Uint8Array).fill(0);
    (invitation as any).uid = 'changed';

    expect(snapshot.uid).toBe('invite-1');
    expect(Array.from(snapshot.fromPubkey)).toEqual(Array.from(sharingKey(40)));
    expect(Array.from(snapshot.signedEncryptionKey)).toEqual([9, 8, 7, 6]);
    expect(Object.isFrozen(snapshot)).toBe(true);
  });

  it.each([
    ['missing sender key', { fromPubkey: undefined }],
    ['short sender key', { fromPubkey: new Uint8Array(12) }],
    ['missing encrypted key', { signedEncryptionKey: undefined }],
    ['missing uid', { uid: undefined }],
  ])('refuses to snapshot an invitation with a %s', (_label, overrides) => {
    expect(() => snapshotInvitation(signedInvitation(overrides))).toThrow();
  });

  it('refuses to accept when the confirmed sender key does not match', async () => {
    const recipient = fixtureAccount(80);
    const invitation = await sdkInvitation(COLLECTION_TYPE_CALENDAR, fixtureAccount(79), recipient);
    const otherKey = fixtureAccount(81)._getIdentityCryptoManager().pubkey;
    const shortSenderKey = { ...invitation, fromPubkey: new Uint8Array(3) } as Etebase.SignedInvitation;
    const newCall = recordInvitationRequests(recipient);

    await expect(acceptInvitation(recipient, invitation, otherKey)).rejects.toThrow(InvalidSharingKeyError);
    await expect(acceptInvitation(recipient, invitation, undefined as unknown as Uint8Array)).rejects.toThrow(InvalidSharingKeyError);
    await expect(acceptInvitation(recipient, shortSenderKey, invitation.fromPubkey)).rejects.toThrow(InvalidSharingKeyError);
    expect(newCall).not.toHaveBeenCalled();

    // The same invitation is accepted with the key that sealed it.
    await acceptInvitation(recipient, invitation, invitation.fromPubkey);
    expect(newCall).toHaveBeenCalledTimes(1);
  });
});

describe('sharing member wrappers', () => {
  it('lists collection members across iterator pages', async () => {
    const collection = { uid: 'collection-1' } as Etebase.Collection;
    const owner = { username: 'owner', accessLevel: Etebase.CollectionAccessLevel.Admin };
    const invited = { username: 'invited', accessLevel: Etebase.CollectionAccessLevel.ReadOnly };
    const list = pagedManager([
      { data: [owner], iterator: 'next-members', done: false },
      { data: [invited], iterator: null, done: true },
    ]);
    const getMemberManager = vi.fn().mockReturnValue({ list });
    const account = {
      getCollectionManager: vi.fn().mockReturnValue({ getMemberManager }),
    } as any;

    await expect(listCollectionMembers(account, collection, { limit: 1 })).resolves.toEqual([owner, invited]);
    expect(getMemberManager).toHaveBeenCalledWith(collection);
    expect(list).toHaveBeenNthCalledWith(1, { iterator: null, limit: 1 });
    expect(list).toHaveBeenNthCalledWith(2, { iterator: 'next-members', limit: 1 });
  });

  it('removes, leaves, and modifies collection membership', async () => {
    const collection = { uid: 'collection-1' } as Etebase.Collection;
    const remove = vi.fn().mockResolvedValue({});
    const leave = vi.fn().mockResolvedValue({});
    const modifyAccessLevel = vi.fn().mockResolvedValue({});
    const account = {
      getCollectionManager: vi.fn().mockReturnValue({
        getMemberManager: vi.fn().mockReturnValue({ remove, leave, modifyAccessLevel }),
      }),
    } as any;

    await removeCollectionMember(account, collection, 'friend@example.com');
    await leaveCollection(account, collection);
    await modifyCollectionMemberAccess(account, collection, 'friend@example.com', 'admin');

    expect(remove).toHaveBeenCalledWith('friend@example.com');
    expect(leave).toHaveBeenCalledTimes(1);
    expect(modifyAccessLevel).toHaveBeenCalledWith('friend@example.com', Etebase.CollectionAccessLevel.Admin);
  });
});
