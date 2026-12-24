import { readFileSync, writeFileSync } from 'node:fs';
import { decode, encode } from '@msgpack/msgpack';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

// Two deleted contacts as the web app writes them, read by the Android and Bridge tests:
// one whose details were cleaned up for good (mtime 0), and an ordinary deletion made on the web.
// Only synthetic keys and fake bearers. Never point this transport at a network.
const root = 'https://etebase-fake.invalid/';
const asset = new URL('../../../../android/app/src/androidTest/assets/emptied-deletion.json', import.meta.url);
const username = 'emptied@example.invalid';
const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
const unpack = (text: string) => decode(Buffer.from(text, 'base64')) as any;

let respond: (route: string, body: Uint8Array) => unknown;
class Transport {
  private route = '';
  status = 200;
  response?: ArrayBuffer;
  onload?: () => void;

  open(method: string, url: string) {
    const prefix = root + 'api/v1/';
    if (!url.startsWith(prefix)) throw new Error('Unexpected SDK destination');
    this.route = method + ' ' + url.slice(prefix.length);
  }

  setRequestHeader() {}

  send(body: Uint8Array) {
    this.response = encode(respond(this.route, body)).slice().buffer;
    queueMicrotask(() => this.onload?.());
  }
}

let core: typeof import('./client.js');
beforeAll(async () => {
  // The SDK chooses its transport at module initialization.
  vi.stubGlobal('XMLHttpRequest', Transport);
  core = await import('./client.js');
});
afterAll(() => vi.unstubAllGlobals());

async function generate() {
  let collection = '';
  let batch = '';
  respond = (route, body) => {
    if (route === 'POST authentication/signup/') {
      const { pubkey, encryptedContent } = decode(body) as any;
      return { token: 'synthetic-login', user: { username, email: username, pubkey, encryptedContent } };
    }
    if (route === 'POST collection/') collection = base64(body);
    else if (route.endsWith('/item/batch/')) batch = base64(body);
    else throw new Error('Unexpected generation request');
    return null;
  };
  const account = await core.signUp(root, username, 'synthetic-password');
  const collections = account.getCollectionManager();
  const book = await collections.create('etebase.vcard', { name: 'Fixture contacts' }, '');
  await collections.upload(book);
  const items = collections.getItemManager(book);
  const contact = (name: string) => items.create(
    { name, mtime: 1_700_000_000_000 },
    `BEGIN:VCARD\r\nVERSION:3.0\r\nUID:${name}\r\nFN:Synthetic Contact\r\nEND:VCARD\r\n`,
  );
  const emptied = await contact('emptied-contact');
  emptied.setMeta({ name: 'emptied-contact', mtime: 0 });
  await emptied.delete();
  const webDeletion = await contact('web-deleted-contact');
  await webDeletion.delete();
  await items.batch([emptied, webDeletion]);
  return {
    saved: await core.saveSession(account), collection, batch,
    collectionUid: book.uid, emptiedUid: emptied.uid, webDeletionUid: webDeletion.uid,
  };
}

async function verify(vector: Awaited<ReturnType<typeof generate>>) {
  respond = (route) => {
    if (route === 'POST collection/list_multi/') {
      return { data: [{ ...unpack(vector.collection), accessLevel: 1, stoken: 'i1' }], done: true, stoken: 's1' };
    }
    if (route === `GET collection/${vector.collectionUid}/item/`) {
      return { data: unpack(vector.batch).items, done: true, stoken: 'i1' };
    }
    throw new Error('Unexpected sync request');
  };
  const account = await core.restoreSession(root, vector.saved);
  const collections = account.getCollectionManager();
  const [book] = (await collections.list('etebase.vcard')).data;
  const [emptied, webDeletion] = (await collections.getItemManager(book).list()).data;
  expect(emptied.uid === vector.emptiedUid && webDeletion.uid === vector.webDeletionUid).toBe(true);
  for (const item of [emptied, webDeletion]) {
    expect(item.isDeleted).toBe(true);
    expect((await item.getContent()).length).toBe(0);
  }
  expect(emptied.getMeta()).toEqual({ name: 'emptied-contact', mtime: 0 });
  expect(webDeletion.getMeta()).toEqual({ name: 'web-deleted-contact', mtime: 1_700_000_000_000 });
  // No chunk, so the server has no content left to keep for either.
  expect(unpack(vector.batch).items.map((item: any) => item.content.chunks)).toEqual([[], []]);
}

it('writes a cleaned-up deletion that still says which contact it was', async () => {
  const vector = await generate();
  await verify(vector);
  // Regenerate explicitly with UPDATE_EMPTIED_DELETION_VECTOR=1 on this test only.
  if (process.env.UPDATE_EMPTIED_DELETION_VECTOR === '1' && !process.env.CI) {
    writeFileSync(asset, JSON.stringify(vector, null, 2) + '\n');
  }
}, 60_000);

it('checks the exact asset the Android and Bridge tests read', async () => {
  await verify(JSON.parse(readFileSync(asset, 'utf8')));
});
