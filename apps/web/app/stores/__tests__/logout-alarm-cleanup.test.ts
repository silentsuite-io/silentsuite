// Logout must remove the reminders that the service worker keeps in its own
// IndexedDB database (`silentsuite-alarms`). Uses the real auth-store logout()
// and the real public/notification-worker.js, loaded into a minimal service
// worker global that shares the same fake-indexeddb origin. All data is synthetic.
import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/app/stores/use-toast-store', () => ({ showErrorToast: vi.fn(), clearToasts: vi.fn() }))

import { useAuthStore } from '../use-auth-store'
import { useEtebaseStore } from '../use-etebase-store'
import { secureClear, secureRemove, secureRemoveIfEqual, secureGet, secureSet } from '@/app/lib/secure-storage'
import { clearAll as clearCache, getMeta, putMeta } from '@/app/lib/data-cache'

import { ETEBASE_SERVER_URL } from '@/app/lib/config'
import { sendReminderSchedule } from '@/app/lib/reminder-schedule'
import { setSessionScope } from '@/app/lib/session-scope'

const fetchMock = vi.fn()
const realFetch = globalThis.fetch
vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input)
  return url.includes('/auth/') || url.endsWith('/subscription') ? fetchMock(input, init) : realFetch(input, init)
})
vi.stubGlobal('BroadcastChannel', undefined)

type Alarm = { id: string; triggerAt: number; expires?: number; locale?: string; snoozeMinutes?: number; snoozeUntil?: number; fired?: boolean }
type Listener = (event: any) => void

/** Load the real worker script into a fake ServiceWorkerGlobalScope. */
function loadWorker(timers: { setTimeout?: unknown; clearTimeout?: unknown; maxActions?: number } = {}, factory = indexedDB) {
  const listeners: Record<string, Listener> = {}
  // Notifications currently on screen, as getNotifications() returns them.
  const shown: { title: string; close: () => void }[] = []
  const showNotification = vi.fn(async (title: string, _options?: unknown) => {
    const notification = { title, close: () => { shown.splice(shown.indexOf(notification), 1) } }
    shown.push(notification)
  })
  const getNotifications = vi.fn(async () => [...shown])
  const self = {
    addEventListener: (type: string, fn: Listener) => { listeners[type] = fn },
    registration: { showNotification, getNotifications },
    clients: { matchAll: async () => [], openWindow: async () => null },
    Notification: { maxActions: timers.maxActions ?? 2 },
  }
  const src = readFileSync(path.resolve(__dirname, '../../../public/notification-worker.js'), 'utf8')
  // setInterval is stubbed so the 30 s fallback loop does not keep the test alive.
  new Function('self', 'indexedDB', 'setInterval', 'setTimeout', 'clearTimeout', src)(
    self, factory, () => 0, timers.setTimeout ?? setTimeout, timers.clearTimeout ?? clearTimeout,
  )
  return { listeners, showNotification, getNotifications, shown }
}

function withAlarmStore<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('silentsuite-alarms', 2)
    req.onupgradeneeded = () => { req.result.createObjectStore('alarms', { keyPath: 'id' }) }
    req.onsuccess = () => {
      const db = req.result
      const tx = db.transaction('alarms', mode)
      const result = run(tx.objectStore('alarms'))
      tx.oncomplete = () => { db.close(); resolve(result ? result.result : undefined) }
      tx.onerror = () => { db.close(); reject(tx.error) }
    }
    req.onerror = () => reject(req.error)
  })
}

const readAlarmDb = async () => (await withAlarmStore<Alarm[]>('readonly', store => store.getAll())) ?? []

async function waitFor(check: () => Promise<boolean>) {
  for (let i = 0; i < 50; i++) {
    if (await check()) return
    await new Promise(r => setTimeout(r, 10))
  }
  throw new Error('timed out')
}

async function scheduleOne(worker: ReturnType<typeof loadWorker>, triggerAt: number, extra: object = {}) {
  const row = { id: crypto.randomUUID(), triggerAt, ...extra }
  worker.listeners.message!({ data: { type: 'SCHEDULE_ALARMS_V2', alarms: [row] } })
  await waitFor(async () => (await readAlarmDb()).some(a => a.id === row.id))
  return row
}

async function clickSnooze(worker: ReturnType<typeof loadWorker>, action: string, alarmId: string) {
  let done: Promise<unknown> = Promise.resolve()
  worker.listeners.notificationclick!({
    action,
    notification: { data: { alarmId }, close: () => {} },
    waitUntil: (p: Promise<unknown>) => { done = p },
  })
  await done
}

async function runPeriodicCheck(worker: ReturnType<typeof loadWorker>) {
  let done: Promise<unknown> = Promise.resolve()
  worker.listeners.periodicsync!({ tag: 'check-alarms', waitUntil: (p: Promise<unknown>) => { done = p } })
  await done
}

