import { readFileSync, writeFileSync } from 'node:fs';
import { decode, encode } from '@msgpack/msgpack';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

// Only synthetic keys and fake bearers. Never point this transport at a network.
const root = 'https://etebase-fake.invalid/';
let expectedServer = root;
const asset = new URL('../../../../android/app/src/androidTest/assets/web-session.json', import.meta.url);
const type = 'etebase.vevent';
const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
const unpack = (text: string) => decode(Buffer.from(text, 'base64')) as any;

let respond: (route: string, authorization: string, body: Uint8Array) => [number, unknown];
class Transport {
  private route = '';
  private authorization = '';
  status = 0;
  response?: ArrayBuffer;
  onload?: () => void;

  open(method: string, url: string) {
    const prefix = expectedServer + 'api/v1/';
    if (!url.startsWith(prefix)) throw new Error('Unexpected SDK destination');
    this.route = method + ' ' + url.slice(prefix.length);
  }

  setRequestHeader(name: string, value: string) {
    if (name.toLowerCase() === 'authorization') this.authorization = value;
  }

  send(body: Uint8Array) {
    const [status, payload] = respond(this.route, this.authorization, body);
    this.status = status;
    this.response = encode(payload).slice().buffer;
    queueMicrotask(() => this.onload?.());
  }
}

let core: typeof import('./client.js');
let sdk: typeof import('etebase');
beforeAll(async () => {
  // The SDK chooses its transport at module initialization.
  vi.stubGlobal('XMLHttpRequest', Transport);
  sdk = await import('etebase');
  core = await import('./client.js');
});
afterAll(() => vi.unstubAllGlobals());

async function generate(name: string, server = root) {
  const username = name + '@example.invalid';
  const token = 'synthetic-login-' + name;
  let signup: any;
  let collection = '';
  let batch = '';
  respond = (route, auth, body) => {
    // Match LoginOut/UserOut, including binary public key and encrypted content.
    const user = () => ({
      username, email: username, pubkey: signup.pubkey, encryptedContent: signup.encryptedContent,
    });
    switch (route) {
      case 'POST authentication/signup/':
        signup = decode(body);
        return [201, { token: 'synthetic-signup', user: user() }];
      case 'POST authentication/login_challenge/':
        return [200, { salt: signup.salt, challenge: new Uint8Array(32), version: 1 }];
      case 'POST authentication/login/':
        return [200, { token, user: user() }];
      case 'POST collection/':
        expect(auth === 'Token ' + token).toBe(true);
        collection = base64(body);
        return [201, null];
      case 'POST collection/' + unpack(collection).item.uid + '/item/batch/':
        expect(auth === 'Token ' + token).toBe(true);
        batch = base64(body);
        return [200, null];
      default: throw new Error('Unexpected generation request');
    }
  };
  await core.signUp(server, username, 'synthetic-password');
  const login = await core.logIn(server, username, 'synthetic-password');
  const saved = await core.saveSession(login);
  const replacement = await core.restoreSession(server, saved);
  replacement.authToken = 'synthetic-rotated';
  const rotated = await core.saveSession(replacement);
  const collections = login.getCollectionManager();
  const calendar = await collections.create(type, { name }, '');
  await collections.upload(calendar);
  const items = collections.getItemManager(calendar);
  const item = await items.create({ name: 'event' }, 'event-' + name);
  await items.batch([item]);
  return {
    saved, rotated, collection, batch, collectionUid: calendar.uid, itemUid: item.uid,
    pubkey: base64(login.getInvitationManager().pubkey), fingerprint: core.getAccountFingerprint(login),
  };
}

type Vector = Awaited<ReturnType<typeof generate>>;

