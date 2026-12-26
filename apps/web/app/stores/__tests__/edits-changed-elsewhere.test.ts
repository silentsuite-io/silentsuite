// @vitest-environment node
// An event or task that another device changed or deleted since this one read it: a save, a delete and
// an offline change sent later never undo that without a word. Real stores and offline queue on
// fake-indexeddb, with the real Etebase SDK against a local reference server. All data is synthetic.
import 'fake-indexeddb/auto'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Node has no navigator.onLine, which would make every refusal look like a lost connection.
const onLine = vi.hoisted(() => {
  const original = Object.getOwnPropertyDescriptor(globalThis.navigator, 'onLine')
  Object.defineProperty(globalThis.navigator, 'onLine', { configurable: true, get: () => true })
  return original
})
afterAll(() => {
  if (onLine) Object.defineProperty(globalThis.navigator, 'onLine', onLine)
  else delete (globalThis.navigator as any).onLine
})

vi.mock('@/app/stores/use-toast-store', () => ({ showErrorToast: vi.fn(), showWarningToast: vi.fn() }))
vi.mock('@/app/stores/use-label-suggestions-store', () => ({
  useLabelSuggestionsStore: { getState: () => ({ recordUsage: vi.fn() }) },
}))

import * as core from '@silentsuite/core'
import { removeDatabases, stopTracking, trackConnections } from '@/app/lib/__tests__/closed-database'
import { bumpAccountEpoch, getAccountEpoch } from '@/app/lib/account-epoch'
import { useBirthdayMarkerStore } from '@/app/lib/birthday-calendar/markers'
import { _resetForTests as forgetCache, ensureEncryptedEnvelope, ensureFingerprint } from '@/app/lib/data-cache'
import { _resetForTests as forgetQueue, getAll, replay, retryFailed } from '@/app/lib/offline-queue'
import { showErrorToast } from '@/app/stores/use-toast-store'
import { useAuthStore } from '../use-auth-store'
import { useCalendarStore } from '../use-calendar-store'
import { useEtebaseStore } from '../use-etebase-store'
import { useTaskStore } from '../use-task-store'
import { SharingServer } from './read-only-sharing-server'
import { EtebaseRequest, FINGERPRINT, installNoteAccount, makeSavedNote, queueGuard } from './web744-sdk-fixture'

vi.setConfig({ testTimeout: 30_000 })

const lines = (kind: 'VEVENT' | 'VTODO', summary: string, description: string) => [
  'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Synthetic//EN', `BEGIN:${kind}`, 'UID:item-1', 'DTSTAMP:20260601T080000Z',
  ...(kind === 'VEVENT' ? ['DTSTART:20260601T090000Z', 'DTEND:20260601T093000Z'] : []),
  `SUMMARY:${summary}`, `DESCRIPTION:${description}`, `END:${kind}`, 'END:VCALENDAR', '',
].join('\r\n')

const originalRequest = EtebaseRequest.default
let server: SharingServer

beforeEach(async () => {
  await forgetQueue()
  await forgetCache()
  trackConnections()
  await removeDatabases(['silentsuite-data-cache', 'silentsuite-offline-queue'])
  bumpAccountEpoch()
  vi.mocked(showErrorToast).mockClear()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  server = new SharingServer()
  EtebaseRequest.default = (url: string, options: unknown) => server.handle(url, options)
  useAuthStore.setState({ canWrite: () => true } as any)
})

afterEach(() => {
  vi.restoreAllMocks()
  stopTracking()
  EtebaseRequest.default = originalRequest
  useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
  useCalendarStore.setState({ events: [], selectedEventId: null, openEventDeleted: null })
  useTaskStore.setState({ tasks: [] })
})

type Kind = 'event' | 'task'

