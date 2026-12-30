import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { haptic } from '../haptics'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'

describe('haptic on the website', () => {
  const vibrate = vi.fn(() => true)
  beforeEach(() => {
    vibrate.mockClear()
    vi.stubGlobal('navigator', { ...navigator, vibrate })
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false })))
  })
  afterEach(() => { vi.unstubAllGlobals(); usePreferencesStore.setState({ hapticFeedback: null }) })

  it('stays off until the person turns the switch on', () => {
    usePreferencesStore.setState({ hapticFeedback: null })
    haptic('tap')
    expect(vibrate).not.toHaveBeenCalled()
    usePreferencesStore.setState({ hapticFeedback: false })
    haptic('tap')
    expect(vibrate).not.toHaveBeenCalled()
  })

  it('gives one cue per deliberate action with no throttle swallowing the next', () => {
    usePreferencesStore.setState({ hapticFeedback: true })
    haptic('success'); haptic('error'); haptic('selection'); haptic('longPress')
    expect(vibrate.mock.calls).toEqual([[[12, 45, 18]], [[35, 60, 35, 60, 35]], [8], [30]])
  })

  it('lets an explicit switch-on win over reduced motion and never breaks the action', () => {
    usePreferencesStore.setState({ hapticFeedback: true })
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true })))
    haptic('tap'); expect(vibrate).toHaveBeenCalledTimes(1)
    vibrate.mockClear()
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false })))
    vibrate.mockImplementationOnce(() => { throw new Error('refused') })
    expect(() => haptic('tap')).not.toThrow()
  })
})

describe('haptic in the Android app', () => {
  it.each([true, false])('uses phone and both overrides with reduced motion (phone %s)', async (phoneEnabled) => {
    vi.resetModules()
    const request = vi.fn(async () => ({ phoneEnabled }))
    const connect = vi.fn(() => ({ request, close: vi.fn() }))
    let epoch = 1
    vi.doMock('@/app/lib/android-bundle', () => ({ isAndroidBundle: true }))
    vi.doMock('@/app/lib/android-settings-channel', () => ({ connectAndroidSettings: connect }))
    vi.doMock('@/app/lib/account-epoch', () => ({ getAccountEpoch: () => epoch }))
    const { haptic: androidHaptic, readPhoneHapticFeedback } = await import('../haptics')
    const { usePreferencesStore: store } = await import('@/app/stores/use-preferences-store')
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true })))
    await expect(readPhoneHapticFeedback()).resolves.toBe(phoneEnabled)
    store.setState({ hapticFeedback: null }); androidHaptic('tap')
    store.setState({ hapticFeedback: true }); androidHaptic('tap')
    store.setState({ hapticFeedback: false }); androidHaptic('tap')
    expect(request.mock.calls.slice(1)).toEqual([
      [{ operation: 'performHaptic', args: { kind: 'tap', mode: 'phone' } }],
      [{ operation: 'performHaptic', args: { kind: 'tap', mode: 'on' } }],
    ])
    // After an account switch the cached client is stale; the next cue
    // reconnects instead of being lost to the old epoch.
    const connectsBefore = connect.mock.calls.length
    epoch = 2
    store.setState({ hapticFeedback: true }); androidHaptic('tap')
    expect(connect.mock.calls.length).toBe(connectsBefore + 1)
    expect(request.mock.calls.at(-1)).toEqual([{ operation: 'performHaptic', args: { kind: 'tap', mode: 'on' } }])
    vi.doUnmock('@/app/lib/android-bundle'); vi.doUnmock('@/app/lib/android-settings-channel')
    vi.doUnmock('@/app/lib/account-epoch'); vi.resetModules()
  })
})
