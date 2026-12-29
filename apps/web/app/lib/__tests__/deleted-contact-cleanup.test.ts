import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { bumpAccountEpoch, getAccountEpoch } from '@/app/lib/account-epoch'
import { _resetDeletedContactCleanupForTests, cleanUpDeletedContacts } from '@/app/lib/deleted-contact-cleanup'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'

const core = vi.hoisted(() => ({
  listCollections: vi.fn(),
  purgeDeletedItems: vi.fn(),
}))
const warn = vi.hoisted(() => vi.fn())
vi.mock('@silentsuite/core', async (importOriginal) => ({ ...await importOriginal<typeof import('@silentsuite/core')>(), ...core }))
vi.mock('@/app/lib/logger', () => ({ logger: { log: vi.fn(), warn, error: vi.fn() } }))

const DAY = 24 * 60 * 60 * 1000
const book = (uid: string, over: { type?: string; untyped?: boolean; accessLevel?: number; isDeleted?: boolean } = {}) => ({
  uid,
  isDeleted: over.isDeleted ?? false,
  accessLevel: over.accessLevel ?? 1,
  getCollectionType: () => over.type ?? 'etebase.vcard',
  encryptedCollection: { serialize: () => ({ collectionType: over.untyped ? null : new Uint8Array([1]) }) },
})
const account = { id: 'account', serverUrl: 'https://server.silentsuite.io/' }
const builds = vi.hoisted(() => ({ isSelfHosted: false, isAndroidBundle: false, isDesktopBundle: false, isIOSStore: false }))
vi.mock('@/app/lib/self-hosted', () => builds)
vi.mock('@/app/lib/android-bundle', () => builds)
vi.mock('@/app/lib/desktop-bundle', () => builds)
vi.mock('@/app/lib/ios-store', () => builds)
const run = () => cleanUpDeletedContacts(getAccountEpoch())
const cleaned = () => core.purgeDeletedItems.mock.calls.map(([, collection]) => collection.uid)

beforeEach(() => {
  vi.stubGlobal('location', { origin: 'https://app.silentsuite.io' })
  vi.useFakeTimers({ toFake: ['Date'] })
  _resetDeletedContactCleanupForTests()
  core.listCollections.mockReset().mockResolvedValue([book('contacts')])
  core.purgeDeletedItems.mockReset().mockResolvedValue('done')
  warn.mockReset()
  useEtebaseStore.setState({ account } as never)
  useAuthStore.setState({ canWrite: () => true })
})
afterEach(() => {
  vi.restoreAllMocks()
  account.serverUrl = 'https://server.silentsuite.io/'
  vi.unstubAllGlobals()
  vi.useRealTimers()
  useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
  useAuthStore.setState(useAuthStore.getInitialState(), true)
})

