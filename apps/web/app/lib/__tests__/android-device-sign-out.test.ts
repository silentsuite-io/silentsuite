import { beforeEach, describe, expect, it, vi } from 'vitest'

const request = vi.fn()
const close = vi.fn()
let bridge = true
let current = true
vi.mock('@/app/lib/android-bundle', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/app/lib/android-bundle')>(), isAndroidBundle: true,
}))
vi.mock('@/app/lib/android-settings-channel', () => ({
  connectAndroidSettings: () => (bridge ? { request, close } : null),
}))
const readLocalOnlyChanges = vi.fn()
vi.mock('@/app/lib/local-only-changes', () => ({
  isSignOutAccountCurrent: () => current,
  captureSignOutAccount: () => ({ accountEpoch: 1, accountFingerprint: 'fp' }),
  readLocalOnlyChanges: (...args: unknown[]) => readLocalOnlyChanges(...args),
}))
let account: { authToken?: unknown } | null = { authToken: 'web-token' }
vi.mock('@/app/stores/use-etebase-store', () => ({ useEtebaseStore: { getState: () => ({ account }) } }))
const settleNoteTextForCount = vi.fn()
const replayOfflineQueue = vi.fn()
vi.mock('@/app/stores/use-note-store', () => ({ settleNoteTextForCount: () => settleNoteTextForCount() }))
vi.mock('@/app/stores/use-sync-store', () => ({ useSyncStore: { getState: () => ({ replayOfflineQueue }) } }))

import { deviceSignOutCount, reviewDeviceSignOut, syncBeforeSignOut, watchDeviceSignOutSync } from '@/app/lib/android-device-sign-out'
import { installOwnServer, ownServerNative } from '@/app/lib/__tests__/own-server-native'

describe('Android device sign-out review', () => {
  beforeEach(() => {
    bridge = true
    current = true
    account = { authToken: 'web-token' }
    request.mockReset().mockResolvedValue(null)
    close.mockReset()
    readLocalOnlyChanges.mockReset()
    settleNoteTextForCount.mockReset().mockResolvedValue(undefined)
    replayOfflineQueue.mockReset().mockResolvedValue(undefined)
  })

  const owner = { accountEpoch: 1, accountFingerprint: 'fp' }

  it('only reads an aggregate before confirmation and treats either unreadable side as unknown', async () => {
    readLocalOnlyChanges.mockResolvedValue({ count: 2 })
    request.mockResolvedValueOnce({ count: 3 }).mockResolvedValueOnce({ count: null }).mockResolvedValueOnce({ count: 0 })
    await expect(deviceSignOutCount(owner)).resolves.toBe(5)
    await expect(deviceSignOutCount(owner)).resolves.toBeNull()
    readLocalOnlyChanges.mockResolvedValue(null)
    await expect(deviceSignOutCount(owner)).resolves.toBeNull()
    expect(request.mock.calls.map(([command]) => command)).toEqual(
      Array(3).fill({ operation: 'readSignOutCount', args: {} }))
  })

  it('never sends a token or opens a native question after cancel or account replacement during recount', async () => {
    readLocalOnlyChanges.mockResolvedValue({ count: 0 })
    await expect(reviewDeviceSignOut(owner, () => false)).resolves.toBe('failed')
    const pending = reviewDeviceSignOut(owner)
    current = false
    await expect(pending).resolves.toBe('failed')
    expect(request).not.toHaveBeenCalled()
  })

  it('syncs both stores from the web review without opening native confirmation', async () => {
    await syncBeforeSignOut(owner, true)
    expect(request.mock.calls.map(([command]) => command.operation)).toEqual(['syncAll', 'awaitDeviceSync'])
    expect(settleNoteTextForCount).toHaveBeenCalledOnce()
    expect(replayOfflineQueue).toHaveBeenCalledOnce()
  })

  it('still settles the web draft when Android refuses sync', async () => {
    request.mockRejectedValueOnce(new Error('unavailable'))
    await expect(syncBeforeSignOut(owner, true)).rejects.toThrow('Sync incomplete')
    expect(replayOfflineQueue).toHaveBeenCalledOnce()
  })

  it('sends the page count and its own token, and closes the client', async () => {
    readLocalOnlyChanges.mockResolvedValue({ count: 3, keys: new Set() })
    await expect(reviewDeviceSignOut()).resolves.toBe('opened')
    expect(request).toHaveBeenCalledWith({ operation: 'reviewDeviceSignOut', args: { webCount: 3, webToken: 'web-token' } })
    expect(close).toHaveBeenCalled()
  })

  it('sends -1, never 0, when the count is missing or fails', async () => {
    readLocalOnlyChanges.mockResolvedValueOnce(null)
    await reviewDeviceSignOut()
    readLocalOnlyChanges.mockRejectedValueOnce(new Error('blocked'))
    await reviewDeviceSignOut()
    readLocalOnlyChanges.mockResolvedValueOnce({ count: Number.NaN, keys: new Set() })
    await reviewDeviceSignOut()
    for (const call of request.mock.calls) expect(call[0].args.webCount).toBe(-1)
  })

  it('leaves out a missing or oversized token', async () => {
    readLocalOnlyChanges.mockResolvedValue({ count: 0, keys: new Set() })
    account = null
    await reviewDeviceSignOut()
    account = { authToken: 'x'.repeat(513) }
    await reviewDeviceSignOut()
    for (const call of request.mock.calls) expect(call[0].args).toEqual({ webCount: 0 })
  })

  it('on the user\'s own server asks Android with the unsent changes, and never removes anything itself', async () => {
    installOwnServer(ownServerNative({}))
    try {
      readLocalOnlyChanges.mockResolvedValue({ count: 2, keys: new Set() })
      await expect(reviewDeviceSignOut()).resolves.toBe('opened')
      expect(request).toHaveBeenCalledWith({ operation: 'reviewDeviceSignOut', args: { webCount: 2 } })
      bridge = false
      await expect(reviewDeviceSignOut()).resolves.toBe('failed')
    } finally {
      installOwnServer(null)
    }
  })

  it('reports unavailable without the bridge and failed when Android refuses', async () => {
    bridge = false
    await expect(reviewDeviceSignOut()).resolves.toBe('unavailable')
    bridge = true
    readLocalOnlyChanges.mockResolvedValue({ count: 0, keys: new Set() })
    request.mockRejectedValueOnce(new Error('unavailable'))
    await expect(reviewDeviceSignOut()).resolves.toBe('failed')
  })

  it('syncs, waits for Android, then asks again with a fresh count on devicesignoutsync', async () => {
    readLocalOnlyChanges.mockResolvedValue({ count: 0, keys: new Set() })
    const reopen = vi.fn()
    const stop = watchDeviceSignOutSync(reopen)
    window.dispatchEvent(new Event('devicesignoutsync'))
    await vi.waitFor(() => expect(reopen).toHaveBeenCalledWith(owner))
    expect(settleNoteTextForCount).toHaveBeenCalled()
    expect(replayOfflineQueue).toHaveBeenCalled()
    expect(request.mock.calls.map((call) => call[0].operation)).toEqual(['awaitDeviceSync'])
    stop()
    window.dispatchEvent(new Event('devicesignoutsync'))
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(reopen).toHaveBeenCalledOnce()
  })
})
