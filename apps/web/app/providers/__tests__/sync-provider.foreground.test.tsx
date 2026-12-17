import { render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SyncEngine, SyncPageDeferred } from '@silentsuite/core'
import { bumpAccountEpoch, getAccountEpoch } from '@/app/lib/account-epoch'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { runPollRecovery, useSyncStore } from '@/app/stores/use-sync-store'
import { SyncProvider } from '../sync-provider'

const connected = vi.hoisted(() => vi.fn())
vi.mock('@/app/stores/connected-calendars', () => ({ refreshConnectedCalendars: connected }))
vi.mock('@/app/stores/use-preferences-sync-store', () => ({
  usePreferencesSyncStore: { getState: () => ({ initialize: async () => {}, loadFromRemote: async () => {} }) },
}))
vi.mock('@/app/stores/use-label-suggestions-store', () => ({
  useLabelSuggestionsStore: { getState: () => ({ initialize: async () => {}, seedFromVisibleItems: vi.fn() }) },
}))
vi.mock('@/app/lib/offline-queue', () => ({
  getPendingCount: async () => 0, getFailedCount: async () => 0, getHeldCount: async () => 0,
  onCountChange: () => () => {},
}))

describe('foreground calendar sync', () => {
  const page = { data: [], done: true, stoken: 'first' }
  const list = vi.fn(async () => page)
  const reconcile = vi.fn(async () => {})
  const replay = vi.fn(async () => 0)
  let engine: SyncEngine
  let unmount: () => void

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    reconcile.mockReset().mockResolvedValue(undefined)
    replay.mockReset().mockResolvedValue(0)
    list.mockReset().mockResolvedValue(page)
    const account = { getCollectionManager: () => ({
      fetch: async () => ({ uid: 'calendar' }), getItemManager: () => ({ list }),
    }) }
    engine = new SyncEngine({ serverUrl: 'https://example.test' }, undefined, {
      owns: () => true, begin: () => async () => {},
    })
    engine.trackCollection('etebase.vevent', 'calendar')
    await engine.start(account as unknown as Parameters<SyncEngine['start']>[0])
    useEtebaseStore.setState({
      account, accountFingerprint: 'test', isInitialized: true, syncEngine: engine,
      initialize: async () => {}, reconcileCollections: reconcile,
    })
    useSyncStore.setState({ replayOfflineQueue: replay })
    unmount = render(<SyncProvider><div /></SyncProvider>).unmount
    await waitFor(() => expect(connected).toHaveBeenCalledOnce())
    expect(engine.getStoken('calendar')).toBe('first')
    vi.clearAllMocks()
  })

  afterEach(() => {
    unmount()
    engine.stop()
    useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
    useSyncStore.setState(useSyncStore.getInitialState(), true)
    vi.useRealTimers()
    vi.clearAllMocks()
  })

  function foreground() {
    document.dispatchEvent(new Event('visibilitychange'))
    window.dispatchEvent(new Event('focus'))
  }

  it('skips fresh returns and coalesces stale returns into one incremental read', async () => {
    vi.setSystemTime(Date.now() + 29_999)
    foreground()
    await waitFor(() => expect(connected).toHaveBeenCalledOnce())
    expect(reconcile).not.toHaveBeenCalled()
    vi.setSystemTime(Date.now() + 1)
    list.mockResolvedValueOnce({ ...page, stoken: 'new' })
    foreground()
    await waitFor(() => expect(engine.getStoken('calendar')).toBe('new'))
    expect(reconcile).toHaveBeenCalledOnce()
    expect(list).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ stoken: 'first' }))
    expect(connected).toHaveBeenCalledTimes(2)
  })

  it.each(['success', 'failure', 'logout', 'unmount', 'pause', 'offline'])(
    'waits for the pre-return read and rechecks eligibility after %s', async outcome => {
      vi.setSystemTime(Date.now() + 31_000)
      let finish!: () => void
      list.mockImplementationOnce(() => new Promise((resolve, reject) => {
        finish = () => outcome === 'failure' ? reject(new Error('offline')) : resolve(page)
      }))
      const old = engine.syncNow()
      await waitFor(() => expect(list).toHaveBeenCalledOnce())
      foreground()
      await vi.dynamicImportSettled()
      expect(reconcile).not.toHaveBeenCalled()
      if (outcome === 'logout') bumpAccountEpoch()
      if (outcome === 'unmount') unmount()
      if (outcome === 'pause') engine.pause()
      if (outcome === 'offline') useSyncStore.getState().setOnline(false)
      finish()
      await old
      if (outcome === 'failure') foreground()
      await vi.dynamicImportSettled()
      if (outcome === 'success') {
        await waitFor(() => expect(list).toHaveBeenCalledTimes(2))
        expect(reconcile).toHaveBeenCalledOnce()
      } else {
        expect(reconcile).not.toHaveBeenCalled()
        expect(list).toHaveBeenCalledOnce()
      }
    },
  )

  it('does not repeat a scheduled read completed during foreground discovery', async () => {
    vi.setSystemTime(Date.now() + 31_000)
    reconcile.mockImplementationOnce(async () => { await engine.syncOnReturn() })
    foreground()
    await waitFor(() => expect(list).toHaveBeenCalledOnce())
    await vi.dynamicImportSettled()
    expect(reconcile).toHaveBeenCalledOnce()
    expect(list).toHaveBeenCalledOnce()
  })

  it('does not duplicate a reconnect that has already started reconciliation', async () => {
    vi.setSystemTime(Date.now() + 31_000)
    let finish!: () => void
    reconcile.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    window.dispatchEvent(new Event('online'))
    await waitFor(() => expect(reconcile).toHaveBeenCalledOnce())
    foreground()
    await vi.dynamicImportSettled()
    finish()
    await waitFor(() => expect(list).toHaveBeenCalledOnce())
    expect(connected).toHaveBeenCalledOnce()
  })

  it('replays only after discovery permits it and before reading deltas', async () => {
    vi.setSystemTime(Date.now() + 31_000)
    useEtebaseStore.setState({ offlineReplayBlocked: true })
    reconcile.mockImplementationOnce(async () => { useEtebaseStore.setState({ offlineReplayBlocked: false }) })
    window.dispatchEvent(new Event('focus'))
    await waitFor(() => expect(list).toHaveBeenCalledOnce())
    expect(reconcile).toHaveBeenCalledBefore(replay)
    expect(replay).toHaveBeenCalledBefore(list)
  })

  it('does not retry discovery on every focus after a failure', async () => {
    vi.setSystemTime(Date.now() + 31_000)
    reconcile.mockRejectedValueOnce(new Error('offline'))
    foreground()
    await waitFor(() => expect(useSyncStore.getState().syncStatus).toBe('error'))
    foreground()
    await vi.dynamicImportSettled()
    expect(reconcile).toHaveBeenCalledOnce()
    expect(list).not.toHaveBeenCalled()
  })

  it('does not mark a deferred foreground read as fresh', async () => {
    const previous = useSyncStore.getState().lastSyncedAt
    vi.setSystemTime(Date.now() + 31_000)
    list.mockRejectedValueOnce(new SyncPageDeferred())
    foreground()
    await waitFor(() => expect(list).toHaveBeenCalledOnce())
    await vi.dynamicImportSettled()
    expect(useSyncStore.getState().lastSyncedAt).toEqual(previous)
  })

  it('respects backoff if a poll fails while waiting for recovery', async () => {
    vi.setSystemTime(Date.now() + 31_000)
    let finish!: () => void
    runPollRecovery(getAccountEpoch(), () => new Promise(resolve => { finish = resolve }))
    foreground()
    await vi.dynamicImportSettled()
    list.mockRejectedValueOnce(new Error('offline'))
    await engine.syncNow()
    finish()
    await vi.dynamicImportSettled()
    expect(reconcile).not.toHaveBeenCalled()
    expect(list).toHaveBeenCalledOnce()
  })

  it('does not interrupt startup replay on a stale mounted account', async () => {
    unmount()
    vi.setSystemTime(Date.now() + 31_000)
    let finish!: () => void
    replay.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(0) }))
    unmount = render(<SyncProvider><div /></SyncProvider>).unmount
    await waitFor(() => expect(replay).toHaveBeenCalledOnce())
    foreground()
    await vi.dynamicImportSettled()
    finish()
    expect(reconcile).not.toHaveBeenCalled()
  })

  it('skips an import pause even if polling resumes before the next microtask', async () => {
    vi.setSystemTime(Date.now() + 31_000)
    engine.pause()
    foreground()
    engine.resume()
    await vi.dynamicImportSettled()
    expect(reconcile).not.toHaveBeenCalled()
  })

  it('lets reconnect replay finish before a single refresh', async () => {
    vi.setSystemTime(Date.now() + 31_000)
    let finish!: () => void
    replay.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(1) }))
    window.dispatchEvent(new Event('offline'))
    window.dispatchEvent(new Event('online'))
    window.dispatchEvent(new Event('offline'))
    window.dispatchEvent(new Event('online'))
    expect(useSyncStore.getState().isOnline).toBe(true)
    foreground()
    await vi.dynamicImportSettled()
    expect(reconcile).not.toHaveBeenCalled()
    finish()
    await waitFor(() => expect(list).toHaveBeenCalledOnce())
    expect(reconcile).toHaveBeenCalledOnce()
    expect(connected).toHaveBeenCalledOnce()
  })
})
