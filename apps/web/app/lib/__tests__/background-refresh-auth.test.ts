import 'fake-indexeddb/auto'
import { beforeEach, expect, it } from 'vitest'

/**
 * Android Background refresh, B9: the document's local auth restore (the real
 * `restoreBackgroundRefreshAuth`, not a stand-in) refuses an expired or unreadable remembered
 * marker and leaves sign-in storage exactly as it found it: the marker stays, the reminder key
 * stays, nothing else is cleared. The open app handles the expiry as today.
 */
import { reminderDeadline, restoreBackgroundRefreshAuth, useAuthStore } from '../../stores/use-auth-store'
import { REMINDER_KEY, secureClear } from '../secure-storage'

const MARKER = 'silentsuite-hosted-validation-remembered'
const owner = 'synthetic-owner'
const DAY = 24 * 60 * 60 * 1000

function secureStore(write?: (store: IDBObjectStore) => void): Promise<string> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('silentsuite-secure')
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      const tx = open.result.transaction('keyval', write ? 'readwrite' : 'readonly')
      const store = tx.objectStore('keyval')
      write?.(store)
      const keys = store.getAllKeys()
      const values = store.getAll()
      tx.oncomplete = () => { open.result.close(); resolve(JSON.stringify([keys.result, values.result])) }
    }
  })
}

const storage = () => JSON.stringify([{ ...localStorage }, { ...sessionStorage }])

beforeEach(async () => {
  localStorage.clear()
  sessionStorage.clear()
  await secureClear()
  useAuthStore.setState({ user: null, isAuthenticated: false })
  await secureStore(store => store.put({ v: 1, generation: 'reminders', owner, server: 'https://synthetic.invalid' }, REMINDER_KEY))
})

it.each([
  ['expired', JSON.stringify({ userId: owner, validatedAt: Date.now() - 400 * DAY, rememberDevice: true })],
  ['malformed', '{not json'],
])('refuses a remembered marker that is %s and changes no sign-in storage', async (_mode, raw) => {
  localStorage.setItem(MARKER, raw)
  localStorage.setItem('silentsuite-hosted-validation-initialized', 'true')
  const before = [storage(), await secureStore()]
  expect(restoreBackgroundRefreshAuth()).toBe(false)
  // The admission's deadline check reads the same marker during a run.
  expect(reminderDeadline(owner)).toBeNull()
  await new Promise(resolve => setTimeout(resolve, 50))
  expect([storage(), await secureStore()]).toEqual(before)
  expect(useAuthStore.getState().isAuthenticated).toBe(false)
})

it('restores a current remembered marker locally', () => {
  localStorage.setItem(MARKER, JSON.stringify({ userId: owner, validatedAt: Date.now(), rememberDevice: true }))
  const before = storage()
  expect(restoreBackgroundRefreshAuth()).toBe(true)
  expect(useAuthStore.getState()).toMatchObject({ isAuthenticated: true, user: { id: owner }, subscriptionStatus: 'billing_unavailable' })
  expect(storage()).toBe(before)
})