async function verify(name: string, vector: Vector, foreign?: Vector) {
  const account = await core.restoreSession(root, vector.saved);
  const token = 'synthetic-login-' + name;
  expect(account.serverUrl === root && account.authToken === token).toBe(true);
  expect(account.user.username === name + '@example.invalid').toBe(true);
  expect(base64(account.getInvitationManager().pubkey) === vector.pubkey).toBe(true);
  expect(core.getAccountFingerprint(account) === vector.fingerprint).toBe(true);
  let current = token;
  let batch = vector.batch;
  respond = (route, auth) => {
    if (auth !== 'Token ' + current) return [401, { detail: 'Expired' }];
    if (route === 'POST collection/list_multi/') {
      return [200, { data: [{ ...unpack(vector.collection), accessLevel: 1, stoken: 'i1' }], done: true, stoken: 's1' }];
    }
    if (route === 'GET collection/' + vector.collectionUid + '/item/') {
      return [200, { data: unpack(batch).items, done: true, stoken: 'i1' }];
    }
    throw new Error('Unexpected sync request');
  };
  const collections = account.getCollectionManager();
  const [calendar] = (await collections.list(type)).data;
  expect(calendar.uid === vector.collectionUid && calendar.getMeta().name === name).toBe(true);
  const items = collections.getItemManager(calendar);
  const [item] = (await items.list()).data;
  expect(item.uid === vector.itemUid).toBe(true);
  expect(Buffer.from(await item.getContent()).equals(Buffer.from('event-' + name))).toBe(true);
  if (foreign) {
    batch = foreign.batch;
    const [other] = (await items.list()).data;
    expect(other.uid === foreign.itemUid).toBe(true);
    expect(() => other.verify()).toThrow(sdk.IntegrityError);
  }

  // Model Android refreshing a shared session row. save() contains no refresh
  // credential. This checks the stale web client's next request, not issuance.
  current = 'synthetic-rotated';
  await expect(collections.list(type)).rejects.toBeInstanceOf(sdk.UnauthorizedError);
  const replacement = await core.restoreSession(root, vector.rotated);
  expect((await replacement.getCollectionManager().list(type)).data[0].uid === vector.collectionUid).toBe(true);
}

it('saves two independent sessions and reads their encrypted uploads', async () => {
  const first = await generate('first');
  const second = await generate('second');
  expect(first.pubkey !== second.pubkey).toBe(true);
  await verify('first', first, second);
  await verify('second', second);
  // Regenerate explicitly with UPDATE_ANDROID_SESSION_VECTOR=1 on this test only.
  if (process.env.UPDATE_ANDROID_SESSION_VECTOR === '1' && !process.env.CI) {
    writeFileSync(asset, JSON.stringify({ first, second }, null, 2) + '\n');
  }
}, 60_000);

it('checks the exact Android asset with the patched JS SDK, including stale web access after device refresh', async () => {
  const { first, second } = JSON.parse(readFileSync(asset, 'utf8'));
  expect(first.pubkey !== second.pubkey).toBe(true);
  await verify('first', first, second);
  await verify('second', second);
});

// Android's own save of the handed-over "first" session, logged by
// WebSessionAdmissionRuntimeTest#aNativeSaveOfTheHandedSessionKeepsTheAccount. The web home
// restores exactly this format when it adopts the account's session.
const nativeAsset = new URL('../../../../android/app/src/androidTest/assets/native-session.json', import.meta.url);

it('restores and decrypts Android\'s own save of a handed-over session with the patched JS SDK', async () => {
  const { first, second } = JSON.parse(readFileSync(asset, 'utf8'));
  const native = JSON.parse(readFileSync(nativeAsset, 'utf8'));
  expect(native.saved !== first.saved).toBe(true);
  await verify('first', { ...first, saved: native.saved }, second);
});


// Match the Android client's bounded list request on a server behind a path prefix.
// A root-relative SDK request would silently bypass the selected installation.
it('keeps the custom port and path for a collection read after restoring a saved account', async () => {
  const server = 'https://sync.example.invalid:8443/work/one/';
  expectedServer = server;
  try {
    const vector = await generate('prefix', server);
    const restored = await core.restoreSession(server, vector.saved);
    expect(restored.serverUrl).toBe(server);
    const requests: string[] = [];
    respond = (route, _auth, body) => {
      requests.push(route);
      expect(Object.keys(decode(body) as object)).toEqual(['collectionTypes']);
      return [200, { data: [], done: true, stoken: 'empty' }];
    };
    const result = await restored.getCollectionManager().list(type, { limit: 1 });
    expect(result.data).toEqual([]);
    expect(requests).toEqual(['POST collection/list_multi/?limit=1']);
  } finally {
    expectedServer = root;
  }
}, 60_000);