const originalCaches = Object.getOwnPropertyDescriptor(globalThis, 'caches')

function seededCaches() {
  const names = new Set(['cross-origin', 'apis', 'cross-origin-other', 'workbox-precache'])
  return { names, delete: vi.fn(async (name: string) => names.delete(name)), has: async (name: string) => names.has(name) }
}

const FP_A = 'synthetic-fingerprint-A'
const userA = { id: 'synthetic-user-A', email: 'a@synthetic.invalid', planId: 'pro', isAdmin: false, onboardedAt: null }

describe('logout clears service-worker reminders', () => {
  beforeEach(async () => {
    fetchMock.mockReset()
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }))
    localStorage.clear()
    sessionStorage.clear()
    await clearCache()
    await secureClear()
    await withAlarmStore('readwrite', store => { store.clear() })
    useAuthStore.setState({ user: userA, isAuthenticated: true, isLoading: false, error: null })
    useEtebaseStore.setState({ accountFingerprint: FP_A, syncEngine: null })
    await secureSet('etebase_session', 'SYNTHETIC-SESSION-A', { persist: true })
    await putMeta({ accountFingerprint: FP_A, cacheSchemaVersion: 1, lastInvalidatedAt: null })
  })

  afterEach(() => {
    vi.useRealTimers()
    Reflect.deleteProperty(navigator, 'serviceWorker')
    if (originalCaches) Object.defineProperty(globalThis, 'caches', originalCaches)
    else Reflect.deleteProperty(globalThis, 'caches')
  })

  it('removes stored reminder records on logout', async () => {
    const worker = loadWorker()
    await scheduleOne(worker, Date.now() + 60 * 60 * 1000)

    await useAuthStore.getState().logout()

    // The rest of the local cleanup ran too.
    expect(useAuthStore.getState().user).toBeNull()
    expect(await secureGet('etebase_session', { storedOnly: true })).toBeNull()
    expect(await getMeta()).toBeFalsy()
    expect(await readAlarmDb()).toEqual([])
  })

  it('does not show the signed-out account\'s reminder when it comes due', async () => {
    const worker = loadWorker()
    const now = Date.now()
    await scheduleOne(worker, now + 60_000)

    await useAuthStore.getState().logout()

    vi.useFakeTimers({ toFake: ['Date'], now: now + 90_000 })
    await runPeriodicCheck(worker)
    expect(worker.showNotification).not.toHaveBeenCalled()
  })

  it('tells the controlling service worker to drop its reminders', async () => {
    const worker = loadWorker()
    const postMessage = vi.fn((data: unknown) => worker.listeners.message!({ data }))
    const controller = { postMessage }
    // The controller is also the registration's active worker; it is told once.
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: {
      controller,
      getRegistrations: async () => [{ active: controller, waiting: null, installing: null }],
    } })
    await scheduleOne(worker, Date.now() + 60 * 60 * 1000)

    await useAuthStore.getState().logout()

    expect(postMessage).toHaveBeenCalledTimes(1)
    expect(postMessage).toHaveBeenCalledWith({ type: 'CLEAR_ALARMS' })
    expect(await readAlarmDb()).toEqual([])
  })

  it('tells a registered worker to drop a pending snooze when the page is not controlled', async () => {
    const worker = loadWorker()
    const postMessage = vi.fn((data: unknown) => worker.listeners.message!({ data }))
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: {
      controller: null,
      getRegistrations: async () => [{ active: { postMessage }, waiting: null, installing: null }],
    } })
    const row = await scheduleOne(worker, Date.now())
    await clickSnooze(worker, 'snooze-60', row.id)
    expect((await readAlarmDb())[0]?.snoozeUntil).toBeGreaterThan(Date.now() + 59 * 60 * 1000)

    await useAuthStore.getState().logout()

    expect(postMessage).toHaveBeenCalledWith({ type: 'CLEAR_ALARMS' })
    expect(await readAlarmDb()).toEqual([])
    expect(worker.showNotification).not.toHaveBeenCalled()
  })

  it('logout does not wait for a service worker when none is registered', async () => {
    const ready = new Promise<never>(() => {})
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: {
      controller: null,
      ready,
      getRegistrations: async () => [],
    } })

    await useAuthStore.getState().logout()

    expect(useAuthStore.getState().user).toBeNull()
  })

  it('real logout deletes only the legacy response caches', async () => {
    const storage = seededCaches()
    Object.defineProperty(globalThis, 'caches', { configurable: true, value: storage })
    await useAuthStore.getState().logout()
    expect([...storage.names]).toEqual(['cross-origin-other', 'workbox-precache'])
    expect(storage.delete).toHaveBeenCalledWith('cross-origin')
    expect(storage.delete).toHaveBeenCalledWith('apis')
  })

  it('worker drops all reminders on CLEAR_ALARMS', async () => {
    const worker = loadWorker()
    await scheduleOne(worker, Date.now() + 60 * 60 * 1000)

    worker.listeners.message!({ data: { type: 'CLEAR_ALARMS' } })
    await waitFor(async () => (await readAlarmDb()).length === 0)
  })

  it('keeps replacement reminders when sign-out notification cleanup is delayed', async () => {
    const worker = loadWorker()
    let release!: (notifications: typeof worker.shown) => void
    worker.getNotifications.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
    let cleared: Promise<unknown> | undefined
    worker.listeners.message!({ data: { type: 'CLEAR_ALARMS' }, waitUntil: (done: Promise<unknown>) => { cleared = done } })
    const row = await scheduleOne(worker, Date.now() + 60_000)
    release([])
    if (cleared) await cleared
    else await vi.waitFor(async () => expect(await readAlarmDb()).toEqual([]))
    expect(await readAlarmDb()).toEqual([row])
  })

  it('leaves interrupted delivery retryable and serializes overlapping checks', async () => {
    const worker = loadWorker()
    const row = await scheduleOne(worker, Date.now() - 1000)
    worker.showNotification.mockRejectedValueOnce(new Error('interrupted'))
    await runPeriodicCheck(worker)
    expect(await readAlarmDb()).toEqual([row])

    const restarted = loadWorker()
    await Promise.all([runPeriodicCheck(restarted), runPeriodicCheck(restarted)])
    expect(restarted.showNotification).toHaveBeenCalledTimes(1)
    expect(await readAlarmDb()).toEqual([{ ...row, fired: true }])
  })

  it('keeps a snooze selected while delivery is finishing', async () => {
    const worker = loadWorker()
    const row = await scheduleOne(worker, Date.now() - 1000)
    worker.showNotification.mockImplementationOnce(() => clickSnooze(worker, 'snooze-10', row.id))
    await runPeriodicCheck(worker)
    expect((await readAlarmDb())[0]?.snoozeUntil).toBeGreaterThan(Date.now())
  })

  it('a check already running when CLEAR_ALARMS arrives stops before the next reminder', async () => {
    const worker = loadWorker()
    const now = Date.now()
    worker.listeners.message!({ data: { type: 'SCHEDULE_ALARMS_V2', alarms: [
      { id: crypto.randomUUID(), triggerAt: now - 1000 },
      { id: crypto.randomUUID(), triggerAt: now - 1000 },
    ] } })
    await waitFor(async () => (await readAlarmDb()).length === 2)

    // Hold the first notification open while the clear happens.
    let releaseFirst!: () => void
    worker.showNotification.mockImplementationOnce(() => new Promise<void>(r => { releaseFirst = r }))
    let done: Promise<unknown> = Promise.resolve()
    worker.listeners.periodicsync!({ tag: 'check-alarms', waitUntil: (p: Promise<unknown>) => { done = p } })
    await waitFor(async () => worker.showNotification.mock.calls.length === 1)

    worker.listeners.message!({ data: { type: 'CLEAR_ALARMS' } })
    await waitFor(async () => (await readAlarmDb()).length === 0)
    releaseFirst()
    await done

    expect(worker.showNotification).toHaveBeenCalledTimes(1)
  })

  it('CLEAR_ALARMS cancels a pending snooze', async () => {
    const worker = loadWorker()
    const now = Date.now()
    const row = await scheduleOne(worker, now)
    await clickSnooze(worker, 'snooze-60', row.id)
    expect((await readAlarmDb())[0]?.snoozeUntil).toBeGreaterThan(now + 59 * 60 * 1000)

    worker.listeners.message!({ data: { type: 'CLEAR_ALARMS' } })
    await waitFor(async () => (await readAlarmDb()).length === 0)
    vi.useFakeTimers({ toFake: ['Date'], now: now + 61 * 60 * 1000 })
    await runPeriodicCheck(worker)

    expect(worker.showNotification).not.toHaveBeenCalled()
  })

  it('CLEAR_ALARMS closes reminders still on screen', async () => {
    const worker = loadWorker()
    await worker.showNotification('Synthetic: on screen')
    expect(worker.shown).toHaveLength(1)

    worker.listeners.message!({ data: { type: 'CLEAR_ALARMS' } })
    await waitFor(async () => worker.shown.length === 0)

    expect(worker.shown).toHaveLength(0)
  })

  it.each([
    ['snooze-5', 5],
    ['snooze-10', 10],
    ['snooze-60', 60],
    ['snooze', 5],
  ])('%s re-notifies at exactly %i minutes, once, after a worker restart', async (action, minutes) => {
    const worker = loadWorker()
    // An instant just before a DST transition: elapsed time, not wall-clock
    // arithmetic, decides the re-notification in every timezone.
    const now = Date.parse('2026-03-08T06:55:00.000Z')
    vi.useFakeTimers({ toFake: ['Date'], now })
    const row = await scheduleOne(worker, now, { locale: 'en', snoozeMinutes: minutes })
    worker.listeners.notificationclick!({
      action,
      notification: { data: { alarmId: row.id }, close: () => {} },
      waitUntil: () => {},
    })
    await waitFor(async () => (await readAlarmDb())[0]?.snoozeUntil === now + minutes * 60 * 1000)
    expect((await readAlarmDb())[0]?.snoozeUntil).toBe(now + minutes * 60 * 1000)
    worker.listeners.message!({ data: { type: 'CLEAR_ALARMS' } })
    await waitFor(async () => (await readAlarmDb()).length === 0)
    // Restore the snoozed row to simulate the persisted state seen by a restarted worker.
    await withAlarmStore('readwrite', store => store.put({ ...row, fired: true, snoozeUntil: now + minutes * 60 * 1000 }))

    // A fresh worker over the same IndexedDB is a worker restart.
    const restarted = loadWorker()
    vi.setSystemTime(now + minutes * 60 * 1000 - 1)
    await runPeriodicCheck(restarted)
    expect(restarted.showNotification).not.toHaveBeenCalled()

    vi.setSystemTime(now + minutes * 60 * 1000)
    await runPeriodicCheck(restarted)
    expect(restarted.showNotification).toHaveBeenCalledTimes(1)
    expect(restarted.showNotification.mock.calls[0]?.[0]).toBe('Calendar reminder')
    expect((restarted.showNotification.mock.calls[0]?.[1] as NotificationOptions).actions).toEqual([
      { action: `snooze-${minutes}`, title: minutes === 60 ? 'Snooze 1 hour' : `Snooze ${minutes} min` },
      { action: 'dismiss', title: 'Dismiss' },
    ])

    // Duplicate checks at and after the due instant do not re-notify.
    await runPeriodicCheck(restarted)
    vi.setSystemTime(now + minutes * 60 * 1000 + 60 * 1000)
    await runPeriodicCheck(restarted)
    expect(restarted.showNotification).toHaveBeenCalledTimes(1)
  })

  it('keeps Dismiss with the existing two-action flow', async () => {
    const worker = loadWorker()
    await scheduleOne(worker, Date.now() - 1000)
    await runPeriodicCheck(worker)
    expect((worker.showNotification.mock.calls[0]?.[1] as NotificationOptions).actions).toEqual([
      { action: 'snooze-5', title: 'Snooze 5 min' },
      { action: 'dismiss', title: 'Dismiss' },
    ])
    expect(worker.showNotification.mock.calls[0]?.[1]).toMatchObject({
      icon: '/icon-192.png', badge: '/notification-badge.svg',
      renotify: true, requireInteraction: true, lang: 'en',
    })
    expect((worker.showNotification.mock.calls[0]?.[1] as NotificationOptions).body).toMatch(/^Reminder · /)
  })

  it('recovers a reminder missed while the browser was closed, within the hour', async () => {
    const worker = loadWorker()
    await scheduleOne(worker, Date.now() - 30 * 60 * 1000)
    await runPeriodicCheck(worker)
    expect(worker.showNotification).toHaveBeenCalledTimes(1)
  })

  it('a schedule refresh does not cancel a chosen snooze', async () => {
    const worker = loadWorker()
    const now = Date.now()
    const row = await scheduleOne(worker, now)
    await clickSnooze(worker, 'snooze-10', row.id)
    const snoozeUntil = (await readAlarmDb())[0]?.snoozeUntil

    worker.listeners.message!({ data: { type: 'SCHEDULE_ALARMS_V2', alarms: [row] } })
    await waitFor(async () => (await readAlarmDb())[0]?.snoozeUntil === snoozeUntil)
    expect((await readAlarmDb())[0]).toMatchObject({ id: row.id, snoozeUntil, fired: true })
  })

  it('rejects an unknown snooze action and an unknown locale', async () => {
    const worker = loadWorker()
    const row = await scheduleOne(worker, Date.now())
    await clickSnooze(worker, 'snooze-999', row.id)
    expect((await readAlarmDb())[0]?.snoozeUntil).toBeUndefined()

    worker.listeners.message!({ data: { type: 'SCHEDULE_ALARMS_V2', alarms: [
      { id: crypto.randomUUID(), triggerAt: Date.now(), locale: 'xx' },
    ] } })
    await new Promise(r => setTimeout(r, 50))
    expect((await readAlarmDb()).map(a => a.id)).toEqual([row.id])
  })

  it('still stores and fires reminders while signed in', async () => {
    const worker = loadWorker()
    await scheduleOne(worker, Date.now() - 1000)

    await runPeriodicCheck(worker)
    expect(worker.showNotification).toHaveBeenCalledTimes(1)
    expect(worker.showNotification.mock.calls[0]?.[0]).toBe('Calendar reminder')
    await runPeriodicCheck(worker)
    expect(worker.showNotification).toHaveBeenCalledTimes(1)
  })
})

