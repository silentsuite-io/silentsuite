import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Two tabs of one browser are two instances of the module (each with its own in-flight record) that share the server
// and the browser's lock manager.
const shared = vi.hoisted(() => ({
  android: false,
  serverNotebooks: [] as { uid: string }[],
  creates: 0,
  createArgs: [] as unknown[][],
  listings: 0,
  failListing: false,
  createGate: null as Promise<void> | null,
}))

vi.mock('@/app/lib/android-bundle', () => ({ get isAndroidBundle() { return shared.android } }))
vi.mock('@/app/lib/android-presentation', () => ({
  captureAndroidNotesAccess: () => () => true,
  androidDomainCanWrite: () => true,
}))
vi.mock('@/app/stores/use-auth-store', async () => {
  const { create } = await import('zustand')
  return { useAuthStore: create(() => ({ canWrite: () => true })) }
})
vi.mock('@/app/stores/use-sync-store', async () => {
  const { create } = await import('zustand')
  return { useSyncStore: create(() => ({ isOnline: true })) }
})
vi.mock('@/app/stores/use-etebase-store', async () => {
  const { create } = await import('zustand')
  const later = () => new Promise((resolve) => setTimeout(resolve, 5))
  const store = create(() => ({
    account: {}, accountFingerprint: 'account-a', isInitialized: true, restoreBlocked: false,
    domainLoadState: { notes: 'loaded' },
    collections: { notes: [] as { uid: string }[] },
    unavailableCollections: [] as { uid: string }[],
    reconcileCollections: async () => {
      shared.listings += 1
      await later()
      if (shared.failListing) throw new Error('listing failed')
      store.setState({ collections: { notes: [...shared.serverNotebooks] } })
    },
    createCollection: async (...args: unknown[]) => {
      shared.createArgs.push(args)
      await (shared.createGate ?? later())
      shared.creates += 1
      const notebook = { uid: `notebook-${shared.creates}` }
      shared.serverNotebooks.push(notebook)
      store.setState({ collections: { notes: [...store.getState().collections.notes, notebook] } })
      return notebook.uid
    },
  }))
  return { useEtebaseStore: store }
})

// One exclusive lock per name, granted in request order, as navigator.locks does.
function fakeLocks() {
  const tails = new Map<string, Promise<unknown>>()
  return {
    request: vi.fn((name: string, work: () => Promise<unknown>) => {
      const run = (tails.get(name) ?? Promise.resolve()).then(() => work())
      tails.set(name, run.catch(() => undefined))
      return run
    }),
  }
}

async function openTab() {
  vi.resetModules()
  const { ensureFirstNotebook } = await import('@/app/lib/first-notebook')
  // The tab opened Notes after a listing with no notebook.
  const { useEtebaseStore } = await import('@/app/stores/use-etebase-store')
  useEtebaseStore.setState({ collections: { notes: [] } } as never)
  return ensureFirstNotebook
}

beforeEach(() => {
  Object.assign(shared, { android: false, serverNotebooks: [], creates: 0, createArgs: [], listings: 0, failListing: false, createGate: null })
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: true })
  Object.defineProperty(navigator, 'locks', { configurable: true, value: fakeLocks() })
})

afterEach(() => {
  Reflect.deleteProperty(navigator, 'locks')
})

