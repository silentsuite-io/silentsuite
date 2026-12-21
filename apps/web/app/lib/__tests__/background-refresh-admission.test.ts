import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

/**
 * Android Background refresh admission (B1, B9): the run's verify-only offline admission against the
 * real secure store. A refused run must leave the copy exactly as it was: the generation marker,
 * the opt-in, the key and the copy database. The open app repairs or discards such a copy as today.
 */
vi.mock('../android-bundle', async (original) => ({ ...await original<object>(), isAndroidBundle: true }))

import * as core from '@silentsuite/core'
import { useAuthStore } from '../../stores/use-auth-store'
import { useEtebaseStore } from '../../stores/use-etebase-store'
import { establishLogoutGeneration } from '../account-epoch'
import { publishAndroidOfflineBinding } from '../android-presentation'
import { ETEBASE_SERVER_URL } from '../config'
import { ensureFingerprint } from '../data-cache'
import { admitOfflineCopy } from '../offline-admission'
import { OFFLINE_GENERATION, offlineDatabase, offlineGeneration } from '../offline-generation'
import { resumeOfflineCopy } from '../offline-resume'
import { REPLICA_KEY, secureClear, secureGet, secureRemove, secureSet } from '../secure-storage'
import { setSessionScope } from '../session-scope'

const owner = 'synthetic-owner'
const identity = { id: 21, username: 'test@synthetic.invalid', loginVersion: 4 }
const account = { user: { username: identity.username }, serverUrl: ETEBASE_SERVER_URL, authToken: 'synthetic' }
const user = { id: owner, email: identity.username, planId: 'pro', isAdmin: false, onboardedAt: null, rememberDevice: true }

beforeEach(async () => {
  localStorage.clear()
  sessionStorage.clear()
  await secureClear()
  setSessionScope('device', owner)
  establishLogoutGeneration(null)
  await ensureFingerprint('fingerprint')
  vi.spyOn(core, 'restoreSession').mockResolvedValue(account as any)
  vi.spyOn(core, 'getAccountFingerprint').mockReturnValue('fingerprint')
  useEtebaseStore.setState({ account: account as any, accountFingerprint: 'fingerprint' })
  useAuthStore.setState({ user, isAuthenticated: true, isLoading: false })
  localStorage.setItem('silentsuite-android-account', identity.username)
  await secureSet('etebase_session', 'saved', { persist: true, owner, identity })
  localStorage.setItem('silentsuite-hosted-validation-remembered', JSON.stringify({ userId: owner, validatedAt: Date.now(), rememberDevice: true }))
  publishAndroidOfflineBinding('installation-a', () => useEtebaseStore.getState().accountFingerprint)
})

afterEach(() => { vi.restoreAllMocks() })

async function copyDatabase(generation: string) {
  const names = (await indexedDB.databases()).map(db => db.name)
  return names.includes(offlineDatabase(generation))
}

async function optedIn() {
  const access = (await admitOfflineCopy(true))!
  expect(access).toBeTruthy()
  // A copy database exists for the generation, as the open app's first listing leaves it.
  await new Promise<void>(resolve => {
    const request = indexedDB.open(offlineDatabase(access.generation))
    request.onupgradeneeded = () => request.result.createObjectStore('snapshots')
    request.onsuccess = () => { request.result.close(); resolve() }
  })
  return access.generation
}

async function state() {
  return {
    marker: offlineGeneration(),
    optIn: JSON.stringify(await secureGet('replica-opt-in-v1' as never) ?? null),
    key: await secureGet(REPLICA_KEY),
    names: Object.keys(localStorage).sort(),
  }
}

it('admits a matching copy without changing anything', async () => {
  const generation = await optedIn()
  const before = await state()
  const resumed = await resumeOfflineCopy(account as any, () => true, false, true)
  expect(resumed?.generation).toBe(generation)
  expect(await state()).toEqual(before)
})

it.each(['recovered profile', 'missing key', 'rebuild marker', 'deleting marker'])(
  'refuses a %s unchanged: marker, opt-in, key and copy database stay', async mode => {
    const generation = await optedIn()
    if (mode === 'recovered profile') publishAndroidOfflineBinding('installation-b', () => useEtebaseStore.getState().accountFingerprint)
    if (mode === 'missing key') await secureRemove(REPLICA_KEY)
    if (mode === 'rebuild marker') localStorage.setItem(OFFLINE_GENERATION, 'rebuild:' + generation)
    if (mode === 'deleting marker') localStorage.setItem(OFFLINE_GENERATION, 'deleting:' + generation)
    const before = await state()
    expect(before.optIn).toContain(generation)
    expect(await resumeOfflineCopy(account as any, () => true, false, true)).toBeUndefined()
    expect(await state()).toEqual(before)
    expect(await copyDatabase(generation)).toBe(true)
    // The same admission in the open app still repairs or discards it as today.
    if (mode === 'recovered profile' || mode === 'missing key') {
      expect(await admitOfflineCopy()).toBeNull()
      expect(offlineGeneration()).not.toBe(before.marker)
    }
  })
