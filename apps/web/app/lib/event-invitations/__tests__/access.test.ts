import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const env = vi.hoisted(() => ({ hosted: true, android: false, ios: false }))

vi.mock('@/app/hooks/use-trial-countdown', () => ({ isHostedBillingAccount: () => env.hosted }))
vi.mock('@/app/lib/android-bundle', () => ({ get isAndroidBundle() { return env.android } }))
vi.mock('@/app/lib/ios-store', () => ({ get isIOSStore() { return env.ios } }))
vi.mock('@/app/stores/use-auth-store', () => ({ useAuthStore: () => null }))

import { invitationAccess, readEventInvitationExperiment, writeEventInvitationExperiment } from '../access'

beforeEach(() => {
  Object.assign(env, { hosted: true, android: false, ios: false })
  localStorage.clear()
})
afterEach(() => localStorage.clear())

describe('Settings › Experimental switch', () => {
  it('is off by default and per browser', () => {
    expect(readEventInvitationExperiment()).toBe(false)
    writeEventInvitationExperiment(true)
    expect(readEventInvitationExperiment()).toBe(true)
    writeEventInvitationExperiment(false)
    expect(localStorage.length).toBe(0)
  })
})

describe('who may do what', () => {
  it('shows nothing while the switch is off', () => {
    expect(invitationAccess(false, 'premium')).toEqual({ kind: 'off' })
  })

  it('gives hosted Premium both ways to send', () => {
    expect(invitationAccess(true, 'premium')).toEqual({ kind: 'on', hosted: true, device: true })
  })

  it('gives hosted Free a Premium tag and no way to send', () => {
    expect(invitationAccess(true, 'free')).toEqual({ kind: 'premium' })
  })

  it.each([null, undefined])('offers nothing to a hosted account not known to be Premium (%s)', (plan) => {
    expect(invitationAccess(true, plan)).toEqual({ kind: 'off' })
  })

  it('gives self-hosted and custom servers only their own email app', () => {
    env.hosted = false
    expect(invitationAccess(true, null)).toEqual({ kind: 'on', hosted: false, device: true })
    // A Free flag from elsewhere never turns a self-hosted account into a Premium prompt.
    expect(invitationAccess(true, 'free')).toEqual({ kind: 'on', hosted: false, device: true })
  })

  it('hides "Use my email app" in the Android app', () => {
    env.android = true
    expect(invitationAccess(true, 'premium')).toEqual({ kind: 'on', hosted: true, device: false })
    env.hosted = false
    expect(invitationAccess(true, null)).toEqual({ kind: 'off' })
  })
})