describe('the first notebook in two tabs of one browser', () => {
  it.each([false, true])('creates none while a collection cannot be opened, as it may be the notebook (Android %s)', async (android) => {
    shared.android = android
    const ensureFirstNotebook = await openTab()
    const { useEtebaseStore } = await import('@/app/stores/use-etebase-store')
    useEtebaseStore.setState({ unavailableCollections: [{ uid: 'unknown' }] } as never)
    expect(await ensureFirstNotebook('account-a', false, 'Notes')).toBe('list-failed')
    expect(shared.creates).toBe(0)
    useEtebaseStore.setState({ unavailableCollections: [] } as never)
    expect(await ensureFirstNotebook('account-a', true, 'Notes')).toBe('ready')
    expect(shared.creates).toBe(1)
  })

  it('creates one notebook when two tabs open Notes at the same moment', async () => {
    const [first, second] = [await openTab(), await openTab()]
    const results = await Promise.all([
      first('account-a', false, 'Personal Notes'),
      second('account-a', false, 'Personal Notes'),
    ])
    expect(results).toEqual(['ready', 'ready'])
    expect(shared.creates).toBe(1)
    expect(shared.serverNotebooks).toHaveLength(1)
  })

  it('creates nothing when another tab already made the notebook after this tab listed none', async () => {
    shared.serverNotebooks.push({ uid: 'made-in-another-tab' })
    const ensure = await openTab()
    await expect(ensure('account-a', false, 'Personal Notes')).resolves.toBe('ready')
    expect(shared.creates).toBe(0)
  })

  it('lists nothing for the new account when the tab switches accounts while it waits for the lock', async () => {
    const first = await openTab()
    const second = await openTab()
    // The tabs share the mocked store; each has its own account epoch, as each page does.
    const { bumpAccountEpoch: switchSecondTab } = await import('@/app/lib/account-epoch')
    const results = Promise.all([
      first('account-a', false, 'Personal Notes'),
      second('account-a', false, 'Personal Notes'),
    ])
    // The second tab is queued behind the first one's lock when its account changes.
    switchSecondTab()
    await expect(results).resolves.toEqual(['ready', 'unavailable'])
    expect(shared.listings).toBe(1)
    expect(shared.creates).toBe(1)
  })

  it('does not hand a session that signed in again the attempt of the one that signed out', async () => {
    const ensure = await openTab()
    const { bumpAccountEpoch } = await import('@/app/lib/account-epoch')
    const before = ensure('account-a', false, 'Personal Notes')
    await new Promise((resolve) => setTimeout(resolve, 0))
    // The old session's listing is still out.
    expect(shared.listings).toBe(1)
    bumpAccountEpoch()
    const after = ensure('account-a', false, 'Personal Notes')
    await expect(Promise.all([before, after])).resolves.toEqual(['unavailable', 'ready'])
    expect(shared.creates).toBe(1)
  })

  it('sends no second create when a session signs in again while a create is still out, without Web Locks', async () => {
    Reflect.deleteProperty(navigator, 'locks')
    let commit!: () => void
    shared.createGate = new Promise<void>((resolve) => { commit = resolve })
    const ensure = await openTab()
    const { bumpAccountEpoch } = await import('@/app/lib/account-epoch')
    const before = ensure('account-a', false, 'Personal Notes')
    await vi.waitFor(() => expect(shared.createArgs).toHaveLength(1))
    bumpAccountEpoch()
    const after = ensure('account-a', true, 'Personal Notes')
    // Long enough for a second listing and create, were they sent.
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(shared.createArgs).toHaveLength(1)
    commit()
    await expect(Promise.all([before, after])).resolves.toEqual(['unavailable', 'ready'])
    expect(shared.creates).toBe(1)
  })

  it('keeps the newer attempt on record when the older one settles after it began', async () => {
    Reflect.deleteProperty(navigator, 'locks')
    let commit!: () => void
    shared.createGate = new Promise<void>((resolve) => { commit = resolve })
    const ensure = await openTab()
    const { bumpAccountEpoch } = await import('@/app/lib/account-epoch')
    const before = ensure('account-a', false, 'Personal Notes')
    bumpAccountEpoch()
    const after = ensure('account-a', false, 'Personal Notes')
    // The older attempt has settled and the newer one's create is out.
    await vi.waitFor(() => expect(shared.createArgs).toHaveLength(1))
    const again = ensure('account-a', true, 'Personal Notes')
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(shared.createArgs).toHaveLength(1)
    commit()
    await expect(Promise.all([before, after, again])).resolves.toEqual(['unavailable', 'ready', 'ready'])
  })

  it('keeps the Android app on the attempt already out when the account signs in again', async () => {
    shared.android = true
    let commit!: () => void
    shared.createGate = new Promise<void>((resolve) => { commit = resolve })
    const ensure = await openTab()
    const { bumpAccountEpoch } = await import('@/app/lib/account-epoch')
    const before = ensure('account-a', false, 'Personal Notes')
    await vi.waitFor(() => expect(shared.createArgs).toHaveLength(1))
    bumpAccountEpoch()
    const after = ensure('account-a', true, 'Personal Notes')
    commit()
    await expect(Promise.all([before, after])).resolves.toEqual(['unavailable', 'failed'])
    expect(shared.listings).toBe(0)
  })

  it('creates nothing when the fresh listing fails, and says the listing failed', async () => {
    shared.failListing = true
    const ensure = await openTab()
    await expect(ensure('account-a', false, 'Personal Notes')).resolves.toBe('list-failed')
    expect(shared.creates).toBe(0)
  })

  it('keeps the Android app on its path: no lock and no extra listing before the first create', async () => {
    shared.android = true
    const ensure = await openTab()
    await expect(ensure('account-a', false, 'Personal Notes')).resolves.toBe('ready')
    expect(shared.creates).toBe(1)
    expect(shared.listings).toBe(0)
    // The store's own error toast stays there, as before.
    expect(shared.createArgs).toEqual([['notes', 'Personal Notes', '#f59e0b']])
    expect((navigator as Navigator & { locks: ReturnType<typeof fakeLocks> }).locks.request).not.toHaveBeenCalled()
  })
})
