/** Builds backup files with the Etebase library, as a signed-up client and the server together would. */
import { createHash, randomBytes } from 'node:crypto'
import * as Etebase from '../../../../packages/core/node_modules/etebase/dist/lib-cjs/Etebase.js'
import { BoxCryptoManager } from '../../../../packages/core/node_modules/etebase/dist/lib-cjs/Crypto.js'
import { encode } from '../../../../packages/core/node_modules/@msgpack/msgpack'

export type FileRecord = Record<string, any>

export interface FixtureCollection {
  type: string
  meta?: Record<string, unknown>
  content?: string
  items: { meta?: Record<string, unknown>; content: string | Uint8Array }[]
}

export async function createAccount(password: string) {
  await Etebase.ready
  const salt = new Uint8Array(randomBytes(32))
  const secret = new Uint8Array([...randomBytes(32), ...BoxCryptoManager.keygen().privkey])
  /** What the server stores after a signup or password change: same salt and secret, new wrapping. */
  const wrap = async (nextPassword: string) => {
    const mainKey = await Etebase.deriveKey(salt, nextPassword)
    return { mainKey, record: { version: 1, salt, encryptedContent: Etebase.getMainCryptoManager(mainKey, 1).encrypt(secret) } }
  }
  const { mainKey, record } = await wrap(password)
  const account = new (Etebase.Account as any)(mainKey, 1) as Etebase.Account
  account.user = { username: 'u', email: 'e', pubkey: new Uint8Array(), encryptedContent: record.encryptedContent } as any
  account.serverUrl = 'https://offline.invalid'
  return { account, record, recordFor: async (nextPassword: string) => (await wrap(nextPassword)).record }
}

function itemRecord(serialized: any): FileRecord {
  const { uid, version, encryptionKey, content } = serialized
  return { uid, version, encryptionKey: encryptionKey ?? null, content }
}

export function headerRecord(account: FileRecord): FileRecord {
  return { t: 'header', format: 1, account, kdf: { alg: 'argon2id13', ops: 4, mem: 268435456, saltBytes: 16 } }
}

/** Header, collection and item records, without the end record. */
export async function backupRecords(
  { account, record }: { account: Etebase.Account; record: FileRecord },
  collections: FixtureCollection[],
): Promise<FileRecord[]> {
  const manager = account.getCollectionManager()
  const records = [headerRecord(record)]
  for (const { type, meta = {}, content = '', items } of collections) {
    const collection = await manager.create(type, meta, content)
    const { item, collectionKey, collectionType } = (collection as any).encryptedCollection.serialize()
    records.push({ t: 'col', collectionKey, collectionType, accessLevel: 1, item: itemRecord(item) })
    const itemManager = manager.getItemManager(collection)
    for (const entry of items) {
      const created = await itemManager.create(entry.meta ?? {}, entry.content)
      records.push({ t: 'item', col: collection.uid, ...itemRecord((created as any).encryptedItem.serialize()) })
    }
  }
  return records
}

function frame(record: FileRecord): Buffer {
  const body = Buffer.from(encode(record))
  const length = Buffer.alloc(4)
  length.writeUInt32BE(body.length)
  return Buffer.concat([length, body])
}

/** The whole file; `end` overrides fields of a correct end record. */
export function backupFile(records: FileRecord[], end: FileRecord = {}, magic = 'SSBACKUP1\n'): Uint8Array {
  const body = Buffer.concat([Buffer.from(magic), ...records.map(frame)])
  return new Uint8Array(Buffer.concat([body, frame({
    t: 'end',
    collections: records.filter((record) => record.t === 'col').length,
    items: records.filter((record) => record.t === 'item').length,
    damaged: 0,
    sha256: new Uint8Array(createHash('sha256').update(body).digest()),
    ...end,
  })]))
}
