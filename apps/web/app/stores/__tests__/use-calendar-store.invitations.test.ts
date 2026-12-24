import { beforeEach, describe, expect, it, vi } from 'vitest'
import { buildInvitationIcs, deserializeCalendarEvent, invitationOverrides, readInvitation, withInvitation, withOccurrenceOverride, occurrenceInvitation } from '@silentsuite/core'
import { hostedEventFields } from '@/app/lib/event-invitations/hosted'
import type { CalendarEvent } from '@silentsuite/core'
import { useCalendarStore } from '../use-calendar-store'

/**
 * Invitations may be sent only after the server acknowledged the write they describe. These tests
 * pin the store's acknowledged/queued answer for updates and deletes, and that an invited series
 * keeps one UID when one of its dates changes.
 */

const etebaseMock = vi.hoisted(() => ({
  state: {
    account: {} as unknown,
    accountFingerprint: 'invitation-test-account' as string | null,
    createItem: vi.fn(),
    updateItem: vi.fn(),
    moveItem: vi.fn(),
    saveScopedCalendarEdit: vi.fn(),
    deleteItem: vi.fn(),
    itemCache: new Map<string, unknown>(),
    itemCollectionMap: new Map<string, string>(),
  },
}))

vi.mock('@/app/stores/use-auth-store', () => ({ useAuthStore: { getState: () => ({ canWrite: () => true }) } }))
vi.mock('@/app/stores/use-etebase-store', () => ({ useEtebaseStore: { getState: () => etebaseMock.state } }))
vi.mock('@/app/stores/use-toast-store', () => ({ showErrorToast: vi.fn() }))

const ORGANIZER = 'host@example.com'
const STAMP = '20261220T090000Z'

function invitedSeries(): CalendarEvent {
  return {
    id: 'series-item',
    uid: 'series-uid',
    title: 'Weekly sync',
    description: '',
    location: '',
    startDate: new Date('2027-03-15T08:00:00Z'),
    endDate: new Date('2027-03-15T09:00:00Z'),
    allDay: false,
    timezone: 'Europe/Berlin',
    recurrenceRule: 'FREQ=WEEKLY',
    exceptions: [],
    alarms: [],
    calendarId: 'cal-1',
    unknownProperties: withInvitation(['CLASS:PRIVATE'], { organizer: ORGANIZER, guests: ['a@example.com'], sequence: 1, stamp: STAMP }),
    created: new Date('2026-12-01T00:00:00Z'),
    updated: new Date('2026-12-01T00:00:00Z'),
  }
}

function single(): CalendarEvent {
  return { ...invitedSeries(), id: 'single-item', uid: 'single-uid', recurrenceRule: null }
}

beforeEach(() => {
  for (const fn of [etebaseMock.state.createItem, etebaseMock.state.updateItem, etebaseMock.state.moveItem, etebaseMock.state.saveScopedCalendarEdit, etebaseMock.state.deleteItem]) fn.mockReset()
  etebaseMock.state.account = {}
  etebaseMock.state.itemCache = new Map([['single-item', {}], ['series-item', {}]])
  etebaseMock.state.itemCollectionMap = new Map([['single-item', 'cal-1'], ['series-item', 'cal-1']])
  useCalendarStore.setState({ events: [single(), invitedSeries()] })
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: true })
})

describe('acknowledged writes', () => {
  it('an update is saved only when the server reported a revision', async () => {
    etebaseMock.state.updateItem.mockImplementation(async (_t, _id, _content, options) => {
      options?.onSaved?.('rev-2')
      return 'remote'
    })
    await expect(useCalendarStore.getState().updateEvent('single-item', { title: 'Moved' })).resolves.toBe('saved')
  })

  it('an update held in the offline queue is queued', async () => {
    etebaseMock.state.updateItem.mockResolvedValue('queued')
    await expect(useCalendarStore.getState().updateEvent('single-item', { title: 'Moved' })).resolves.toBe('queued')
  })

  it('an update that failed is failed, not queued', async () => {
    etebaseMock.state.updateItem.mockResolvedValue(false)
    await expect(useCalendarStore.getState().updateEvent('single-item', { title: 'Moved' })).resolves.toBe('failed')
  })

  it('a delete is saved only when the server took it', async () => {
    etebaseMock.state.deleteItem.mockResolvedValue('remote')
    await expect(useCalendarStore.getState().deleteEvent('single-item')).resolves.toBe('saved')
    useCalendarStore.setState({ events: [single(), invitedSeries()] })
    etebaseMock.state.deleteItem.mockResolvedValue('queued')
    await expect(useCalendarStore.getState().deleteEvent('single-item')).resolves.toBe('queued')
    etebaseMock.state.deleteItem.mockResolvedValue(false)
    useCalendarStore.setState({ events: [single(), invitedSeries()] })
    await expect(useCalendarStore.getState().deleteEvent('single-item')).resolves.toBe('failed')
  })

  it('deleting a whole series is saved only when the server took it', async () => {
    etebaseMock.state.deleteItem.mockResolvedValue('queued')
    await expect(useCalendarStore.getState().deleteRecurringEvent('series-item', 'all', new Date('2027-03-15T08:00:00Z'))).resolves.toBe('queued')
  })
})

