import { decode, encode } from '@msgpack/msgpack';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

// The real SDK crypto against a small in-memory server with the purge route's rules.
const root = 'https://etebase-fake.invalid/';
const DAY = 24 * 60 * 60 * 1000;
type Content = { uid: string; meta: Uint8Array; deleted: boolean; chunks: [string, Uint8Array?][] };
type Stored = { item: any; revisions: Content[]; deletedAt: number };

let rows: Map<string, Stored>;
let log: string[];
let pageSize: number;
/** Answers a request instead of the server: a status, or 'network' for a dropped connection. */
let refuse: (route: string) => number | 'network' | undefined;
/** Changes what a fetch answers, after the server built it. */
let tamper: (item: any) => any;
/** Runs when a request arrives, before it is answered. */
let arrive: (route: string) => void;

const current = (row: Stored) => row.revisions.at(-1)!;

function serve(route: string, body: Uint8Array): [number, unknown] {
  if (route === 'authentication/signup/') {
    const { pubkey, encryptedContent } = decode(body) as any;
    return [201, { token: 'synthetic', user: { username: 'purge', email: 'purge@example.invalid', pubkey, encryptedContent } }];
  }
  if (route === 'collection/') return [201, null];
  const action = route.match(/^collection\/[^/]+\/item\/(\w+)\/(?:\?.*)?$/)?.[1];
  const input = decode(body) as any;
  switch (action) {
    case 'batch':
    case 'transaction': {
      if (action === 'transaction' && input.items.some((item: any) => current(rows.get(item.uid)!).uid !== item.etag)) {
        return [409, { code: 'item_failed' }];
      }
      for (const item of input.items) {
        const row: Stored = rows.get(item.uid) ?? { item, revisions: [], deletedAt: 0 };
        row.revisions.push(item.content);
        rows.set(item.uid, row);
      }
      return [200, null];
    }
    case 'fetch_updates':
      expect(route.endsWith('?prefetch=medium')).toBe(true);
      return [200, {
        // As the server's medium prefetch: chunk uids without their content.
        data: input.map(({ uid }: any) => {
          const { item } = rows.get(uid)!;
          const content = current(rows.get(uid)!);
          return tamper({ ...item, etag: undefined, encryptionKey: null, content: { ...content, chunks: content.chunks.map(([id]) => [id, null]) } });
        }),
        done: true, stoken: 's',
      }];
    case 'purge': {
      const expired = (row: Stored) => current(row).deleted && Date.now() - row.deletedAt >= 30 * DAY;
      for (const { uid, etag } of input.items) {
        const row = rows.get(uid)!;
        if (expired(row) && current(row).uid === etag && current(row).chunks.length === 0) row.revisions = [current(row)];
      }
      const uids = [...rows.keys()];
      const after = input.iterator === null ? 0 : uids.indexOf(input.iterator) + 1;
      const pending = uids.slice(after).filter((uid) => {
        const row = rows.get(uid)!;
        return expired(row) && (row.revisions.length > 1 || current(row).chunks.length > 0);
      });
      const page = pending.slice(0, pageSize);
      return [200, {
        data: page.map((uid) => ({ uid, etag: current(rows.get(uid)!).uid })),
        iterator: page.at(-1) ?? null, done: pending.length <= pageSize,
      }];
    }
    default: throw new Error(`Unexpected request ${route}`);
  }
}