/** A saved item both devices show. `other` is the second device: it reads fresh and writes. */
async function bothDevicesShow(kind: Kind, alter = (text: string) => text) {
  const component = kind === 'event' ? 'VEVENT' : 'VTODO'
  const base = alter(lines(component, 'Base', 'Base text'))
  const { account } = await makeSavedNote('unused', '')
  const manager = account.getCollectionManager()
  const collection = await manager.create(kind === 'event' ? 'etebase.vevent' : 'etebase.vtodo', { name: 'List', mtime: 1 }, '')
  collection.encryptedCollection.__markSaved()
  const item = await manager.getItemManager(collection).create({ mtime: 1 }, base)
  item.encryptedItem.__markSaved()
  server.seed(collection, [item])
  installNoteAccount(account, collection, item)
  useEtebaseStore.setState({
    collections: { calendar: [], tasks: [], contacts: [], notes: [], preferences: [], [kind === 'event' ? 'calendar' : 'tasks']: [collection] },
    itemTypeMap: new Map([[item.uid, kind === 'event' ? 'calendar' : 'tasks']]),
  } as any)
  useBirthdayMarkerStore.setState({ snapshot: { epoch: getAccountEpoch(), fingerprint: FINGERPRINT, activeIds: [], retiredIds: [] } } as any)
  await ensureFingerprint(FINGERPRINT, getAccountEpoch())
  expect(await ensureEncryptedEnvelope(getAccountEpoch())).toBe(true)
  const id = item.uid as string
  if (kind === 'event') {
    useCalendarStore.setState({ events: [{
      ...core.deserializeCalendarEvent(base), id, calendarId: collection.uid, revision: core.savedRevisionOf(item),
    }] })
  } else {
    useTaskStore.setState({ tasks: [{ ...core.deserializeTask(base), id, listId: collection.uid }] })
  }
  const read = async () => {
    const fresh = await core.fetchItemFresh(account, collection, id)
    if (!fresh || fresh.isDeleted) return null
    const text = new TextDecoder().decode(await fresh.getContent() as Uint8Array)
    const { title, description } = kind === 'event' ? core.deserializeCalendarEvent(text) : core.deserializeTask(text)
    return { title, description }
  }
  return {
    id,
    read,
    shown: () => (kind === 'event' ? useCalendarStore.getState().events : useTaskStore.getState().tasks)
      .map(({ title, description }) => ({ title, description })),
    save: async (patch: { title?: string; description?: string }) => (kind === 'event'
      ? (await useCalendarStore.getState().updateEvent(id, patch)) : (await useTaskStore.getState().updateTask(id, patch))),
    remove: async () => (kind === 'event' ? useCalendarStore.getState().deleteEvent(id) : useTaskStore.getState().deleteTask(id)),
    other: {
      save: async (title: string, description = 'Base text') => {
        const fresh = await core.fetchItemFresh(account, collection, id)
        await core.updateItem(account, collection, fresh!, alter(lines(component, title, description)))
      },
      remove: async () => core.deleteItem(account, collection, (await core.fetchItemFresh(account, collection, id))!),
    },
    replay: () => {
      const guard = queueGuard()
      return replay((entry, checkpoint) => useEtebaseStore.getState().replayQueuedMutation(entry, guard, checkpoint), guard)
    },
  }
}

const NOT_SAVED = { event: 'conflict', task: false } as const
const NOT_DELETED = { event: 'failed', task: false } as const

const daily = (text: string) => text.replace('END:VEVENT', 'RRULE:FREQ=DAILY\r\nEND:VEVENT')
const occurrence = new Date('2026-06-03T09:00:00Z')

it('shows the changed series before another attempt to delete all occurrences', async () => {
  const item = await bothDevicesShow('event', daily)
  await item.other.save('Changed on A')
  const remove = () => useCalendarStore.getState().deleteRecurringEvent(item.id, 'all', occurrence)

  expect(await remove()).toBe('failed')
  expect(item.shown()).toEqual([{ title: 'Changed on A', description: 'Base text' }])
  expect(await item.read()).toEqual(item.shown()[0])
  expect(await remove()).toBe('saved')
  expect(await item.read()).toBeNull()
})

it('refuses a second series delete if the changed version could not be displayed', async () => {
  const item = await bothDevicesShow('event', daily)
  await item.other.save('Changed on A')
  const remove = () => useCalendarStore.getState().deleteRecurringEvent(item.id, 'all', occurrence)
  vi.spyOn(useEtebaseStore.getState(), 'refreshCollection').mockRejectedValueOnce(new Error('Unavailable'))

  expect(await remove()).toBe('failed')
  expect(item.shown()[0]?.title).toBe('Base')
  expect(await remove()).toBe('failed')
  expect(await item.read()).toEqual({ title: 'Changed on A', description: 'Base text' })
  expect(item.shown()[0]?.title).toBe('Changed on A')
})

it('waits for a local series edit before deleting all occurrences', async () => {
  const item = await bothDevicesShow('event', daily)
  const write = server.holdNextWrite()
  const saving = item.save({ title: 'Local' })
  await write.arrived
  const removing = useCalendarStore.getState().deleteRecurringEvent(item.id, 'all', occurrence)
  write.release()

  expect(await Promise.all([saving, removing])).toEqual(['saved', 'saved'])
  expect(await item.read()).toBeNull()
  expect(showErrorToast).not.toHaveBeenCalled()
})

