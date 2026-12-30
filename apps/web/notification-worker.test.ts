import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { IDBFactory } from 'fake-indexeddb'
import { expect, it } from 'vitest'

const alarm = { id: '11111111-1111-4111-8111-111111111111', triggerAt: Date.now() }

function worker() {
  const indexedDB = new IDBFactory()
  const self = new EventTarget()
  runInNewContext(readFileSync('public/notification-worker.js', 'utf8'), { self, indexedDB, setInterval: () => {} })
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