describe('cleaning up deleted contacts', () => {
  it.each(['isAndroidBundle', 'isDesktopBundle', 'isIOSStore', 'isSelfHosted'] as const)('skips %s builds', async flag => {
    builds[flag] = true
    try {
      await run()
      expect(core.listCollections).not.toHaveBeenCalled()
    } finally { builds[flag] = false }
  })

  it('skips other web origins', async () => {
    vi.stubGlobal('location', { origin: 'https://preview.example.org' })
    await run()
    expect(core.listCollections).not.toHaveBeenCalled()
  })

  it.each(['', 'https://server.silentsuite.io.example.org', 'https://server.silentsuite.io/other', 'http://server.silentsuite.io'])('skips other account endpoints %s', async serverUrl => {
    useEtebaseStore.setState({ account: { ...account, serverUrl } } as never)
    await run()
    expect(core.listCollections).not.toHaveBeenCalled()
  })

  it('cleans only address books this account owns', async () => {
    core.listCollections.mockResolvedValue([
      book('mine'),
      book('shared-with-write-access', { accessLevel: 2 }),
      book('shared-read-only', { accessLevel: 0 }),
      book('untyped', { untyped: true }),
      book('notes', { type: 'etebase.md.note' }),
      book('calendar', { type: 'etebase.vevent' }),
      book('deleted', { isDeleted: true }),
      book('second'),
    ])

    await run()

    expect(core.listCollections).toHaveBeenCalledExactlyOnceWith(account, 'etebase.vcard')
    expect(cleaned()).toEqual(['mine', 'second'])
  })

  it('runs once, then again only after a day', async () => {
    await run()
    await run()
    expect(core.listCollections).toHaveBeenCalledTimes(1)

    vi.setSystemTime(Date.now() + DAY - 1)
    await run()
    expect(core.listCollections).toHaveBeenCalledTimes(1)

    vi.setSystemTime(Date.now() + 1)
    await run()
    expect(core.listCollections).toHaveBeenCalledTimes(2)
  })

  it('never runs twice at the same time', async () => {
    let finish!: () => void
    core.purgeDeletedItems.mockReturnValueOnce(new Promise((resolve) => { finish = () => resolve('done') }))
    const first = run()
    await vi.waitFor(() => expect(core.purgeDeletedItems).toHaveBeenCalledTimes(1))

    vi.setSystemTime(Date.now() + 2 * DAY)
    await run()
    expect(core.listCollections).toHaveBeenCalledTimes(1)

    finish()
    await first
    await run()
    expect(core.listCollections).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['offline', () => vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)],
    ['hidden', () => vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')],
    ['read-only', () => useAuthStore.setState({ canWrite: () => false })],
    ['signed out', () => useEtebaseStore.setState({ account: null } as never)],
  ])('waits while %s, without using up the run', async (_label, arrange) => {
    arrange()
    await run()
    expect(core.listCollections).not.toHaveBeenCalled()

    vi.restoreAllMocks()
    core.listCollections.mockResolvedValue([book('contacts')])
    useAuthStore.setState({ canWrite: () => true })
    useEtebaseStore.setState({ account } as never)
    await run()
    expect(core.listCollections).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['offline', () => vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)],
    ['hidden', () => vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')],
    ['read-only', () => useAuthStore.setState({ canWrite: () => false })],
    ['account endpoint changed', () => { account.serverUrl = 'https://example.org' }],
    ['account detached', () => useEtebaseStore.setState({ account: null } as never)],
  ])('stops before the next request if the session becomes %s', async (_label, change) => {
    const write = vi.fn()
    core.purgeDeletedItems.mockImplementationOnce(async (_account, _book, beforeDispatch: () => void) => {
      beforeDispatch()
      change()
      beforeDispatch()
      write()
    })
    await run()
    expect(core.purgeDeletedItems).toHaveBeenCalledOnce()
    expect(write).not.toHaveBeenCalled()
  })

  it('does not ask again when the server has no cleanup', async () => {
    core.listCollections.mockResolvedValue([book('old-server'), book('contacts')])
    core.purgeDeletedItems.mockResolvedValueOnce('unsupported')
    await run()
    expect(cleaned()).toEqual(['old-server', 'contacts'])
    expect(warn).not.toHaveBeenCalled()

    vi.setSystemTime(Date.now() + DAY)
    await run()
    expect(cleaned()).toEqual(['old-server', 'contacts', 'contacts'])
  })

  it('ends quietly at a failed request and names no address book', async () => {
    core.listCollections.mockResolvedValue([book('first-book'), book('second-book')])
    core.purgeDeletedItems.mockRejectedValueOnce(new Error('request for first-book failed'))

    await expect(run()).resolves.toBeUndefined()

    expect(cleaned()).toEqual(['first-book'])
    expect(warn).toHaveBeenCalledOnce()
    expect(JSON.stringify(warn.mock.calls)).not.toContain('first-book')
  })

  it('stops at an account change, before and during the requests', async () => {
    const epoch = getAccountEpoch()
    core.listCollections.mockResolvedValue([book('first'), book('second')])
    core.purgeDeletedItems.mockImplementation(async (_account, _book, beforeDispatch: () => void) => {
      beforeDispatch()
      bumpAccountEpoch()
      beforeDispatch()
      return 'done'
    })
    await cleanUpDeletedContacts(epoch)
    expect(cleaned()).toEqual(['first'])
    expect(warn).not.toHaveBeenCalled()

    // The old account's provider no longer starts one; the new account does not wait a day.
    await cleanUpDeletedContacts(epoch)
    expect(core.listCollections).toHaveBeenCalledTimes(1)
    core.purgeDeletedItems.mockResolvedValue('done')
    await run()
    expect(core.listCollections).toHaveBeenCalledTimes(2)
  })
})