it.each(['single', 'series'])('stops a pending %s delete when the edit ahead of it conflicts', async (kind) => {
  const item = await bothDevicesShow('event', kind === 'series' ? daily : undefined)
  await item.other.save('Changed on A')
  const write = server.holdNextWrite()
  const saving = item.save({ title: 'Local' })
  await write.arrived
  const removing = kind === 'series'
    ? useCalendarStore.getState().deleteRecurringEvent(item.id, 'all', occurrence)
    : item.remove()
  write.release()

  expect(await saving).toBe('conflict')
  expect(await removing).toBe('failed')
  expect(await item.read()).toEqual({ title: 'Changed on A', description: 'Base text' })
  expect(item.shown()).toEqual([await item.read()])
})

it('keeps the series intact when deleting this and future occurrences fails', async () => {
  const item = await bothDevicesShow('event', daily)
  server.writeDenied.add(useEtebaseStore.getState().itemCollectionMap.get(item.id)!)
  const before = useCalendarStore.getState().events[0]

  expect(await useCalendarStore.getState().deleteRecurringEvent(item.id, 'this_and_future', occurrence)).toBe('failed')
  expect(useCalendarStore.getState().events).toEqual([before])
})

describe.each(['event', 'task'] as const)('an %s another device changed', (kind) => {
  it('is not overwritten by a save made on the older version, and the next save keeps both', async () => {
    const item = await bothDevicesShow(kind)
    await item.other.save('Changed on A')

    expect(await item.save({ description: 'Typed on B' })).toBe(NOT_SAVED[kind])

    expect(await item.read()).toEqual({ title: 'Changed on A', description: 'Base text' })
    expect(item.shown()).toEqual([{ title: 'Changed on A', description: 'Base text' }])
    expect(vi.mocked(showErrorToast).mock.calls).toEqual([[`Not saved: this ${kind} changed on another device.`]])

    expect(await item.save({ description: 'Typed on B' })).toBe(kind === 'event' ? 'saved' : 'remote')
    expect(await item.read()).toEqual({ title: 'Changed on A', description: 'Typed on B' })
  })

  it('is not brought back by a save after it was deleted there', async () => {
    const item = await bothDevicesShow(kind)
    await item.other.remove()

    expect(await item.save({ description: 'Typed on B' })).toBe(NOT_SAVED[kind])

    expect(await item.read()).toBeNull()
    expect(item.shown()).toEqual([])
  })

  it('is not deleted while this device shows the older version', async () => {
    const item = await bothDevicesShow(kind)
    await item.other.save('Changed on A')

    expect(await item.remove()).toBe(NOT_DELETED[kind])

    expect(await item.read()).toEqual({ title: 'Changed on A', description: 'Base text' })
    expect(item.shown()).toEqual([{ title: 'Changed on A', description: 'Base text' }])
    expect(vi.mocked(showErrorToast).mock.calls).toEqual([[`Not deleted: this ${kind} changed on another device.`]])

    await item.remove()
    expect(await item.read()).toBeNull()
  })

  it('is deleted without a message when it was deleted there too', async () => {
    const item = await bothDevicesShow(kind)
    await item.other.remove()

    expect(await item.remove()).toBe(kind === 'event' ? 'saved' : 'remote')

    expect(item.shown()).toEqual([])
    expect(showErrorToast).not.toHaveBeenCalled()
  })

  it('stays when it was deleted here offline before', async () => {
    const item = await bothDevicesShow(kind)
    server.offline = true
    expect(await item.remove()).toBe('queued')
    server.offline = false
    await item.other.save('Changed on B')

    await item.replay()

    expect(await item.read()).toEqual({ title: 'Changed on B', description: 'Base text' })
    expect(await getAll(queueGuard())).toEqual([])
    expect(vi.mocked(showErrorToast).mock.calls).toEqual([
      ['Couldn\'t delete "Changed on B" because it changed after you deleted it. It\'s been restored.'],
    ])
  })
})