describe('closed-tab reminders', () => {
  const identity = { id: 21, username: 'test@synthetic.invalid', loginVersion: 4 }
  const account = { serverUrl: ETEBASE_SERVER_URL, authToken: 'synthetic' }
  const owner = userA.id
  const marker = 'silentsuite-hosted-validation-remembered'
  const title = 'Synthetic private appointment'
  const saved = 'synthetic-session'
  const keyName = 'reminder-key-v1'

  beforeEach(async () => {
    localStorage.clear()
    sessionStorage.clear()
    await secureClear()
    await withAlarmStore('readwrite', store => { store.clear() })
    const core = await import('@silentsuite/core')
    vi.spyOn(core, 'restoreSession').mockResolvedValue(account as any)
    useEtebaseStore.setState({ account, accountFingerprint: FP_A })
    useAuthStore.setState({ user: { ...userA, rememberDevice: true }, isAuthenticated: true, isLoading: false })
    await secureSet('etebase_session', saved, { persist: true, owner, identity })
    localStorage.setItem(marker, JSON.stringify({ userId: owner, validatedAt: Date.now(), rememberDevice: true }))
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  async function send(worker = loadWorker()) {
    let write: Promise<void> | undefined
    const postMessage = vi.fn(data => {
      worker.listeners.message!({ data, waitUntil: (p: Promise<void>) => { write = p } })
    })
    await sendReminderSchedule({ postMessage } as any, [
      { id: crypto.randomUUID(), title, triggerAt: Date.now() - 1000 },
    ], () => true)
    expect(write).toBeDefined()
    await write
    expect(JSON.stringify(postMessage.mock.calls)).not.toContain(title)
    return worker
  }

  it('opens the sealed title after worker restart, including snooze by handle only', async () => {
    await send()
    const [row] = await readAlarmDb()
    expect(Object.keys(row!).sort()).toEqual(['ct', 'expires', 'generation', 'id', 'iv', 'locale', 'snoozeMinutes', 'triggerAt'])
    expect(await secureGet(keyName)).toMatchObject({ v: 1, key: { extractable: false } })
    const worker = loadWorker()
    await runPeriodicCheck(worker)
    expect(worker.showNotification.mock.calls[0]?.[0]).toBe(title)
    const options = worker.showNotification.mock.calls[0]![1] as NotificationOptions
    expect(JSON.stringify(options)).not.toContain(title)
    const now = Date.now()
    await clickSnooze(worker, 'snooze-60', options.data.alarmId)
    // The sealed row keeps its original trigger time, so the title still opens.
    expect((await readAlarmDb())[0]?.triggerAt).toBe(row!.triggerAt)
    vi.useFakeTimers({ toFake: ['Date'], now: now + 61 * 60 * 1000 })
    await runPeriodicCheck(worker)
    expect(worker.showNotification.mock.calls.map(([text]) => text)).toEqual([title, title])
  })

  it.each(['tab', null] as const)('sends only an opaque handle and time for scope %s', async scope => {
    setSessionScope(scope)
    const worker = await send()
    expect(Object.keys((await readAlarmDb())[0]!).sort()).toEqual(['id', 'locale', 'snoozeMinutes', 'triggerAt'])
    expect(await secureGet(keyName)).toBeNull()
    await runPeriodicCheck(worker)
    expect(worker.showNotification.mock.calls[0]?.[0]).toBe('Calendar reminder')
  })

  it.each([
    ['secureRemove', () => secureRemove('etebase_session')],
    ['conditional removal', () => secureRemoveIfEqual('etebase_session', saved)],
    ['secureClear', () => secureClear()],
    ['new login generation', () => secureSet('etebase_session', 'replacement', { persist: true, owner, identity: { ...identity, loginVersion: 5 } })],
    ['account switch', () => secureSet('etebase_session', 'replacement', { persist: true, owner: 'other', identity })],
    ['invalidation', async () => {
      localStorage.setItem('silentsuite-hosted-auth-invalidated', String(Date.now()))
      await useAuthStore.getState().restoreSession()
    }],
    ['marker expiry', async () => {
      localStorage.setItem(marker, JSON.stringify({ userId: owner, rememberDevice: true, validatedAt: 1 }))
      const { reminderDeadline } = await import('../use-auth-store')
      expect(reminderDeadline(owner)).toBeNull()
    }],
  ] as const)('revokes the key and deletes the schedule on %s', async (_, remove) => {
    const worker = await send()
    expect(await secureGet(keyName)).toBeTruthy()
    await remove()
    await waitFor(async () => (await readAlarmDb()).length === 0)
    expect(await secureGet(keyName)).toBeNull()
    await runPeriodicCheck(worker)
    expect(worker.showNotification).not.toHaveBeenCalled()
  })

  it('keeps the generation across renewal and a stale conditional delete', async () => {
    const worker = await send()
    await secureSet('etebase_session', 'renewed', { persist: true, owner, identity })
    await secureRemoveIfEqual('etebase_session', saved)
    await runPeriodicCheck(worker)
    expect(worker.showNotification.mock.calls[0]?.[0]).toBe(title)
  })

  it.each(['etebase_session_identity', keyName])('fails closed without %s', async key => {
    const worker = await send()
    await secureRemove(key)
    await runPeriodicCheck(worker)
    expect(worker.showNotification).not.toHaveBeenCalled()
    expect(await readAlarmDb()).toEqual([])
  })

  it('cannot transplant a sealed title to another alarm', async () => {
    const worker = await send()
    const [row] = await readAlarmDb()
    await withAlarmStore('readwrite', store => {
      store.clear()
      store.put({ ...row, id: crypto.randomUUID() })
    })
    await runPeriodicCheck(worker)
    expect(worker.showNotification.mock.calls[0]?.[0]).toBe('Calendar reminder')
  })

  it('expires the generation with no page open, even before the next trigger', async () => {
    const worker = await send()
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 8 * 86400000 })
    await runPeriodicCheck(worker)
    expect(await secureGet(keyName)).toBeNull()
    expect(await readAlarmDb()).toEqual([])
    expect(worker.showNotification).not.toHaveBeenCalled()
  })

  it('never displays a title after logout during decryption', async () => {
    const worker = await send()
    const decrypt = crypto.subtle.decrypt.bind(crypto.subtle)
    vi.spyOn(crypto.subtle, 'decrypt').mockImplementationOnce(async (...args) => {
      const plain = await decrypt(...args)
      await secureClear()
      return plain
    })
    await runPeriodicCheck(worker)
    expect(worker.showNotification).not.toHaveBeenCalled()
  })

  it('withdraws reminders when Billing confirms a tab-only session', async () => {
    await send()
    sessionStorage.setItem('silentsuite-hosted-validation-session', JSON.stringify({
      userId: owner, validatedAt: Date.now(), rememberDevice: false,
    }))
    fetchMock.mockResolvedValueOnce(Response.json({ ...userA, rememberDevice: false }))
    expect(await useAuthStore.getState().refreshSession()).toBe(true)
    await waitFor(async () => (await readAlarmDb()).length === 0)
    expect(await secureGet(keyName)).toBeNull()
  })

  it('rejects a modified deadline and never uses an expired title', async () => {
    const worker = await send()
    const [row] = await readAlarmDb()
    await withAlarmStore('readwrite', store => { store.put({ ...row, expires: row!.expires! - 1 }) })
    await runPeriodicCheck(worker)
    expect(worker.showNotification.mock.calls[0]?.[0]).toBe('Calendar reminder')
  })

  it('binds a self-hosted schedule to the verified session on the configured server', async () => {
    const serverUrl = 'https://own.example.test'
    const local = { ...account, serverUrl }
    localStorage.setItem('silentsuite-server-url', serverUrl)
    const core = await import('@silentsuite/core')
    vi.mocked(core.restoreSession).mockResolvedValue(local as any)
    useEtebaseStore.setState({ account: local })
    await secureSet('etebase_session', saved, { persist: true })
    const sync = await import('@/app/lib/sync-session-identity')
    const whoami = vi.spyOn(sync, 'fetchWhoami').mockResolvedValue(identity)
    const worker = await send()
    expect(whoami).toHaveBeenCalledTimes(1)
    await runPeriodicCheck(worker)
    expect(worker.showNotification.mock.calls[0]?.[0]).toBe(title)
  })

  it('never accepts a legacy schedule or snoozes from notification text', async () => {
    const worker = loadWorker()
    const waitUntil = vi.fn()
    worker.listeners.message!({ data: { type: 'SCHEDULE_ALARMS', alarms: [{ id: 'legacy', title }] }, waitUntil })
    worker.listeners.notificationclick!({ action: 'snooze', notification: { title, close() {} }, waitUntil })
    expect(waitUntil).not.toHaveBeenCalled()
    expect(await readAlarmDb()).toEqual([])
  })
})