class Transport {
  private route = '';
  status = 0;
  statusText = '';
  response?: ArrayBuffer;
  onload?: () => void;
  onerror?: () => void;
  open(_method: string, url: string) { this.route = url.slice((root + 'api/v1/').length); }
  setRequestHeader() {}
  getResponseHeader() { return null; }
  send(body: Uint8Array) {
    const action = this.route.match(/\/item\/(\w+)\//)?.[1];
    if (action) log.push(action);
    arrive(this.route);
    const refused = refuse(this.route);
    if (refused === 'network') return queueMicrotask(() => this.onerror?.());
    const [status, payload] = refused ? [refused, { code: 'refused', detail: 'refused' }] : serve(this.route, body);
    this.status = status;
    this.response = encode(payload, { ignoreUndefined: true }).slice().buffer;
    queueMicrotask(() => this.onload?.());
  }
}

let core: typeof import('./client.js') & typeof import('./collections.js');
let account: import('etebase').Account;
let book: import('etebase').Collection;
let items: import('etebase').ItemManager;

beforeAll(async () => {
  // The SDK chooses its transport at module initialization.
  vi.stubGlobal('XMLHttpRequest', Transport);
  core = { ...await import('./client.js'), ...await import('./collections.js') };
  reset();
  account = await core.signUp(root, 'purge', 'synthetic-password');
  const collections = account.getCollectionManager();
  book = await collections.create('etebase.vcard', { name: 'Contacts' }, '');
  await collections.upload(book);
  items = collections.getItemManager(book);
}, 60_000);
afterAll(() => vi.unstubAllGlobals());

function reset() {
  rows = new Map();
  log = [];
  pageSize = 50;
  refuse = () => undefined;
  tamper = (item) => item;
  arrive = () => {};
}
beforeEach(reset);

/** A contact with an edit, then deleted `daysAgo`; `keepContent` as Android and the Bridge delete. */
async function deletedContact(name: string, { daysAgo = 31, keepContent = true } = {}) {
  const item = await items.create({ name, mtime: 1_700_000_000_000, dav_href: `${name}.vcf` } as any, 'BEGIN:VCARD first');
  await items.batch([item]);
  await item.setContent('BEGIN:VCARD second');
  await items.batch([item]);
  item.delete(keepContent);
  await items.batch([item]);
  rows.get(item.uid)!.deletedAt = Date.now() - daysAgo * DAY;
  log = [];
  return item;
}

const run = (beforeDispatch = () => {}) => core.purgeDeletedItems(account, book, beforeDispatch);

/** What another device reads for `uid` now. */
async function read(uid: string) {
  const { data } = await items.fetchMulti([uid], { prefetch: 'medium' } as any);
  return data[0];
}

it('empties a deletion that still has its contact, then drops the earlier versions', async () => {
  const contact = await deletedContact('contact-a');
  expect(rows.get(contact.uid)!.revisions.length).toBe(3);

  expect(await run()).toBe('done');

  expect(log).toEqual(['purge', 'fetch_updates', 'transaction', 'purge']);
  const row = rows.get(contact.uid)!;
  expect(row.revisions.length).toBe(1);
  expect(current(row).chunks).toEqual([]);
  const left = await read(contact.uid);
  expect(left.verify()).toBe(true);
  expect(left.isDeleted).toBe(true);
  expect(left.getMeta()).toEqual({ name: 'contact-a', mtime: 0 });
  expect((await left.getContent()).length).toBe(0);
});

it('marks a web deletion, which is empty from the start, and does not write a marked one again', async () => {
  const contact = await deletedContact('contact-a', { keepContent: false });
  refuse = (route) => (route.includes('/purge/') && log.filter((entry) => entry === 'purge').length === 2 ? 'network' : undefined);
  await expect(run()).rejects.toThrow();
  const marked = current(rows.get(contact.uid)!);
  expect(rows.get(contact.uid)!.revisions.length).toBe(4);

  log = [];
  refuse = () => undefined;
  expect(await run()).toBe('done');
  expect(log).toEqual(['purge', 'fetch_updates', 'purge']);
  expect(rows.get(contact.uid)!.revisions).toEqual([marked]);
});

it('leaves live contacts and newer deletions alone', async () => {
  const live = await items.create({ name: 'live' }, 'BEGIN:VCARD');
  await items.batch([live]);
  const recent = await deletedContact('recent', { daysAgo: 29 });
  const before = [...rows.values()].map((row) => [...row.revisions]);

  expect(await run()).toBe('done');

  expect(log).toEqual(['purge']);
  expect([...rows.values()].map((row) => row.revisions)).toEqual(before);
  expect(rows.get(recent.uid)!.revisions.length).toBe(3);
});

it.each([
  ['a live item', (item: any, live: any) => ({ ...item, content: live })],
  ['an earlier deletion of it', (item: any, _live: any, earlier: any) => ({ ...item, content: earlier })],
  ['an altered deletion', (item: any) => ({ ...item, content: { ...item.content, meta: item.content.meta.map((byte: number) => byte ^ 1) } })],
])('never writes or purges when the answer for a listed deletion is %s, and goes on with the rest', async (_label, swap) => {
  const bad = await deletedContact('bad');
  bad.setMeta({ name: 'bad', mtime: 1 });
  await items.batch([bad]);
  const good = await deletedContact('good');
  const row = rows.get(bad.uid)!;
  const kept = [...row.revisions];
  tamper = (item) => (item.uid === bad.uid ? swap(item, row.revisions[1], row.revisions[2]) : item);

  expect(await run()).toBe('done');

  expect(row.revisions).toEqual(kept);
  expect(rows.get(good.uid)!.revisions.length).toBe(1);
});

it('goes past a page that has nothing it can clean', async () => {
  pageSize = 1;
  const bad = await deletedContact('bad');
  const good = await deletedContact('good');
  tamper = (item) => (item.uid === bad.uid ? { ...item, content: { ...item.content, deleted: false } } : item);

  expect(await run()).toBe('done');

  expect(rows.get(bad.uid)!.revisions.length).toBe(3);
  expect(rows.get(good.uid)!.revisions.length).toBe(1);
});

it('follows every page and ends', async () => {
  pageSize = 2;
  const contacts = [];
  for (const name of ['a', 'b', 'c', 'd', 'e']) contacts.push(await deletedContact(name));

  expect(await run()).toBe('done');

  expect(contacts.map(({ uid }) => rows.get(uid)!.revisions.length)).toEqual([1, 1, 1, 1, 1]);
  expect(log.filter((entry) => entry === 'purge').length).toBe(4);
});

it('keeps a contact that became live between the read and the write', async () => {
  const contact = await deletedContact('contact-a');
  const row = rows.get(contact.uid)!;
  const live = row.revisions[1]!;
  arrive = (route) => { if (route.includes('/transaction/')) row.revisions.push({ ...live, uid: 'newer' }); };

  await expect(run()).rejects.toMatchObject({ name: 'ConflictError' });

  expect(row.revisions.length).toBe(4);
  expect(log).toEqual(['purge', 'fetch_updates', 'transaction']);
});

it.each([404, 405])('treats a %s from the purge route as a server without it', async (status) => {
  await deletedContact('contact-a');
  refuse = () => status;
  expect(await run()).toBe('unsupported');
  expect(log).toEqual(['purge']);
});

it.each([
  ['401', 401], ['500', 500], ['a dropped connection', 'network'],
] as const)('stops at %s', async (_label, answer) => {
  const contact = await deletedContact('contact-a');
  for (const stopAt of ['purge', 'fetch_updates', 'transaction']) {
    log = [];
    refuse = (route) => (route.includes(`/${stopAt}/`) ? answer : undefined);
    await expect(run()).rejects.toThrow();
    expect(log.at(-1)).toBe(stopAt);
    expect(rows.get(contact.uid)!.revisions.length).toBe(3);
  }
});

it('asks before every request and sends nothing once refused', async () => {
  for (let allowed = 0; allowed < 4; allowed += 1) {
    reset();
    await deletedContact('contact-a');
    let asked = 0;
    await expect(run(() => { if (asked++ >= allowed) throw new Error('account changed'); })).rejects.toThrow('account changed');
    expect(log).toEqual(['purge', 'fetch_updates', 'transaction', 'purge'].slice(0, allowed));
  }
});