describe.each(['event', 'task'] as const)('edits of one %s made here', (kind) => {
  it('all arrive when a second one is made while the first is being saved, and a delete follows them', async () => {
    const item = await bothDevicesShow(kind)
    const first = server.holdNextWrite()
    const saving = [item.save({ title: 'First' })]
    await first.arrived
    saving.push(item.save({ description: 'Second' }))
    first.release()
    await Promise.all(saving)
    expect(await item.read()).toEqual({ title: 'First', description: 'Second' })

    const third = server.holdNextWrite()
    const last = item.save({ title: 'Third' })
    await third.arrived
    const removing = item.remove()
    third.release()
    await Promise.all([last, removing])
    expect(await item.read()).toBeNull()
    expect(item.shown()).toEqual([])
    expect(showErrorToast).not.toHaveBeenCalled()
  })

  it('show the old value again when the server refuses them', async () => {
    const item = await bothDevicesShow(kind)
    server.writeDenied.add(useEtebaseStore.getState().itemCollectionMap.get(item.id)!)

    expect(await item.save({ title: 'Refused' })).toBe(kind === 'event' ? 'failed' : false)

    expect(item.shown()).toEqual([{ title: 'Base', description: 'Base text' }])
    expect(vi.mocked(showErrorToast).mock.calls).toEqual([[`Failed to save ${kind}. Please try again.`]])
  })
})

it('an offline task edit, which is not kept, shows the old value again', async () => {
  const task = await bothDevicesShow('task')
  server.offline = true

  expect(await task.save({ title: 'Typed offline' })).toBe(false)

  expect(task.shown()).toEqual([{ title: 'Base', description: 'Base text' }])
  expect(showErrorToast).toHaveBeenCalledTimes(1)
})

it('a task without a UID or timestamps, new ones of which are made at every read, can be edited', async () => {
  const task = await bothDevicesShow('task', (text) => text.replace(/^(UID|DTSTAMP).*\r\n/gm, ''))

  expect(await task.save({ title: 'Edited' })).toBe('remote')

  expect(await task.read()).toMatchObject({ title: 'Edited' })
})

describe('an event edit made offline', () => {
  it('offers Discard again after a Retry when the event was deleted on another device', async () => {
    const event = await bothDevicesShow('event')
    server.offline = true
    expect(await event.save({ title: 'Typed offline' })).toBe('queued')
    server.offline = false
    await event.other.remove()
    await event.replay()
    expect(await getAll(queueGuard())).toMatchObject([{ status: 'failed' }])
    // The refresh after reconnecting takes the deleted event out of memory.
    useEtebaseStore.setState({ itemCache: new Map() })

    await retryFailed(queueGuard())
    await event.replay()

    expect(await getAll(queueGuard())).toMatchObject([{ status: 'failed' }])
  })

  it('is done when it had arrived and only the answer was lost', async () => {
    const event = await bothDevicesShow('event')
    const handle = server.handle.bind(server)
    EtebaseRequest.default = async (url: string, options: any) => {
      const response = await handle(url, options)
      if (String(options?.method).toLowerCase() === 'post' && url.includes('/item/transaction')) throw new TypeError('Failed to fetch')
      return response
    }
    expect(await event.save({ title: 'Arrived' })).toBe('queued')
    EtebaseRequest.default = handle
    expect(await event.read()).toMatchObject({ title: 'Arrived' })

    expect(await event.replay()).toMatchObject([{ success: true }])
    expect(await getAll(queueGuard())).toEqual([])
  })
})

it('keeps an open event for its editor when a sync removes it', async () => {
  const event = await bothDevicesShow('event')
  useCalendarStore.setState({ selectedEventId: event.id })

  useCalendarStore.getState().syncFromRemote([])

  expect(useCalendarStore.getState().openEventDeleted).toMatchObject({ id: event.id, title: 'Base' })
})

it('refuses a second task delete if the changed version could not be displayed', async () => {
  const item = await bothDevicesShow('task')
  await item.other.save('Changed on A')
  vi.spyOn(useEtebaseStore.getState(), 'refreshCollection').mockRejectedValueOnce(new Error('Unavailable'))
  expect(await item.remove()).toBe(false)
  expect(item.shown()[0]?.title).toBe('Base')
  expect(await item.remove()).toBe(false)
  expect(await item.read()).toEqual({ title: 'Changed on A', description: 'Base text' })
  expect(item.shown()[0]?.title).toBe('Changed on A')
  await item.remove()
  expect(await item.read()).toBeNull()
})

it.each(['offline', 'denied'])('allows a delete after a pending task edit fails (%s)', async failure => {
  const item = await bothDevicesShow('task')
  if (failure === 'offline') server.offline = true
  else server.writeDenied.add(useEtebaseStore.getState().itemCollectionMap.get(item.id)!)
  const saving = item.save({ title: 'Local edit' })
  const removing = item.remove()
  expect(await saving).toBe(false)
  expect(await removing).toBe(failure === 'offline' ? 'queued' : false)
  expect(item.shown()).toEqual(failure === 'offline' ? [] : [{ title: 'Base', description: 'Base text' }])
  expect(showErrorToast).not.toHaveBeenCalledWith('Not deleted: this task changed on another device.')
})