describe('reminder storage migration', () => {
  function open(factory: IDBFactory, name: string, version: number, create?: (db: IDBDatabase) => void) {
    return new Promise<IDBDatabase>((resolve, reject) => {
      const request = factory.open(name, version)
      request.onupgradeneeded = () => create?.(request.result)
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
  }

  it('waits out a blocked upgrade and discards v1 before reading any alarms', async () => {
    const factory = new IDBFactory()
    const old = await open(factory, 'silentsuite-alarms', 1, db => {
      db.createObjectStore('alarms', { keyPath: 'id' }).put({ id: 'legacy', triggerAt: Date.now(), title: 'Private' })
    })
    const upgrading = new Promise<void>(resolve => { old.onversionchange = () => resolve() })
    const worker = loadWorker({}, factory)
    let migrated!: Promise<void>
    worker.listeners.activate!({ waitUntil: (p: Promise<void>) => { migrated = p } })
    await upgrading
    expect(worker.showNotification).not.toHaveBeenCalled()
    old.close()
    await migrated
    const db = await open(factory, 'silentsuite-alarms', 2)
    const count = db.transaction('alarms').objectStore('alarms').count()
    await new Promise(resolve => { count.onsuccess = resolve })
    expect(count.result).toBe(0)
    db.close()
    await expect(open(factory, 'silentsuite-alarms', 1)).rejects.toMatchObject({ name: 'VersionError' })
  })

  it.each([false, true])('never creates or upgrades secure storage (existing DB %s)', async exists => {
    const factory = new IDBFactory()
    if (exists) (await open(factory, 'silentsuite-secure', 1)).close()
    const worker = loadWorker({}, factory)
    let done!: Promise<void>
    worker.listeners.message!({ data: { type: 'SCHEDULE_ALARMS_V2', alarms: [{
      id: crypto.randomUUID(), generation: crypto.randomUUID(), triggerAt: Date.now(), expires: Date.now() + 60000,
      iv: new Uint8Array(12), ct: new ArrayBuffer(16),
    }] }, waitUntil: (p: Promise<void>) => { done = p } })
    await done
    expect((await factory.databases()).filter(db => db.name === 'silentsuite-secure')).toHaveLength(exists ? 1 : 0)
    if (exists) {
      const db = await open(factory, 'silentsuite-secure', 2)
      expect(db.objectStoreNames.length).toBe(0)
      db.close()
    }
  })

  it('uses a worker timer for 5 minute snooze and notifies open windows for 10 min and 1 hour snooze', async () => {
    const timers: Array<{ delay: number; fn: () => void }> = []
    const worker = loadWorker({
      setTimeout: (fn: () => void, delay: number) => {
        timers.push({ fn, delay })
        return timers.length
      },
      clearTimeout: () => {},
    })
    const clientPostMessage = vi.fn()
    const matchAll = vi.fn(async () => [{ url: '/calendar', postMessage: clientPostMessage, focus: vi.fn() }])
    const row5 = await scheduleOne(worker, Date.now() - 1000)
    await withAlarmStore('readwrite', store => store.put({ ...row5, fired: true }))

    let done5!: Promise<unknown>
    worker.listeners.notificationclick!({
      action: 'snooze-5',
      notification: { data: { alarmId: row5.id }, close: () => {} },
      waitUntil: (p: Promise<unknown>) => { done5 = p },
    })
    await waitFor(async () => timers.length === 1)
    expect(timers[0]!.delay).toBe(300000)
    expect((await readAlarmDb()).find(a => a.id === row5.id)?.snoozeUntil).toBeTypeOf('number')
    worker.listeners.message!({ data: { type: 'CLEAR_ALARMS' } })
    await done5

    // Re-load a fresh worker with window client stub for 10 min and 1 hour snoozes.
    const listeners: Record<string, Listener> = {}
    const src = readFileSync(path.resolve(__dirname, '../../../public/notification-worker.js'), 'utf8')
    const self2 = {
      addEventListener: (type: string, fn: Listener) => { listeners[type] = fn },
      registration: { showNotification: vi.fn(async () => {}), getNotifications: vi.fn(async () => []) },
      clients: { matchAll, openWindow: async () => null },
      Notification: { maxActions: 2 },
    }
    new Function('self', 'indexedDB', 'setInterval', 'setTimeout', 'clearTimeout', src)(
      self2, indexedDB, () => 0, setTimeout, clearTimeout,
    )
    const row60 = { id: crypto.randomUUID(), triggerAt: Date.now() - 1000, fired: true }
    await withAlarmStore('readwrite', store => store.put(row60))
    let done60!: Promise<unknown>
    listeners.notificationclick!({
      action: 'snooze-60',
      notification: { data: { alarmId: row60.id }, close: () => {} },
      waitUntil: (p: Promise<unknown>) => { done60 = p },
    })
    await done60
    expect(clientPostMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: 'ALARM_SNOOZED',
      alarmId: row60.id,
      snoozeUntil: expect.any(Number),
    }))
    expect((await readAlarmDb()).find(a => a.id === row60.id)?.snoozeUntil).toBeTypeOf('number')
  })

  it('preserves and displays a missed reminder within 1 hour when a reopened page sends a new schedule', async () => {
    const worker = loadWorker()
    const missed = { id: crypto.randomUUID(), triggerAt: Date.now() - 10 * 60000 }
    await withAlarmStore('readwrite', store => store.put(missed))

    const future = { id: crypto.randomUUID(), triggerAt: Date.now() + 3600000 }
    let scheduled!: Promise<unknown>
    worker.listeners.message!({
      data: { type: 'SCHEDULE_ALARMS_V2', alarms: [future] },
      waitUntil: (p: Promise<unknown>) => { scheduled = p },
    })
    await scheduled
    expect((await readAlarmDb()).some(a => a.id === missed.id)).toBe(true)
    expect((await readAlarmDb()).some(a => a.id === future.id)).toBe(true)
    await runPeriodicCheck(worker)
    await waitFor(async () => worker.showNotification.mock.calls.length === 1)
    const rows = await readAlarmDb()
    expect(rows.find(a => a.id === missed.id)?.fired).toBe(true)
    expect(rows.find(a => a.id === future.id)).toBeDefined()
  })

  it('marks reminder rows as fired on MARK_ALARM_FIRED, dismiss, and default open click', async () => {
    const worker = loadWorker()

    const shownRow = await scheduleOne(worker, Date.now() - 5000)
    let markDone!: Promise<unknown>
    worker.listeners.message!({
      data: { type: 'MARK_ALARM_FIRED', alarmId: shownRow.id },
      waitUntil: (p: Promise<unknown>) => { markDone = p },
    })
    await markDone
    expect((await readAlarmDb()).find(a => a.id === shownRow.id)?.fired).toBe(true)

    const dismissRow = await scheduleOne(worker, Date.now() - 5000)
    let dismissDone!: Promise<unknown>
    worker.listeners.notificationclick!({
      action: 'dismiss',
      notification: { data: { alarmId: dismissRow.id }, close: () => {} },
      waitUntil: (p: Promise<unknown>) => { dismissDone = p },
    })
    await dismissDone
    expect((await readAlarmDb()).find(a => a.id === dismissRow.id)?.fired).toBe(true)

    const openRow = await scheduleOne(worker, Date.now() - 5000)
    let openDone!: Promise<unknown>
    worker.listeners.notificationclick!({
      action: '',
      notification: { data: { alarmId: openRow.id }, close: () => {} },
      waitUntil: (p: Promise<unknown>) => { openDone = p },
    })
    await openDone
    expect((await readAlarmDb()).find(a => a.id === openRow.id)?.fired).toBe(true)

    await runPeriodicCheck(worker)
    expect(worker.showNotification).not.toHaveBeenCalled()
  })

  it('re-emits pending snoozes on SYNC_SNOOZES after page reload', async () => {
    const listeners: Record<string, Listener> = {}
    const clientPostMessage = vi.fn()
    const src = readFileSync(path.resolve(__dirname, '../../../public/notification-worker.js'), 'utf8')
    const self2 = {
      addEventListener: (type: string, fn: Listener) => { listeners[type] = fn },
      registration: { showNotification: vi.fn(async () => {}), getNotifications: vi.fn(async () => []) },
      clients: { matchAll: vi.fn(async () => [{ url: '/calendar', postMessage: clientPostMessage }]), openWindow: async () => null },
      Notification: { maxActions: 2 },
    }
    new Function('self', 'indexedDB', 'setInterval', 'setTimeout', 'clearTimeout', src)(
      self2, indexedDB, () => 0, setTimeout, clearTimeout,
    )
    const snoozeUntil = Date.now() + 10 * 60000
    const row = { id: crypto.randomUUID(), triggerAt: Date.now() - 60000, fired: true, snoozeUntil }
    await withAlarmStore('readwrite', store => store.put(row))

    let done!: Promise<unknown>
    listeners.message!({ data: { type: 'SYNC_SNOOZES' }, waitUntil: (p: Promise<unknown>) => { done = p } })
    await done
    expect(clientPostMessage).toHaveBeenCalledWith({
      type: 'ALARM_SNOOZED',
      alarmId: row.id,
      snoozeUntil,
    })
  })

  it('does not duplicate a notification already shown by the open page', async () => {
    const worker = loadWorker()
    const row = await scheduleOne(worker, Date.now() - 5000)
    worker.shown.push({ title: 'Shown by page', tag: row.id, close: () => {} } as any)
    await runPeriodicCheck(worker)
    expect(worker.showNotification).not.toHaveBeenCalled()
  })

  it('drops unfired reminders older than 1 hour on schedule refresh and check', async () => {
    const worker = loadWorker()
    const expired = { id: crypto.randomUUID(), triggerAt: Date.now() - 61 * 60000 }
    await withAlarmStore('readwrite', store => store.put(expired))

    let scheduled!: Promise<unknown>
    worker.listeners.message!({
      data: { type: 'SCHEDULE_ALARMS_V2', alarms: [] },
      waitUntil: (p: Promise<unknown>) => { scheduled = p },
    })
    await scheduled
    expect((await readAlarmDb()).some(a => a.id === expired.id)).toBe(false)

    await withAlarmStore('readwrite', store => store.put(expired))
    await runPeriodicCheck(worker)
    expect((await readAlarmDb()).some(a => a.id === expired.id)).toBe(false)
    expect(worker.showNotification).not.toHaveBeenCalled()
  })
})
