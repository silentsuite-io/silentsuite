import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { IDBFactory } from 'fake-indexeddb'
import { expect, it, vi } from 'vitest'

const alarm = { id: '11111111-1111-4111-8111-111111111111', triggerAt: Date.now() }

function worker(scope = new EventTarget(), timer: (callback: () => void, delay: number) => void = () => {}) {
  const indexedDB = new IDBFactory()
  const self = scope
  runInNewContext(readFileSync('public/notification-worker.js', 'utf8'), { self, indexedDB, Date, setTimeout: timer, setInterval: () => {} })
  return {
    message(data: object) {
      return new Promise<void>(resolve => {
        self.dispatchEvent(Object.assign(new Event('message'), { data, waitUntil: resolve }))
      })
    },
    read() {
      return new Promise<Record<string, unknown>>(resolve => {
        const open = indexedDB.open('silentsuite-alarms')
        open.onsuccess = () => {
          const request = open.result.transaction('alarms').objectStore('alarms').get(alarm.id)
          request.onsuccess = () => resolve(request.result)
          open.result.close()
        }
      })
    },
  }
}

it.each(['en', 'ru'])('delivers a muted %s reminder without vibration', async locale => {
  const showNotification = vi.fn()
  const scope = Object.assign(new EventTarget(), {
    registration: { getNotifications: async () => [], showNotification },
  })
  const { message } = worker(scope)
  await message({ type: 'SCHEDULE_ALARMS_V2', alarms: [{ ...alarm, locale, silent: true }] })
  await message({ type: 'CHECK_ALARMS' })
  expect(showNotification).toHaveBeenCalledOnce()
  const options = showNotification.mock.calls[0]![1]
  expect(options.silent).toBe(true)
  expect(options.vibrate).toBeUndefined()
  expect(options.actions[0].title).toBe(locale === 'ru' ? 'Отложить на 5 мин' : 'Snooze 5 min')
})

it.each([[0, 0], [60000, 1]])('with the reminder from %i ms earlier on screen, it alerts %i times', async (earlier, alerts) => {
  const showNotification = vi.fn()
  const shown = [{ tag: alarm.id, data: { triggerAt: alarm.triggerAt - earlier } }]
  const { message, read } = worker(Object.assign(new EventTarget(), {
    registration: { getNotifications: async () => shown, showNotification },
  }))
  await message({ type: 'SCHEDULE_ALARMS_V2', alarms: [{ ...alarm, locale: 'de' }] })
  await message({ type: 'CHECK_ALARMS' })
  expect(showNotification).toHaveBeenCalledTimes(alerts)
  if (alerts) expect(showNotification.mock.calls[0]![0]).toBe('Kalendererinnerung')
  expect((await read()).fired).toBe(true)
})

it('keeps delivery across schedule refreshes for the same trigger only', async () => {
  const { message, read } = worker()
  const schedule = { type: 'SCHEDULE_ALARMS_V2', alarms: [alarm] }
  await message(schedule)
  await message({ type: 'MARK_ALARM_FIRED', alarmId: alarm.id })
  await message(schedule)
  expect((await read()).fired).toBe(true)
  await message({ ...schedule, alarms: [{ ...alarm, triggerAt: alarm.triggerAt + 60000 }] })
  expect((await read()).fired).toBeUndefined()
})

it('preserves a newer snooze when the page confirms the original reminder late', async () => {
  const { message, read } = worker()
  const snoozeUntil = Date.now() + 600000
  await message({ type: 'SCHEDULE_ALARMS_V2', alarms: [{ ...alarm, snoozeUntil, fired: true }] })
  await message({ type: 'MARK_ALARM_FIRED', alarmId: alarm.id })
  expect((await read()).snoozeUntil).toBe(snoozeUntil)
})

it('backs up a five-minute snooze in the open page and delivers only once when both wake', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    const postMessage = vi.fn()
    const showNotification = vi.fn()
    const scope = Object.assign(new EventTarget(), {
      clients: { matchAll: async () => [{ postMessage }] },
      registration: { getNotifications: async () => [], showNotification },
    })
    const timer = vi.fn()
    const { message } = worker(scope, timer)
    await message({ type: 'SCHEDULE_ALARMS_V2', alarms: [alarm] })
    const until = Date.now() + 300000
    const done = new Promise<void>(resolve => {
      scope.dispatchEvent(Object.assign(new Event('notificationclick'), {
        action: 'snooze-5', notification: { close() {}, data: { alarmId: alarm.id } }, waitUntil: resolve,
      }))
    })
    await vi.waitFor(() => expect(timer).toHaveBeenCalledOnce())
    expect(postMessage).toHaveBeenCalledWith({ type: 'ALARM_SNOOZED', alarmId: alarm.id, snoozeUntil: until })
    vi.setSystemTime(until)
    const page = message({ type: 'CHECK_ALARMS' })
    timer.mock.calls[0]![0]()
    await Promise.all([page, done])
    expect(showNotification).toHaveBeenCalledOnce()
  } finally { vi.useRealTimers() }
})
