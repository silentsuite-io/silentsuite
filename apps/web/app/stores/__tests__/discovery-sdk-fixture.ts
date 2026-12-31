import { vi } from 'vitest'

// Plain collection doubles have no keys to pin. Keep real SDK records in the
// same response on the normal pin path, including the key-change regression.
class TypedMembership {
  serialize() { return { collectionType: new Uint8Array([1]) } }
}

vi.mock('@silentsuite/core/etebase/collection-key-pins', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../../../packages/core/src/etebase/collection-key-pins')>()
  return {
    ...actual,
    admitCollections: (account: Parameters<typeof actual.admitCollections>[0], entries: Parameters<typeof actual.admitCollections>[1]) =>
      actual.admitCollections(account, entries.filter(entry => !(entry.encryptedCollection instanceof TypedMembership))),
    admitReadableCollections: (account: Parameters<typeof actual.admitReadableCollections>[0], entries: Parameters<typeof actual.admitReadableCollections>[1]) =>
      actual.admitReadableCollections(account, entries.filter(entry => !(entry.encryptedCollection instanceof TypedMembership))),
  }
})

export function typedCollection<T>(entry: T, type: string) {
  return { ...entry, getCollectionType: () => type, encryptedCollection: new TypedMembership() }
}