describe('an invited series', () => {
  it('stores an edit of one date as a same-UID override instead of splitting it', async () => {
    let content = ''
    etebaseMock.state.updateItem.mockImplementation(async (_t, _id, written, options) => {
      content = written
      options?.onSaved?.('rev-3')
      return 'remote'
    })
    const slot = new Date('2027-03-29T07:00:00Z') // 09:00 Berlin summer time
    const occurrenceLines = withInvitation(invitedSeries().unknownProperties, { organizer: ORGANIZER, guests: ['a@example.com', 'c@example.com'], sequence: 2, stamp: STAMP })
    const result = await useCalendarStore.getState().updateRecurringEvent(
      'series-item',
      { startDate: new Date('2027-03-29T09:00:00Z'), endDate: new Date('2027-03-29T10:00:00Z'), unknownProperties: occurrenceLines },
      'this',
      slot,
      invitedSeries(),
    )
    expect(result).toBe('saved')
    expect(etebaseMock.state.saveScopedCalendarEdit).not.toHaveBeenCalled()
    const saved = deserializeCalendarEvent(content)
    expect(saved.uid).toBe('series-uid')
    expect(saved.recurrenceRule).toBe('FREQ=WEEKLY')
    expect(saved.exceptions).toEqual([])
    expect(readInvitation(saved).guests).toEqual(['a@example.com'])
    expect(occurrenceInvitation(saved, slot).guests).toEqual(['a@example.com', 'c@example.com'])
    expect(saved.overrides![0]).toContain('RECURRENCE-ID;TZID=Europe/Berlin:20270329T090000')
    expect(saved.unknownProperties).toContain('CLASS:PRIVATE')
  })

  it('keeps the labels, reminders and kept parts of a date edited before, and writes new ones', async () => {
    const written: string[] = []
    etebaseMock.state.updateItem.mockImplementation(async (_t, _id, content, options) => {
      written.push(content)
      options?.onSaved?.(`rev-${written.length}`)
      return 'remote'
    })
    const slot = new Date('2027-03-29T07:00:00Z')
    const store = () => useCalendarStore.getState()
    const current = () => store().events.find((e) => e.id === 'series-item')!
    // First edit: a label and a reminder for this date only.
    await store().updateRecurringEvent('series-item', {
      categories: ['Offsite'],
      alarms: [{ action: 'DISPLAY', trigger: '-PT1H', description: 'Weekly sync' }],
    }, 'this', slot, invitedSeries())
    // A part another app kept on that date survives as well.
    useCalendarStore.setState({ events: [single(), { ...current(), overrides: current().overrides!.map((block) => [...block.slice(0, -1), 'BEGIN:X-NOTE', 'X-TEXT:kept', 'END:X-NOTE', 'END:VEVENT']) }] })
    // Second edit, with the switch off: only the title.
    await store().updateRecurringEvent('series-item', { title: 'Moved sync' }, 'this', slot, current())
    const block = deserializeCalendarEvent(written[1]!).overrides![0]!
    expect(block).toContain('SUMMARY:Moved sync')
    expect(block).toContain('CATEGORIES:Offsite')
    expect(block).toContain('TRIGGER:-PT1H')
    expect(block).toContain('X-TEXT:kept')
    expect(block).toContain('RECURRENCE-ID;TZID=Europe/Berlin:20270329T090000')
  })

  describe('moving the whole series moves its changed dates with it', () => {
    const slot = new Date('2027-03-22T08:00:00Z') // 09:00 Berlin
    const moved = new Date('2027-03-22T09:00:00Z') // 10:00 Berlin

    async function moveSeries(dateGuests: string[]) {
      const series = { ...invitedSeries(), unknownProperties: withInvitation(['CLASS:PRIVATE'], { organizer: ORGANIZER, guests: ['a@example.com', 'b@example.com'], sequence: 1, stamp: STAMP }) }
      const date = {
        ...series, recurrenceRule: null, startDate: slot, endDate: new Date('2027-03-22T09:00:00Z'),
        unknownProperties: withInvitation([], { organizer: ORGANIZER, guests: dateGuests, sequence: 2, stamp: STAMP, keepEmpty: true }),
      }
      useCalendarStore.setState({ events: [single(), { ...series, ...withOccurrenceOverride(series, slot, date) }] })
      let content = ''
      etebaseMock.state.updateItem.mockImplementation(async (_t, _id, written, options) => {
        content = written
        options?.onSaved?.('rev-4')
        return 'remote'
      })
      const result = await useCalendarStore.getState().updateRecurringEvent(
        'series-item',
        { startDate: new Date('2027-03-15T09:00:00Z'), endDate: new Date('2027-03-15T10:00:00Z') },
        'all',
        new Date('2027-03-15T08:00:00Z'),
      )
      expect(result).toBe('saved')
      const saved = deserializeCalendarEvent(content)
      expect(saved.overrides).toHaveLength(1)
      const block = saved.overrides![0]!
      expect(block).toContain('RECURRENCE-ID;TZID=Europe/Berlin:20270322T100000')
      // The date's own start is left as it was.
      expect(block).toContain('DTSTART;TZID=Europe/Berlin:20270322T090000')
      const request = (guest: string) => {
        const input = {
          method: 'REQUEST' as const, event: saved, organizer: ORGANIZER, guest, sequence: 3, stamp: STAMP,
          includeDescription: false, overrides: invitationOverrides(saved, guest),
        }
        return { hosted: hostedEventFields(input), ics: buildInvitationIcs(input).split(/\r\n/) }
      }
      return { saved, request }
    }

    it('an emptied date: its EXDATE is the moved slot', async () => {
      const { request } = await moveSeries([])
      const { hosted, ics } = request('a@example.com')
      expect(hosted.exdates).toEqual([{ local: '2027-03-22T10:00:00', tz: 'Europe/Berlin' }])
      expect(hosted.overrides).toBeUndefined()
      expect(ics.filter((line) => line.startsWith('EXDATE'))).toEqual(['EXDATE;TZID=Europe/Berlin:20270322T100000'])
    })

    it('a date with its own guests: they keep it, the others have the moved slot excluded', async () => {
      const { saved, request } = await moveSeries(['a@example.com', 'c@example.com'])
      expect(occurrenceInvitation(saved, moved).guests).toEqual(['a@example.com', 'c@example.com'])
      const member = request('a@example.com')
      expect(member.hosted.exdates).toBeUndefined()
      expect(member.hosted.overrides?.map((o) => o.recurrenceId)).toEqual([{ local: '2027-03-22T10:00:00', tz: 'Europe/Berlin' }])
      expect(member.ics).toContain('RECURRENCE-ID;TZID=Europe/Berlin:20270322T100000')
      const other = request('b@example.com')
      expect(other.hosted.exdates).toEqual([{ local: '2027-03-22T10:00:00', tz: 'Europe/Berlin' }])
      expect(other.ics.filter((line) => line.startsWith('EXDATE'))).toEqual(['EXDATE;TZID=Europe/Berlin:20270322T100000'])
    })
  })

  it('reports an unacknowledged edit of one date as queued', async () => {
    etebaseMock.state.updateItem.mockResolvedValue('queued')
    const result = await useCalendarStore.getState().updateRecurringEvent('series-item', { title: 'Only this' }, 'this', new Date('2027-03-22T08:00:00Z'), invitedSeries())
    expect(result).toBe('queued')
  })

  it('counts the series revision up when one date is removed', async () => {
    let content = ''
    etebaseMock.state.updateItem.mockImplementation(async (_t, _id, written, options) => {
      content = written
      options?.onSaved?.('rev-4')
      return 'remote'
    })
    const slot = new Date('2027-03-22T08:00:00Z')
    const masterPatch = { unknownProperties: withInvitation(invitedSeries().unknownProperties, { organizer: ORGANIZER, guests: ['a@example.com'], sequence: 2, stamp: STAMP }) }
    await expect(useCalendarStore.getState().deleteRecurringEvent('series-item', 'this', slot, undefined, masterPatch)).resolves.toBe('saved')
    const saved = deserializeCalendarEvent(content)
    expect(saved.exceptions.map((d) => d.getTime())).toEqual([slot.getTime()])
    expect(readInvitation(saved).sequence).toBe(2)
  })
})

