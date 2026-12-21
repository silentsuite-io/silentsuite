// Runs in the adopted WebView in two different app processes. Only device admission and the
// server are synthetic. The SDK, refresh consumer, copy transactions and reads are the app's.
import * as sdk from 'etebase'
import { admitCollections, getAccountFingerprint, setCollectionKeyPinStore } from '@silentsuite/core'
import { collectionKeyPinStore, ensureFingerprint } from '../app/lib/data-cache'
import { commitOfflineSnapshot, readOfflineSnapshot } from '../app/lib/offline-copy'
import { OFFLINE_GENERATION } from '../app/lib/offline-generation'
import { createRefreshRun } from '../app/lib/background-refresh'
import { runBackgroundRefresh } from '../app/stores/use-etebase-store'

const domain = 'etebase.vevent'
let access
export const admitOfflineCopy = async () => access

export async function run(interrupt) {
  await sdk.ready
  const secret = new Uint8Array(32).fill(4)
  const raw = new sdk.Account(secret, sdk.CURRENT_VERSION)
  raw.user = {
    username: 'test', email: 'test@example.invalid', pubkey: new Uint8Array(32).fill(2),
    encryptedContent: sdk.getMainCryptoManager(secret, sdk.CURRENT_VERSION).encrypt(new Uint8Array(64).fill(17)),
  }
  raw.serverUrl = 'https://test.invalid/'
  raw.authToken = 'synthetic'
  const session = await raw.save()
  const account = await sdk.Account.restore(session)
  const profile = getAccountFingerprint(account)
  const key = await crypto.subtle.importKey('raw', secret, 'AES-GCM', false, ['encrypt', 'decrypt'])
  const algorithm = (id, iv) => ({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(id) })
  access = {
    generation: 'refresh-fixture', profile, current: () => true,
    async seal(id, bytes) {
      const iv = crypto.getRandomValues(new Uint8Array(12))
      return { iv, ct: await crypto.subtle.encrypt(algorithm(id, iv), key, bytes) }
    },
    async open(id, { iv, ct }) {
      return new Uint8Array(await crypto.subtle.decrypt(algorithm(id, iv), key, ct))
    },
  }
  const manager = account.getCollectionManager()
  async function event(collection, title) {
    const body = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:' + title,
      'DTSTART:20300101T100000Z', 'DTEND:20300101T110000Z', 'SUMMARY:' + title,
      'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n')
    const item = await manager.getItemManager(collection).create({ name: title }, body)
    item.encryptedItem.__markSaved()
    return item
  }
  if (interrupt) {
    await ensureFingerprint(profile)
    setCollectionKeyPinStore(collectionKeyPinStore)
    const collection = await manager.create(domain, { name: 'Calendar' }, '')
    Object.assign(collection.encryptedCollection, { stoken: 'metadata', accessLevel: 1 })
    collection.item.encryptedItem.__markSaved()
    await admitCollections(account, [collection])
    await commitOfflineSnapshot(access, account, domain, null, {
      kind: 'full', applied: true, expectedCollectionUids: [collection.uid],
      pages: [{ collection, items: [await event(collection, 'old')], previous: null, next: 'before', done: true }],
    })
  }
  async function read(cursor, names) {
    const { snapshot } = await readOfflineSnapshot(access, account, domain)
    const row = snapshot?.collections[0]
    if (snapshot?.collections.length !== 1 || row.cursor !== cursor ||
        row.items.map(item => item.getMeta().name).sort().join(',') !== names) {
      throw new Error('Unexpected offline rows or cursor at ' + cursor)
    }
    return row.collection
  }
  const collection = await read('before', 'old')
  const first = await event(collection, 'first')
  const second = await event(collection, 'second')
  // Hold the second request open until Android destroys this WebView.
  // The next process must read the old copy before retrying.
  const items = manager.getItemManager(collection)
  items.list = async ({ stoken }) => {
    if (stoken === 'before') return { data: [first], stoken: 'between', done: false }
    if (stoken !== 'between') throw new Error('Unexpected page cursor')
    if (interrupt) {
      window.refreshState = 'between pages'
      return new Promise(() => {})
    }
    return { data: [second], stoken: 'after', done: true }
  }
  manager.getItemManager = () => items
  manager.list = async () => ({ data: [collection], done: true })
  manager.fetch = async () => collection
  sdk.Account.prototype.getCollectionManager = () => manager
  localStorage.setItem(OFFLINE_GENERATION, access.generation)
  localStorage.setItem('silentsuite-hosted-validation-remembered',
    JSON.stringify({ userId: 'fixture', validatedAt: Date.now(), rememberDevice: true }))
  const refresh = createRefreshRun(['calendar'])
  const started = await runBackgroundRefresh({
    session, offlineBinding: 'fixture', types: ['calendar'], maxPages: 5,
    host: refresh.host, active: () => !refresh.halted(), committed: refresh.committed,
  })
  if (!started) throw new Error('Refresh did not start')
  refresh.finish(started)
  if (refresh.result().code !== 'ok') throw new Error(refresh.result().code)
  await read('after', 'first,old,second')
  window.refreshState = 'complete'
}
