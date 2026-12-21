import { beforeEach, describe, expect, it, vi } from 'vitest'

const request = vi.fn()
const close = vi.fn()
let bridge = true
vi.mock('@/app/lib/android-settings-channel', () => ({
  connectAndroidSettings: () => (bridge ? { request, close } : null),
}))
const readLocalOnlyChanges = vi.fn()
vi.mock('@/app/lib/local-only-changes', () => ({
  captureSignOutAccount: () => ({ accountEpoch: 1, accountFingerprint: 'fp' }),
  readLocalOnlyChanges: (...args: unknown[]) => readLocalOnlyChanges(...args),
}))
let account: { authToken?: unknown } | null = { authToken: 'web-token' }
vi.mock('@/app/stores/use-etebase-store', () => ({ useEtebaseStore: { getState: () => ({ account }) } }))
const settleNoteTextForCount = vi.fn()
const replayOfflineQueue = vi.fn()
vi.mock('@/app/stores/use-note-store', () => ({ settleNoteTextForCount: () => settleNoteTextForCount() }))
vi.mock('@/app/stores/use-sync-store', () => ({ useSyncStore: { getState: () => ({ replayOfflineQueue }) } }))

import { reviewDeviceSignOut, watchDeviceSignOutSync } from '@/app/lib/android-device-sign-out'

describe('Android device sign-out review', () => {
  beforeEach(() => {
    bridge = true
    account = { authToken: 'web-token' }
    request.mockReset().mockResolvedValue(null)
    close.mockReset()
    readLocalOnlyChanges.mockReset()
    settleNoteTextForCount.mockReset().mockResolvedValue(undefined)
    replayOfflineQueue.mockReset().mockResolvedValue(undefined)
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
    const stop = watchDeviceSignOutSync()
    window.dispatchEvent(new Event('devicesignoutsync'))
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2))
    expect(settleNoteTextForCount).toHaveBeenCalled()
    expect(replayOfflineQueue).toHaveBeenCalled()
    expect(request.mock.calls.map((call) => call[0].operation)).toEqual(['awaitDeviceSync', 'reviewDeviceSignOut'])
    stop()
    window.dispatchEvent(new Event('devicesignoutsync'))
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(request).toHaveBeenCalledTimes(2)
  })
})
