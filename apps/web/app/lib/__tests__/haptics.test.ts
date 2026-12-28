import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { haptic, resetHapticThrottleForTests } from '../haptics'

describe('haptic', () => {
  const vibrate = vi.fn(() => true)

  beforeEach(() => {
    resetHapticThrottleForTests()
    vibrate.mockClear()
    vi.stubGlobal('navigator', { ...navigator, vibrate })
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false })))
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('gives each meaning its own pattern', () => {
    haptic('selection')
    expect(vibrate).toHaveBeenLastCalledWith(8)
    resetHapticThrottleForTests()
    haptic('tap')
    expect(vibrate).toHaveBeenLastCalledWith(14)
    resetHapticThrottleForTests()
    haptic('success')
    expect(vibrate).toHaveBeenLastCalledWith([12, 45, 18])
    resetHapticThrottleForTests()
    haptic('warning')
    expect(vibrate).toHaveBeenLastCalledWith([28, 55, 28])
    resetHapticThrottleForTests()
    haptic('error')
    expect(vibrate).toHaveBeenLastCalledWith([35, 60, 35, 60, 35])
    resetHapticThrottleForTests()
    haptic('longPress')
    expect(vibrate).toHaveBeenLastCalledWith(30)
  })

  it('throttles bursts so feedback never stacks into a buzz', () => {
    haptic('success')
    haptic('error')
    haptic('selection')
    expect(vibrate).toHaveBeenCalledTimes(1)
  })

  it('stays silent under a reduced-motion preference', () => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true })))
    haptic('success')
    expect(vibrate).not.toHaveBeenCalled()
  })

  it('is a no-op where the Vibration API is missing', () => {
    vi.stubGlobal('navigator', {})
    expect(() => haptic('tap')).not.toThrow()
  })

  it('never lets a refusing browser break the action', () => {
    vibrate.mockImplementationOnce(() => {
      throw new Error('refused')
    })
    expect(() => haptic('tap')).not.toThrow()
  })
})