describe('creating an invited event', () => {
  it('keeps the invitation fields and nothing else retained', async () => {
    let content = ''
    etebaseMock.state.createItem.mockImplementation(async (_t, written: string) => {
      content = written
      return null
    })
    await useCalendarStore.getState().createEvent({
      title: 'Lunch',
      startDate: new Date('2027-01-12T12:00:00Z'),
      endDate: new Date('2027-01-12T13:00:00Z'),
      calendarId: 'cal-1',
      unknownProperties: withInvitation(undefined, { organizer: ORGANIZER, guests: ['a@example.com'], sequence: 0, stamp: STAMP }),
    }).catch(() => undefined)
    expect(readInvitation(deserializeCalendarEvent(content)).guests).toEqual(['a@example.com'])
  })

  it('drops retained lines that are not an invitation', async () => {
    let content = ''
    etebaseMock.state.createItem.mockImplementation(async (_t, written: string) => {
      content = written
      return null
    })
    await useCalendarStore.getState().createEvent({
      title: 'Lunch',
      startDate: new Date('2027-01-12T12:00:00Z'),
      endDate: new Date('2027-01-12T13:00:00Z'),
      calendarId: 'cal-1',
      unknownProperties: ['ATTENDEE:mailto:someone@example.com'],
    }).catch(() => undefined)
    expect(content).not.toContain('someone@example.com')
  })
})
