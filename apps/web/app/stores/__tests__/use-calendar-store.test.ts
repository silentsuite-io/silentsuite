import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { useCalendarStore, type StoredCalendarEvent } from '../use-calendar-store'
import { parseVCalendar, serializeCalendarEvent, deserializeCalendarEvent, overriddenOccurrence } from '@silentsuite/core'
import type { CalendarEvent } from '@silentsuite/core'
import { expandEventsForRange } from '@/app/(app)/calendar/lib/calendar-grid-events'
import { vEventToImportEvent } from '@/app/components/import/import-mappers'
import { bumpAccountEpoch } from '@/app/lib/account-epoch'
import { _setEncryptedQueuePersistenceAvailableForTests, getAll } from '@/app/lib/offline-queue'
import { TEST_FINGERPRINT, bumpEpochWhenQueuePutRuns, enqueueCreateFromStore, expectOwnedQueueEntry, expectQuietQueueCommitCancellation, queueGuard, replayOwnedEntry, resetRealOfflineQueue } from './offline-queue-store-test-utils'
import { failCommits } from '@/app/lib/__tests__/idb-commit-failure'

const toastMock = vi.hoisted(() => ({ showErrorToast: vi.fn() }))

const etebaseMock = vi.hoisted(() => ({
  state: {
    account: null as unknown,
    accountFingerprint: null as string | null,
    createItem: vi.fn(),
    createItemsBatch: vi.fn(),
    updateItem: vi.fn(),
    moveItem: vi.fn(),
    saveScopedCalendarEdit: vi.fn(),
    refreshCollection: vi.fn(),
    deleteItem: vi.fn(),
    itemCache: new Map<string, unknown>(),
    itemCollectionMap: new Map<string, string>(),
  },
}))

vi.mock('@/app/stores/use-auth-store', () => ({
  useAuthStore: {
    getState: () => ({ canWrite: () => true }),
  },
}))

vi.mock('@/app/stores/use-etebase-store', () => ({
  useEtebaseStore: {
    getState: () => etebaseMock.state,
  },
}))

vi.mock('@/app/stores/use-toast-store', () => toastMock)

function resetStore() {
  etebaseMock.state.account = null
  etebaseMock.state.accountFingerprint = 'calendar-test-account'
  etebaseMock.state.createItem.mockReset()
  etebaseMock.state.createItemsBatch.mockReset()
  etebaseMock.state.updateItem.mockReset()
  etebaseMock.state.moveItem.mockReset()
  etebaseMock.state.saveScopedCalendarEdit.mockReset()
  etebaseMock.state.refreshCollection.mockReset().mockResolvedValue([])
  etebaseMock.state.deleteItem.mockReset()
  etebaseMock.state.itemCache = new Map()
  etebaseMock.state.itemCollectionMap = new Map()
  useCalendarStore.setState({
    events: [],
    syncStatus: 'synced',
    currentView: 'week',
    currentDate: new Date('2026-06-01T12:00:00Z'),
    selectedEventId: null,
  })
}

/** A signed-in account that saves every edit of the shown events. */
function savingAccount() {
  etebaseMock.state.account = {}
  etebaseMock.state.itemCache = new Map(useCalendarStore.getState().events.map((event) => [event.id, {}]))
  etebaseMock.state.updateItem.mockResolvedValue('remote')
}

function offlineAccount() {
  etebaseMock.state.account = {}
  etebaseMock.state.accountFingerprint = TEST_FINGERPRINT
  etebaseMock.state.itemCache = new Map()
  etebaseMock.state.createItem.mockImplementation((type, content, tempId, collectionUid) => enqueueCreateFromStore(type, collectionUid, content, tempId))
}

/** Every imported record acknowledged, as an import that succeeds. */
function acknowledgeImports() {
  etebaseMock.state.account = {}
  etebaseMock.state.createItemsBatch.mockImplementation(async (_type: unknown, contents: unknown[]) => (
    contents.map((_, index) => `acknowledged-${index}`)
  ))
}

function makeRecurringEvent(overrides?: Partial<CalendarEvent>): CalendarEvent {
  return {
    id: 'master-item',
    uid: 'master-vevent',
    title: 'Daily standup',
    description: '',
    location: '',
    startDate: new Date('2026-06-01T09:00:00Z'),
    endDate: new Date('2026-06-01T09:30:00Z'),
    allDay: false,
    recurrenceRule: 'FREQ=DAILY',
    exceptions: [],
    alarms: [],
    calendarId: 'cal-1',
    created: new Date('2026-06-01T08:00:00Z'),
    updated: new Date('2026-06-01T08:00:00Z'),
    ...overrides,
  }
}

// ── #886: anchor preservation through the real store paths ──

const DTSTART_KIND_LINES = /^(DTSTART|DTEND|EXDATE)[:;]/
const timedLines = (ics: string) => ics.split('\r\n').filter((line) => DTSTART_KIND_LINES.test(line))

describe('useCalendarStore anchor preservation (#886)', () => {
  beforeEach(() => {
    resetStore()
  })

  it('(a) a floating import stays floating through mapper -> importEvents -> serializer -> reload', async () => {
    acknowledgeImports()
    const payload = vEventToImportEvent({
      uid: 'floating-import@example',
      summary: 'Floating weekly',
      dtstart: '20260302T100000',
      dtend: '20260302T110000',
      rrule: 'FREQ=WEEKLY;COUNT=3',
      exdate: ['20260309T100000'],
    }, 'cal-1')

    await useCalendarStore.getState().importEvents([payload])

    const stored = useCalendarStore.getState().events[0]!
    expect(stored).toMatchObject({ floating: true })
    const contents = etebaseMock.state.createItemsBatch.mock.calls[0]![1] as Array<{ content: string; tempId: string }>
    const uploaded = contents[0]!.content
    expect(timedLines(uploaded)).toEqual([
      'DTSTART:20260302T100000',
      'DTEND:20260302T110000',
      'EXDATE:20260309T100000',
    ])

    const reloaded = deserializeCalendarEvent(uploaded)
    expect(reloaded).toMatchObject({ floating: true })
    const range = { start: new Date(2026, 1, 1), end: new Date(2026, 3, 1) }
    const before = expandEventsForRange([stored], range).map((e) => e.startDate.getTime())
    const after = expandEventsForRange([reloaded], range).map((e) => e.startDate.getTime())
    expect(before).toEqual([new Date(2026, 2, 2, 10).getTime(), new Date(2026, 2, 16, 10).getTime()])
    expect(after).toEqual(before)
  })

  it('(b) createEvent carries a floating anchor to the uploaded item', async () => {
    etebaseMock.state.account = {}
    etebaseMock.state.createItem.mockResolvedValue('remote-floating')
    const input = {
      title: 'Floating created',
      startDate: new Date(2026, 2, 2, 10, 0, 0),
      endDate: new Date(2026, 2, 2, 11, 0, 0),
      floating: true as const,
    }

    await useCalendarStore.getState().createEvent(input)

    const uploaded = etebaseMock.state.createItem.mock.calls[0]![1] as string
    expect(timedLines(uploaded)).toEqual(['DTSTART:20260302T100000', 'DTEND:20260302T110000'])
    expect(deserializeCalendarEvent(uploaded)).toMatchObject({ floating: true })
  })

  it('(c1) "this and future" update ends a UTC-anchored master just before the selected occurrence', async () => {
    const master = makeRecurringEvent({
      startDate: new Date('2026-10-20T00:30:00Z'),
      endDate: new Date('2026-10-20T01:00:00Z'),
      recurrenceRule: 'FREQ=DAILY',
      timezone: undefined,
    })
    useCalendarStore.setState({ events: [master] })

    await useCalendarStore.getState().updateRecurringEvent(
      master.id,
      { title: 'Later occurrences' },
      'this_and_future',
      new Date('2026-11-02T00:30:00Z'),
    )

    const updatedMaster = useCalendarStore.getState().events.find((e) => e.id === master.id)!
    expect(updatedMaster.recurrenceRule).toBe('FREQ=DAILY;UNTIL=20261102T002959Z')
  })

  it('(c2) "this and future" delete ends an Asia/Tokyo master just before the selected occurrence', async () => {
    const master = makeRecurringEvent({
      startDate: new Date('2026-03-01T23:00:00Z'), // 2026-03-02 08:00 JST
      endDate: new Date('2026-03-01T23:30:00Z'),
      recurrenceRule: 'FREQ=DAILY',
      timezone: 'Asia/Tokyo',
    })
    useCalendarStore.setState({ events: [master] })
    savingAccount()

    await useCalendarStore.getState().deleteRecurringEvent(
      master.id,
      'this_and_future',
      new Date('2026-03-09T23:00:00Z'), // 2026-03-10 08:00 JST
    )

    const updatedMaster = useCalendarStore.getState().events.find((e) => e.id === master.id)!
    expect(updatedMaster.recurrenceRule).toBe('FREQ=DAILY;UNTIL=20260309T225959Z')
  })

  it('(d) control: an explicit-zone "this" edit of a floating master serializes consistently', async () => {
    const master = deserializeCalendarEvent([
      'BEGIN:VEVENT',
      'UID:floating-master',
      'SUMMARY:Floating series',
      'DTSTART:20260302T100000',
      'DTEND:20260302T110000',
      'RRULE:FREQ=WEEKLY;COUNT=4',
      'END:VEVENT',
    ].join('\r\n'))
    useCalendarStore.setState({ events: [master] })
    const instanceDate = new Date(2026, 2, 9, 10, 0, 0)

    await useCalendarStore.getState().updateRecurringEvent(
      master.id,
      {
        timezone: 'Europe/Berlin',
        startDate: new Date('2026-03-09T09:00:00Z'),
        endDate: new Date('2026-03-09T10:00:00Z'),
      },
      'this',
      instanceDate,
    )

    const events = useCalendarStore.getState().events
    const updatedMaster = events.find((e) => e.id === master.id)!
    const standalone = events.find((e) => e.id !== master.id)!

    expect(timedLines(serializeCalendarEvent(updatedMaster))).toContain('EXDATE:20260309T100000')
    expect(deserializeCalendarEvent(serializeCalendarEvent(updatedMaster))).toMatchObject({ floating: true })

    const standaloneIcs = serializeCalendarEvent(standalone)
    expect(timedLines(standaloneIcs)).toEqual([
      'DTSTART;TZID=Europe/Berlin:20260309T100000',
      'DTEND;TZID=Europe/Berlin:20260309T110000',
    ])
    const reloadedStandalone = deserializeCalendarEvent(standaloneIcs)
    expect(reloadedStandalone.timezone).toBe('Europe/Berlin')
    expect(reloadedStandalone).not.toHaveProperty('floating')
  })

  it('(e) deleting a displayed UTC-anchored occurrence after DST removes exactly that occurrence', async () => {
    const master = makeRecurringEvent({
      startDate: new Date('2026-02-23T18:00:00Z'),
      endDate: new Date('2026-02-23T19:00:00Z'),
      recurrenceRule: 'FREQ=WEEKLY;COUNT=6',
      timezone: undefined,
    })
    useCalendarStore.setState({ events: [master] })
    const range = { start: new Date('2026-02-20T00:00:00Z'), end: new Date('2026-04-05T00:00:00Z') }

    const displayed = expandEventsForRange([master], range)
    expect(displayed.map((e) => e.startDate.toISOString())).toEqual([
      '2026-02-23T18:00:00.000Z',
      '2026-03-02T18:00:00.000Z',
      '2026-03-09T18:00:00.000Z',
      '2026-03-16T18:00:00.000Z',
      '2026-03-23T18:00:00.000Z',
      '2026-03-30T18:00:00.000Z',
    ])

    savingAccount()
    await useCalendarStore.getState().deleteRecurringEvent(master.id, 'this', displayed[3]!.instanceDate)

    const reloaded = deserializeCalendarEvent(serializeCalendarEvent(useCalendarStore.getState().events[0]!))
    expect(expandEventsForRange([reloaded], range).map((e) => e.startDate.toISOString())).toEqual([
      '2026-02-23T18:00:00.000Z',
      '2026-03-02T18:00:00.000Z',
      '2026-03-09T18:00:00.000Z',
      '2026-03-23T18:00:00.000Z',
      '2026-03-30T18:00:00.000Z',
    ])
  })
})

// ── #886 F1: gap-start DTSTART identity through real store journeys ──
// Uploads are captured at the mocked Etebase boundary (updateItem arg 2, createItem arg 1,
// createItemsBatch arg 1 [i].content) and decoded with the real codec.

function gapIcs(lines: string[]): string {
  return ['BEGIN:VEVENT', ...lines, 'END:VEVENT'].join('\r\n')
}
const F1_G2 = gapIcs([
  'UID:f1-g2', 'SUMMARY:Long gap series',
  'DTSTART;TZID=America/Los_Angeles:20260308T023000', 'DTEND;TZID=America/Los_Angeles:20260308T043000',
  'RRULE:FREQ=WEEKLY;COUNT=60',
])
const F1_N = gapIcs([
  'UID:f1-n', 'SUMMARY:Nuuk gap series',
  'DTSTART;TZID=America/Nuuk:20260328T233000', 'DTEND;TZID=America/Nuuk:20260329T003000',
  'RRULE:FREQ=WEEKLY;COUNT=60',
])
const F1_D = gapIcs([
  'UID:f1-d', 'SUMMARY:Nuuk daily',
  'DTSTART;TZID=America/Nuuk:20270325T233000', 'DTEND;TZID=America/Nuuk:20270326T003000',
  'RRULE:FREQ=DAILY;COUNT=5',
])
const F1_S = gapIcs([
  'UID:f1-s', 'SUMMARY:Gap standalone',
  'DTSTART;TZID=America/Los_Angeles:20260308T023000', 'DTEND;TZID=America/Los_Angeles:20260308T043000',
])

const lineOf = (ics: string, name: string) => ics.split('\r\n').find((l) => l.startsWith(name))
const isoList = (events: Array<{ startDate: Date }>) => events.map((e) => e.startDate.toISOString())

/** Seed one reloaded event with the revision it was read at. */
function seedRemote(ics: string): StoredCalendarEvent {
  const event = { ...deserializeCalendarEvent(ics), calendarId: 'cal-1', revision: 'seeded-revision' }
  etebaseMock.state.account = {}
  etebaseMock.state.itemCache = new Map([[event.id, {}]])
  etebaseMock.state.itemCollectionMap = new Map()
  etebaseMock.state.updateItem.mockImplementation(async (_type, _id, _content, options) => {
    options?.onSaved?.('updated-revision')
    return 'remote'
  })
  mockScopedAcknowledgement()
  useCalendarStore.setState({ events: [event] })
  return event
}

function mockScopedAcknowledgement(copyUid = 'remote-copy') {
  etebaseMock.state.saveScopedCalendarEdit.mockImplementation(async (request) => ({
    kind: 'saved',
    master: { uid: request.masterUid, content: request.masterContent, collectionUid: request.sourceCalendarUid, revision: 'shortened-revision' },
    copy: { uid: copyUid, content: request.copyContent, collectionUid: request.targetCalendarUid, revision: 'copy-revision' },
    moveUnconfirmed: false,
  }))
}

const lastUpdated = () => etebaseMock.state.updateItem.mock.calls.at(-1)![2] as string
const lastCreated = () => etebaseMock.state.createItem.mock.calls.at(-1)![1] as string
const lastScoped = () => etebaseMock.state.saveScopedCalendarEdit.mock.calls.at(-1)![0]

describe('useCalendarStore gap-start DTSTART identity (#886 F1)', () => {
  beforeEach(() => {
    resetStore()
  })

  it('row 9: an imported gap series uploads its original DTSTART and reloads with the EXDATE matching', async () => {
    acknowledgeImports()
    const payload = vEventToImportEvent({
      uid: 'f1-import', summary: 'Gap import',
      dtstart: '20260308T023000', dtend: '20260308T043000',
      dtstartParams: { TZID: 'America/Los_Angeles' }, dtendParams: { TZID: 'America/Los_Angeles' },
      rrule: 'FREQ=WEEKLY;COUNT=3', exdate: ['20260315T023000'], exdateParams: { TZID: 'America/Los_Angeles' },
    }, 'cal-1')

    await useCalendarStore.getState().importEvents([payload])

    const uploaded = (etebaseMock.state.createItemsBatch.mock.calls[0]![1] as Array<{ content: string }>)[0]!.content
    expect(lineOf(uploaded, 'DTSTART')).toBe('DTSTART;TZID=America/Los_Angeles:20260308T023000')
    const range = { start: new Date('2026-03-01T00:00:00Z'), end: new Date('2026-04-01T00:00:00Z') }
    expect(isoList(expandEventsForRange([deserializeCalendarEvent(uploaded)], range))).toEqual([
      '2026-03-08T10:30:00.000Z',
      '2026-03-22T09:30:00.000Z',
    ])
  })

  it('row 10: createEvent carries a supplied gap wall clock to the uploaded item', async () => {
    etebaseMock.state.account = {}
    etebaseMock.state.createItem.mockResolvedValue('remote-created')
    const input = {
      title: 'Gap created',
      startDate: new Date('2026-03-08T10:30:00Z'),
      endDate: new Date('2026-03-08T11:30:00Z'),
      timezone: 'America/Los_Angeles',
      startWallClock: '20260308T023000',
    }

    await useCalendarStore.getState().createEvent(input)

    expect(lineOf(lastCreated(), 'DTSTART')).toBe('DTSTART;TZID=America/Los_Angeles:20260308T023000')
  })

  it('row 11: "this" at a later LA gap occurrence writes that occurrence\'s original wall clock', async () => {
    const master = seedRemote(F1_G2)
    await useCalendarStore.getState().updateRecurringEvent(master.id, { title: 'Copy' }, 'this', new Date('2027-03-14T10:30:00Z'))

    const copy = lastScoped().copyContent
    expect(lineOf(copy, 'DTSTART')).toBe('DTSTART;TZID=America/Los_Angeles:20270314T023000')
    expect(deserializeCalendarEvent(copy).startDate.toISOString()).toBe('2027-03-14T10:30:00.000Z')
  })

  it('row 12: "this and future" at a later LA gap occurrence keeps 02:30 in the new series; master cut just before it', async () => {
    const master = seedRemote(F1_G2)
    await useCalendarStore.getState().updateRecurringEvent(master.id, { title: 'Split' }, 'this_and_future', new Date('2027-03-14T10:30:00Z'))

    const masterIcs = lastScoped().masterContent
    expect(lineOf(masterIcs, 'RRULE')).toBe('RRULE:FREQ=WEEKLY;UNTIL=20270314T102959Z') // control: cutover just before the occurrence
    expect(lineOf(masterIcs, 'DTSTART')).toBe('DTSTART;TZID=America/Los_Angeles:20260308T023000')
    const series = lastScoped().copyContent
    expect(lineOf(series, 'DTSTART')).toBe('DTSTART;TZID=America/Los_Angeles:20270314T023000')
    const range = { start: new Date('2027-03-10T00:00:00Z'), end: new Date('2027-03-25T00:00:00Z') }
    expect(isoList(expandEventsForRange([deserializeCalendarEvent(series)], range))).toEqual([
      '2027-03-14T10:30:00.000Z',
      '2027-03-21T09:30:00.000Z',
    ])
  })

  it('row N3: "this" at the Nuuk midnight-crossing gap writes the intended date and time', async () => {
    const master = seedRemote(F1_N)
    await useCalendarStore.getState().updateRecurringEvent(master.id, { title: 'Copy' }, 'this', new Date('2027-03-28T01:30:00Z'))

    const copy = lastScoped().copyContent
    expect(lineOf(copy, 'DTSTART')).toBe('DTSTART;TZID=America/Nuuk:20270327T233000')
    expect(deserializeCalendarEvent(copy).startDate.toISOString()).toBe('2027-03-28T01:30:00.000Z')
  })

  it('row N4: "this and future" at the Nuuk gap keeps 23:30; selected appears once across master and new series', async () => {
    const master = seedRemote(F1_N)
    const selected = new Date('2027-03-28T01:30:00Z')
    await useCalendarStore.getState().updateRecurringEvent(master.id, { title: 'Split' }, 'this_and_future', selected)

    const masterIcs = lastScoped().masterContent
    expect(lineOf(masterIcs, 'RRULE')).toBe('RRULE:FREQ=WEEKLY;UNTIL=20270328T012959Z') // control: cutover just before the occurrence
    const series = lastScoped().copyContent
    expect(lineOf(series, 'DTSTART')).toBe('DTSTART;TZID=America/Nuuk:20270327T233000')
    const range = { start: new Date('2027-03-01T00:00:00Z'), end: new Date('2027-04-30T00:00:00Z') }
    const masterStarts = isoList(expandEventsForRange([deserializeCalendarEvent(masterIcs)], range))
    const seriesStarts = isoList(expandEventsForRange([deserializeCalendarEvent(series)], range))
    expect(seriesStarts.slice(0, 2)).toEqual(['2027-03-28T01:30:00.000Z', '2027-04-04T00:30:00.000Z'])
    expect(masterStarts).not.toContain(selected.toISOString())
    expect([...masterStarts, ...seriesStarts].filter((s) => s === selected.toISOString())).toHaveLength(1)
  })

  it('row D1 (preservation control): the Nuuk daily split keeps the preceding occurrence in the master', async () => {
    const master = seedRemote(F1_D)
    await useCalendarStore.getState().updateRecurringEvent(master.id, { title: 'Split' }, 'this_and_future', new Date('2027-03-28T01:30:00Z'))

    const masterIcs = lastScoped().masterContent
    expect(lineOf(masterIcs, 'RRULE')).toBe('RRULE:FREQ=DAILY;UNTIL=20270328T012959Z')
    const range = { start: new Date('2027-03-20T00:00:00Z'), end: new Date('2027-04-05T00:00:00Z') }
    const masterStarts = isoList(expandEventsForRange([deserializeCalendarEvent(masterIcs)], range))
    expect(masterStarts).toEqual(['2027-03-26T01:30:00.000Z', '2027-03-27T01:30:00.000Z'])
    const seriesStarts = isoList(expandEventsForRange([deserializeCalendarEvent(lastScoped().copyContent)], range))
    const union = [...masterStarts, ...seriesStarts]
    expect(union.filter((s) => s === '2027-03-27T01:30:00.000Z')).toHaveLength(1)
    expect(union.filter((s) => s === '2027-03-28T01:30:00.000Z')).toHaveLength(1)
    expect(seriesStarts).toContain('2027-03-28T01:30:00.000Z')
    expect(masterStarts).not.toContain('2027-03-28T01:30:00.000Z')
  })

  it('row D1n: the Nuuk daily new series starts at the intended 23:30 and repeats it', async () => {
    const master = seedRemote(F1_D)
    await useCalendarStore.getState().updateRecurringEvent(master.id, { title: 'Split' }, 'this_and_future', new Date('2027-03-28T01:30:00Z'))

    const series = lastScoped().copyContent
    expect(lineOf(series, 'DTSTART')).toBe('DTSTART;TZID=America/Nuuk:20270327T233000')
    const range = { start: new Date('2027-03-27T00:00:00Z'), end: new Date('2027-03-30T00:00:00Z') }
    expect(isoList(expandEventsForRange([deserializeCalendarEvent(series)], range))).toEqual([
      '2027-03-28T01:30:00.000Z',
      '2027-03-29T00:30:00.000Z',
    ])
  })

  it('row N5: a copy at a non-occurrence instant carries no stale anchor; the master keeps its original DTSTART', async () => {
    const master = seedRemote(F1_N)
    await useCalendarStore.getState().updateRecurringEvent(master.id, { title: 'Off schedule' }, 'this_and_future', new Date('2027-03-28T02:00:00Z'))

    const copyEvent = useCalendarStore.getState().events.find((e) => e.id !== master.id)!
    expect(copyEvent).not.toHaveProperty('startWallClock') // control
    expect(lineOf(lastScoped().copyContent, 'DTSTART')).toBe('DTSTART;TZID=America/Nuuk:20270328T010000') // control: derived
    expect(lineOf(lastScoped().masterContent, 'DTSTART')).toBe('DTSTART;TZID=America/Nuuk:20260328T233000')
  })

  it('row 13 (control): "this" at a later ordinary occurrence writes its ordinary wall clock', async () => {
    const master = seedRemote(F1_G2)
    await useCalendarStore.getState().updateRecurringEvent(master.id, { title: 'Copy' }, 'this', new Date('2026-03-22T09:30:00Z'))

    expect(lineOf(lastScoped().copyContent, 'DTSTART')).toBe('DTSTART;TZID=America/Los_Angeles:20260322T023000')
  })

  it('row 14: "this" at the first occurrence writes the original gap DTSTART', async () => {
    const master = seedRemote(F1_G2)
    await useCalendarStore.getState().updateRecurringEvent(master.id, { title: 'First' }, 'this', new Date('2026-03-08T10:30:00Z'))

    expect(lineOf(lastScoped().copyContent, 'DTSTART')).toBe('DTSTART;TZID=America/Los_Angeles:20260308T023000')
  })

  it('row 15: "all" title-only and an end-only edit keep the original DTSTART', async () => {
    const master = seedRemote(F1_G2)
    await useCalendarStore.getState().updateRecurringEvent(master.id, { title: 'All' }, 'all', new Date('2026-03-08T10:30:00Z'))
    expect(lineOf(lastUpdated(), 'DTSTART')).toBe('DTSTART;TZID=America/Los_Angeles:20260308T023000')

    const standalone = seedRemote(F1_S)
    await useCalendarStore.getState().updateEvent(standalone.id, { endDate: new Date('2026-03-08T12:30:00Z') })
    expect(lineOf(lastUpdated(), 'DTSTART')).toBe('DTSTART;TZID=America/Los_Angeles:20260308T023000')
  })

  it('row 16 (control): move away and back, with or without reload, and move-Undo all write the same DTSTART', async () => {
    const original = { startDate: new Date('2026-03-08T10:30:00Z'), endDate: new Date('2026-03-08T12:30:00Z') }
    const away = { startDate: new Date('2026-03-09T17:00:00Z'), endDate: new Date('2026-03-09T19:00:00Z') }

    const a = seedRemote(F1_S)
    await useCalendarStore.getState().updateEvent(a.id, away)
    await useCalendarStore.getState().updateEvent(a.id, original)
    const withoutReload = lineOf(lastUpdated(), 'DTSTART')

    const b = seedRemote(F1_S)
    await useCalendarStore.getState().updateEvent(b.id, away)
    useCalendarStore.setState({ events: [deserializeCalendarEvent(lastUpdated())] })
    await useCalendarStore.getState().updateEvent(b.id, original)
    const withReload = lineOf(lastUpdated(), 'DTSTART')

    const c = seedRemote(F1_S)
    await useCalendarStore.getState().updateEvent(c.id, away)
    await useCalendarStore.getState().updateEvent(c.id, { startDate: original.startDate, endDate: original.endDate }) // Undo payload
    const afterUndo = lineOf(lastUpdated(), 'DTSTART')

    expect(withoutReload).toBe('DTSTART;TZID=America/Los_Angeles:20260308T033000')
    expect(withReload).toBe(withoutReload)
    expect(afterUndo).toBe(withoutReload)
  })

  it('row 17: a resize-Undo payload with an unchanged start keeps the original DTSTART', async () => {
    const s = seedRemote(F1_S)
    await useCalendarStore.getState().updateEvent(s.id, {
      startDate: new Date('2026-03-08T10:30:00Z'),
      endDate: new Date('2026-03-08T11:30:00Z'),
    })
    expect(lineOf(lastUpdated(), 'DTSTART')).toBe('DTSTART;TZID=America/Los_Angeles:20260308T023000')
  })
})

describe('useCalendarStore.importEvents', () => {
  beforeEach(() => {
    resetStore()
  })

  it('stops importing events when the session ends between calendars', async () => {
    acknowledgeImports()
    etebaseMock.state.createItemsBatch.mockImplementationOnce(async () => {
      bumpAccountEpoch()
      return ['saved']
    })
    const event = { title: 'Meeting', startDate: new Date(), endDate: new Date() }
    await expect(useCalendarStore.getState().importEvents([
      { ...event, calendarId: 'first' }, { ...event, calendarId: 'second' },
    ])).rejects.toMatchObject({ name: 'AccountBoundaryChangedError' })
    expect(etebaseMock.state.createItemsBatch).toHaveBeenCalledTimes(1)
  })

  it('imports valid siblings when one event cannot be serialized', async () => {
    acknowledgeImports()
    const valid = { title: 'Valid', startDate: new Date('2026-11-17T10:00Z'), endDate: new Date('2026-11-17T11:00Z') }
    await expect(useCalendarStore.getState().importEvents([valid, { ...valid, startDate: new Date(NaN), timezone: 'Europe/Berlin' }, { ...valid, title: 'Last' }]))
      .rejects.toMatchObject({ saved: 2, unsaved: [1], uncertain: false })
    expect(useCalendarStore.getState().events.map(e => e.title)).toEqual(['Valid', 'Last'])
  })

  it('preserves source TZID on imported events', async () => {
    acknowledgeImports()
    const { importEvents } = useCalendarStore.getState()
    await importEvents([
      {
        title: 'NY meeting',
        startDate: new Date('2026-06-01T13:00:00Z'),
        endDate: new Date('2026-06-01T14:00:00Z'),
        timezone: 'America/New_York',
      },
    ])

    const { events } = useCalendarStore.getState()
    expect(events).toHaveLength(1)
    expect(events[0]!.timezone).toBe('America/New_York')
  })

  it('leaves timezone undefined when none was supplied', async () => {
    acknowledgeImports()
    const { importEvents } = useCalendarStore.getState()
    await importEvents([
      {
        title: 'Floating',
        startDate: new Date('2026-06-01T09:00:00Z'),
        endDate: new Date('2026-06-01T10:00:00Z'),
      },
    ])

    const { events } = useCalendarStore.getState()
    expect(events[0]!.timezone).toBeUndefined()
  })

  it('serializes a TZID-bearing imported event back out with TZID intact (round-trip)', async () => {
    acknowledgeImports()
    const { importEvents } = useCalendarStore.getState()
    await importEvents([
      {
        title: 'Tokyo standup',
        startDate: new Date('2026-06-01T00:00:00Z'),
        endDate: new Date('2026-06-01T01:00:00Z'),
        timezone: 'Asia/Tokyo',
      },
    ])

    const { events } = useCalendarStore.getState()
    const ical = serializeCalendarEvent(events[0]!)
    expect(ical).toContain('DTSTART;TZID=Asia/Tokyo:')
    expect(ical).toContain('DTEND;TZID=Asia/Tokyo:')

    // And deserializing produces the same TZID
    const roundTripped = deserializeCalendarEvent(ical)
    expect(roundTripped.timezone).toBe('Asia/Tokyo')
  })

  it('drops timezone for all-day events (DATE-only, no TZID per RFC 5545)', async () => {
    acknowledgeImports()
    const { importEvents } = useCalendarStore.getState()
    await importEvents([
      {
        title: 'All-day',
        startDate: new Date(2026, 5, 1),
        endDate: new Date(2026, 5, 2),
        allDay: true,
        // CalendarImport passes undefined for all-day to honour RFC 5545
        timezone: undefined,
      },
    ])

    const { events } = useCalendarStore.getState()
    const ical = serializeCalendarEvent(events[0]!)
    expect(ical).not.toMatch(/DTSTART;TZID=/)
    expect(ical).toContain('DTSTART;VALUE=DATE:')
  })

  it('preserves recurrence exceptions during event import', async () => {
    const exception = new Date('2026-06-03T09:00:00Z')
    acknowledgeImports()

    await useCalendarStore.getState().importEvents([
      {
        title: 'Daily standup',
        startDate: new Date('2026-06-01T09:00:00Z'),
        endDate: new Date('2026-06-01T09:30:00Z'),
        recurrenceRule: 'FREQ=DAILY;COUNT=3',
        exceptions: [exception],
      },
    ])

    const { events } = useCalendarStore.getState()
    expect(events[0]!.exceptions).toEqual([exception])
    expect(serializeCalendarEvent(events[0]!)).toContain('EXDATE:')
  })

  it('routes mixed-calendar imports to each target collection', async () => {
    etebaseMock.state.account = {}
    etebaseMock.state.createItemsBatch.mockImplementation(async (_type: unknown, contents: unknown[]) => (
      contents.map((_, index) => `remote-${index}-${String(index)}`)
    ))

    await useCalendarStore.getState().importEvents([
      {
        title: 'Work event',
        startDate: new Date('2026-06-01T09:00:00Z'),
        endDate: new Date('2026-06-01T10:00:00Z'),
        calendarId: 'work-cal',
      },
      {
        title: 'Family event',
        startDate: new Date('2026-06-02T09:00:00Z'),
        endDate: new Date('2026-06-02T10:00:00Z'),
        calendarId: 'family-cal',
      },
    ])

    expect(etebaseMock.state.createItemsBatch).toHaveBeenCalledTimes(2)
    expect(etebaseMock.state.createItemsBatch.mock.calls[0]![2]).toBe('work-cal')
    expect(etebaseMock.state.createItemsBatch.mock.calls[1]![2]).toBe('family-cal')
  })
})

describe('useCalendarStore.updateRecurringEvent', () => {
  beforeEach(() => {
    resetStore()
  })

  it.each([
    ['this', 'remote-exception-item'],
    ['this_and_future', 'remote-future-item'],
  ] as const)('publishes both revisions and keeps a distinct VEVENT UID after %s is acknowledged', async (scope, copyUid) => {
    const master = { ...makeRecurringEvent(), revision: 'opened-revision' }
    etebaseMock.state.account = {}
    etebaseMock.state.itemCache = new Map([[master.id, { etag: 'newer-cache' }]])
    const items = vi.fn(async (request) => ({
      kind: 'saved',
      master: { uid: master.id, collectionUid: master.calendarId, content: request.masterContent, revision: 'master-new' },
      copy: { uid: copyUid, collectionUid: master.calendarId, content: request.copyContent, revision: 'copy-new' },
      moveUnconfirmed: false,
    }))
    etebaseMock.state.saveScopedCalendarEdit.mockImplementation(items)
    useCalendarStore.setState({ events: [master] })

    await expect(useCalendarStore.getState().updateRecurringEvent(
      master.id, { title: 'Adjusted occurrence' }, scope, new Date('2026-06-03T09:00:00Z'), master,
    )).resolves.toBe('saved')

    expect(items).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ baseRevision: 'opened-revision' }))
    const [shortened, created] = useCalendarStore.getState().events
    expect(shortened).toMatchObject({ id: master.id, revision: 'master-new', uid: master.uid })
    expect(created).toMatchObject({ id: copyUid, revision: 'copy-new', title: 'Adjusted occurrence' })
    expect(created!.uid).not.toBe(copyUid)
    expect(created!.uid).not.toBe(master.uid)
    expect(items.mock.calls[0]![0].copyContent).toContain('UID:' + created!.uid)
    expect(etebaseMock.state.updateItem).not.toHaveBeenCalled()
    expect(etebaseMock.state.createItem).not.toHaveBeenCalled()
  })

  it('refreshes the source when the opened master has no revision', async () => {
    const master = makeRecurringEvent()
    etebaseMock.state.account = {}
    useCalendarStore.setState({ events: [master] })
    await expect(useCalendarStore.getState().updateRecurringEvent(
      master.id, { title: 'Edit' }, 'this', new Date('2026-06-03T09:00:00Z'), master,
    )).resolves.toBe('failed')
    expect(etebaseMock.state.saveScopedCalendarEdit).not.toHaveBeenCalled()
    expect(etebaseMock.state.refreshCollection).toHaveBeenCalledWith('calendar', master.calendarId)
    expect(useCalendarStore.getState().events).toEqual([master])
  })
})

describe('useCalendarStore.deleteRecurringEvent', () => {
  beforeEach(() => {
    resetStore()
  })

  it('adds an exception for This event and preserves the rest of the series', async () => {
    const master = makeRecurringEvent({ recurrenceRule: 'FREQ=DAILY' })
    const instanceDate = new Date('2026-06-03T09:00:00Z')
    useCalendarStore.setState({ events: [master] })
    savingAccount()

    await useCalendarStore.getState().deleteRecurringEvent(master.id, 'this', instanceDate)

    const updatedMaster = useCalendarStore.getState().events[0]!
    expect(updatedMaster.id).toBe(master.id)
    expect(updatedMaster.exceptions).toEqual([instanceDate])
    expect(serializeCalendarEvent(updatedMaster)).toContain('EXDATE:')

    const displayedStarts = expandEventsForRange([updatedMaster], {
      start: new Date('2026-06-01T00:00:00Z'),
      end: new Date('2026-06-05T23:59:59Z'),
    }).map((event) => event.startDate.toISOString())

    expect(displayedStarts).toEqual([
      '2026-06-01T09:00:00.000Z',
      '2026-06-02T09:00:00.000Z',
      '2026-06-04T09:00:00.000Z',
      '2026-06-05T09:00:00.000Z',
    ])
  })
})

// ── "this and future" must keep every occurrence before the selected one ──

describe('useCalendarStore "this and future" keeps the previous occurrence', () => {
  beforeEach(() => {
    resetStore()
  })

  /** Split (edit) or cut (delete) the series at `instance`; return the master as stored and reloaded. */
  async function cutAt(master: CalendarEvent, action: 'edit' | 'delete', instance: Date) {
    useCalendarStore.setState({ events: [master] })
    if (action === 'edit') {
      await useCalendarStore.getState().updateRecurringEvent(master.id, { title: 'Changed' }, 'this_and_future', instance)
    } else {
      savingAccount()
      await useCalendarStore.getState().deleteRecurringEvent(master.id, 'this_and_future', instance)
    }
    const events = useCalendarStore.getState().events
    const stored = events.find((e) => e.id === master.id)!
    const ics = serializeCalendarEvent(stored)
    return { ics, reloaded: deserializeCalendarEvent(ics), series: events.find((e) => e.id !== master.id) }
  }

  const ACTIONS = ['edit', 'delete'] as const

  it.each(ACTIONS)('timed UTC series (%s): the day before stays, the selected day goes', async (action) => {
    // The reported case: daily at 08:00Z from 5 Jan, cut at 7 Jan.
    const master = makeRecurringEvent({
      startDate: new Date('2026-01-05T08:00:00Z'),
      endDate: new Date('2026-01-05T09:00:00Z'),
    })
    const instance = new Date('2026-01-07T08:00:00Z')

    const { ics, reloaded, series } = await cutAt(master, action, instance)

    const range = { start: new Date('2026-01-01T00:00:00Z'), end: new Date('2026-01-12T00:00:00Z') }
    expect(isoList(expandEventsForRange([reloaded], range))).toEqual([
      '2026-01-05T08:00:00.000Z',
      '2026-01-06T08:00:00.000Z',
    ])
    expect(lineOf(ics, 'RRULE')).toBe('RRULE:FREQ=DAILY;UNTIL=20260107T075959Z')
    if (action === 'edit') {
      expect(isoList(expandEventsForRange([series!], range))[0]).toBe(instance.toISOString())
    }
  })

  it.each(ACTIONS)('timed America/New_York series (%s): the evening before stays', async (action) => {
    // 20:00 New York is 01:00Z the next day, so the zone and UTC dates differ.
    const master = makeRecurringEvent({
      startDate: new Date('2026-01-06T01:00:00Z'), // 5 Jan 20:00 EST
      endDate: new Date('2026-01-06T02:00:00Z'),
      timezone: 'America/New_York',
    })
    const instance = new Date('2026-01-08T01:00:00Z') // 7 Jan 20:00 EST

    const { ics, reloaded, series } = await cutAt(master, action, instance)

    const range = { start: new Date('2026-01-01T00:00:00Z'), end: new Date('2026-01-12T00:00:00Z') }
    expect(isoList(expandEventsForRange([reloaded], range))).toEqual([
      '2026-01-06T01:00:00.000Z',
      '2026-01-07T01:00:00.000Z',
    ])
    expect(lineOf(ics, 'RRULE')).toBe('RRULE:FREQ=DAILY;UNTIL=20260108T005959Z')
    if (action === 'edit') {
      expect(isoList(expandEventsForRange([series!], range))[0]).toBe(instance.toISOString())
    }
  })

  it.each(ACTIONS)('floating timed series (%s): the day before stays and UNTIL is its floating 23:59:59', async (action) => {
    const master = makeRecurringEvent({
      startDate: new Date(2026, 0, 5, 8, 0, 0),
      endDate: new Date(2026, 0, 5, 9, 0, 0),
      floating: true,
    })
    const instance = new Date(2026, 0, 7, 8, 0, 0)

    const { ics, reloaded } = await cutAt(master, action, instance)

    const range = { start: new Date(2026, 0, 1), end: new Date(2026, 0, 12) }
    expect(expandEventsForRange([reloaded], range).map((e) => e.startDate.getTime())).toEqual([
      new Date(2026, 0, 5, 8).getTime(),
      new Date(2026, 0, 6, 8).getTime(),
    ])
    expect(lineOf(ics, 'RRULE')).toBe('RRULE:FREQ=DAILY;UNTIL=20260106T235959')
  })

  it.each(ACTIONS)('all-day series (%s): the day before stays and UNTIL stays a date', async (action) => {
    const master = makeRecurringEvent({
      startDate: new Date(2026, 0, 5),
      endDate: new Date(2026, 0, 6),
      allDay: true,
    })
    const instance = new Date(2026, 0, 7)

    const { ics, reloaded } = await cutAt(master, action, instance)

    const range = { start: new Date(2026, 0, 1), end: new Date(2026, 0, 12) }
    expect(expandEventsForRange([reloaded], range).map((e) => e.startDate.getTime())).toEqual([
      new Date(2026, 0, 5).getTime(),
      new Date(2026, 0, 6).getTime(),
    ])
    expect(lineOf(ics, 'RRULE')).toBe('RRULE:FREQ=DAILY;UNTIL=20260106')
  })

  // Floating series cut in New York at a DST transition, then reloaded in other host zones.
  // 2026-03-08 02:00-03:00 does not exist in New York; 2026-11-01 01:00-02:00 happens twice.
  const FLOATING_DST_CASES = [
    { name: 'spring-forward 02:30 (inside the gap)', dtstart: '20260306T023000', month: 2, until: '20260307T235959', kept: ['6 2:30', '7 2:30'] },
    { name: 'spring-forward 03:00', dtstart: '20260306T030000', month: 2, until: '20260307T235959', kept: ['6 3:0', '7 3:0'] },
    { name: 'fall-back 01:30 (repeated hour)', dtstart: '20261030T013000', month: 9, until: '20261031T235959', kept: ['30 1:30', '31 1:30'] },
  ] as const
  const FLOATING_DST_MATRIX = FLOATING_DST_CASES.flatMap((c) => ACTIONS.map((action) => ({ ...c, action })))

  it.each(FLOATING_DST_MATRIX)('floating series, $name ($action): earlier days stay and the selected day goes, in every zone', async ({ dtstart, month, until, kept, action }) => {
    const previousTZ = process.env.TZ
    // Covers the last days of `month` and the start of the next one in the current host zone.
    const range = () => ({ start: new Date(2026, month, 1), end: new Date(2026, month + 1, 12) })
    try {
      process.env.TZ = 'America/New_York'
      const master = deserializeCalendarEvent([
        'BEGIN:VEVENT',
        'UID:floating-dst',
        'SUMMARY:Floating DST series',
        `DTSTART:${dtstart}`,
        'RRULE:FREQ=DAILY',
        'END:VEVENT',
      ].join('\r\n'))
      const instance = expandEventsForRange([master], range())[2]!.instanceDate

      const { ics } = await cutAt(master, action, instance)

      for (const zone of ['America/New_York', 'UTC', 'Asia/Tokyo']) {
        process.env.TZ = zone
        const starts = expandEventsForRange([deserializeCalendarEvent(ics)], range())
          .map((e) => `${e.startDate.getDate()} ${e.startDate.getHours()}:${e.startDate.getMinutes()}`)
        expect({ zone, starts }).toEqual({ zone, starts: [...kept] })
      }
      expect(lineOf(ics, 'RRULE')).toBe(`RRULE:FREQ=DAILY;UNTIL=${until}`)
    } finally {
      if (previousTZ === undefined) delete process.env.TZ
      else process.env.TZ = previousTZ
    }
  })

  // Expansion of an inclusive UNTIL on a first occurrence inside a host DST gap is unchanged by
  // the split fix; these pin the existing behaviour.
  it.each([
    { name: 'all-day DTSTART and UNTIL on the Santiago gap date', zone: 'America/Santiago', lines: ['DTSTART;VALUE=DATE:20260906', 'DTEND;VALUE=DATE:20260907', 'RRULE:FREQ=DAILY;UNTIL=20260906'], month: 8, expected: ['2026-09-06T04:00:00.000Z'] },
    { name: 'floating DTSTART and UNTIL at New York 02:30 on the gap date', zone: 'America/New_York', lines: ['DTSTART:20260308T023000', 'DTEND:20260308T033000', 'RRULE:FREQ=DAILY;UNTIL=20260308T023000'], month: 2, expected: ['2026-03-08T07:30:00.000Z'] },
  ])('unchanged: $name', ({ zone, lines, month, expected }) => {
    const previousTZ = process.env.TZ
    try {
      process.env.TZ = zone
      const event = deserializeCalendarEvent(['BEGIN:VEVENT', 'UID:f3', 'SUMMARY:F3', ...lines, 'END:VEVENT'].join('\r\n'))
      const starts = isoList(expandEventsForRange([event], { start: new Date(2026, month, 1), end: new Date(2026, month + 1, 1) }))
      expect(starts).toEqual(expected)
    } finally {
      if (previousTZ === undefined) delete process.env.TZ
      else process.env.TZ = previousTZ
    }
  })
})

describe('useCalendarStore.updateEvent calendar moves', () => {
  beforeEach(() => {
    resetStore()
  })

  it('moves a cached event to the target calendar and remaps the local item id', async () => {
    const event = makeRecurringEvent({
      id: 'item-old',
      uid: 'stable-vevent-uid',
      recurrenceRule: null,
      calendarId: 'cal-a',
    })
    etebaseMock.state.account = {}
    etebaseMock.state.itemCache = new Map([[event.id, {}]])
    etebaseMock.state.itemCollectionMap = new Map([[event.id, 'cal-a']])
    etebaseMock.state.moveItem.mockResolvedValue('item-new')
    useCalendarStore.setState({ events: [event], selectedEventId: event.id })

    await useCalendarStore.getState().updateEvent(event.id, {
      title: 'Moved meeting',
      calendarId: 'cal-b',
    })

    expect(etebaseMock.state.updateItem).not.toHaveBeenCalled()
    expect(etebaseMock.state.moveItem).toHaveBeenCalledTimes(1)
    expect(etebaseMock.state.moveItem.mock.calls[0]![0]).toBe('calendar')
    expect(etebaseMock.state.moveItem.mock.calls[0]![1]).toBe('item-old')
    expect(etebaseMock.state.moveItem.mock.calls[0]![3]).toBe('cal-b')
    expect(etebaseMock.state.moveItem.mock.calls[0]![4]).toBe('cal-a')
    const uploadedContent = etebaseMock.state.moveItem.mock.calls[0]![2] as string
    expect(uploadedContent).toContain('UID:stable-vevent-uid')
    expect(uploadedContent).toContain('SUMMARY:Moved meeting')

    const moved = useCalendarStore.getState().events[0]!
    expect(moved.id).toBe('item-new')
    expect(moved.uid).toBe('stable-vevent-uid')
    expect(moved.calendarId).toBe('cal-b')
    expect(useCalendarStore.getState().selectedEventId).toBe('item-new')
  })

  it('uses the previous event calendar as the source if the Etebase collection map is missing', async () => {
    const event = makeRecurringEvent({
      id: 'item-old',
      uid: 'stable-vevent-uid',
      recurrenceRule: null,
      calendarId: 'cal-a',
    })
    etebaseMock.state.account = {}
    etebaseMock.state.itemCache = new Map([[event.id, {}]])
    etebaseMock.state.itemCollectionMap = new Map()
    etebaseMock.state.moveItem.mockResolvedValue('item-new')
    useCalendarStore.setState({ events: [event] })

    await useCalendarStore.getState().updateEvent(event.id, { calendarId: 'cal-b' })

    expect(etebaseMock.state.moveItem).toHaveBeenCalledWith(
      'calendar',
      'item-old',
      expect.any(String),
      'cal-b',
      'cal-a',
      undefined,
      { onSaved: expect.any(Function) },
    )
    expect(useCalendarStore.getState().events[0]!.id).toBe('item-new')
    expect(useCalendarStore.getState().events[0]!.calendarId).toBe('cal-b')
  })

  it('keeps same-calendar edits on the normal update path', async () => {
    const event = makeRecurringEvent({ id: 'item-1', recurrenceRule: null, calendarId: 'cal-a' })
    etebaseMock.state.account = {}
    etebaseMock.state.itemCache = new Map([[event.id, {}]])
    etebaseMock.state.itemCollectionMap = new Map([[event.id, 'cal-a']])
    etebaseMock.state.updateItem.mockResolvedValue(undefined)
    useCalendarStore.setState({ events: [event] })

    await useCalendarStore.getState().updateEvent(event.id, { title: 'Still here' })

    expect(etebaseMock.state.updateItem).toHaveBeenCalledTimes(1)
    expect(etebaseMock.state.moveItem).not.toHaveBeenCalled()
    expect(useCalendarStore.getState().events[0]!.id).toBe('item-1')
    expect(useCalendarStore.getState().events[0]!.calendarId).toBe('cal-a')
  })

  it('moves cancelled slots along with an all-events time change', async () => {
    const master = makeRecurringEvent({ exceptions: [new Date('2026-06-03T09:00:00Z')] })
    useCalendarStore.setState({ events: [master] })
    await useCalendarStore.getState().updateRecurringEvent(master.id, {
      startDate: new Date('2026-06-01T10:00:00Z'),
      endDate: new Date('2026-06-01T10:30:00Z'),
    }, 'all', master.startDate)
    expect(useCalendarStore.getState().events[0]!.exceptions).toEqual([new Date('2026-06-03T10:00:00Z')])
  })

  it('moves a recurring master when all occurrences are changed to another calendar', async () => {
    const master = makeRecurringEvent({ id: 'master-old', uid: 'stable-master-uid', calendarId: 'cal-a' })
    etebaseMock.state.account = {}
    etebaseMock.state.itemCache = new Map([[master.id, {}]])
    etebaseMock.state.itemCollectionMap = new Map([[master.id, 'cal-a']])
    etebaseMock.state.moveItem.mockResolvedValue('master-new')
    useCalendarStore.setState({ events: [master], selectedEventId: master.id })

    await useCalendarStore.getState().updateRecurringEvent(
      master.id,
      { calendarId: 'cal-b', title: 'Moved series' },
      'all',
      new Date('2026-06-03T09:00:00Z'),
    )

    expect(etebaseMock.state.moveItem).toHaveBeenCalledTimes(1)
    expect(etebaseMock.state.moveItem.mock.calls[0]![1]).toBe('master-old')
    expect(etebaseMock.state.moveItem.mock.calls[0]![3]).toBe('cal-b')
    expect(etebaseMock.state.moveItem.mock.calls[0]![4]).toBe('cal-a')
    const moved = useCalendarStore.getState().events[0]!
    expect(moved.id).toBe('master-new')
    expect(moved.uid).toBe('stable-master-uid')
    expect(moved.calendarId).toBe('cal-b')
    expect(moved.recurrenceRule).toBe('FREQ=DAILY')
    expect(useCalendarStore.getState().selectedEventId).toBe('master-new')
  })
})

describe('useCalendarStore.getFilteredEvents', () => {
  beforeEach(() => {
    resetStore()
  })

  it('matches events by categories/labels', () => {
    const work = makeRecurringEvent({
      id: 'work-1',
      uid: 'work-uid',
      title: 'Strategy sync',
      recurrenceRule: null,
      categories: ['Work', 'VIP'],
    })
    const personal = makeRecurringEvent({
      id: 'personal-1',
      uid: 'personal-uid',
      title: 'Yoga class',
      recurrenceRule: null,
      categories: ['Health'],
    })
    useCalendarStore.setState({ events: [work, personal] })

    useCalendarStore.getState().setSearchQuery('work')
    expect(useCalendarStore.getState().getFilteredEvents().map((e) => e.id)).toEqual(['work-1'])

    useCalendarStore.getState().setSearchQuery('vip')
    expect(useCalendarStore.getState().getFilteredEvents().map((e) => e.id)).toEqual(['work-1'])

    useCalendarStore.getState().setSearchQuery('health')
    expect(useCalendarStore.getState().getFilteredEvents().map((e) => e.id)).toEqual(['personal-1'])

    // Empty query returns everything
    useCalendarStore.getState().setSearchQuery('')
    expect(useCalendarStore.getState().getFilteredEvents()).toHaveLength(2)
  })

  it.each(['muller', 'Müller', 'hauptstrasse', 'Hauptstraße'])('ignores accents and sharp s: %s', (query) => {
    const visit = makeRecurringEvent({ id: 'visit', title: 'Lunch with Müller', location: 'Hauptstraße 5', recurrenceRule: null })
    const other = makeRecurringEvent({ id: 'other', title: 'Yoga class', recurrenceRule: null })
    useCalendarStore.setState({ events: [visit, other] })

    useCalendarStore.getState().setSearchQuery(query)
    expect(useCalendarStore.getState().getFilteredEvents().map((e) => e.id)).toEqual(['visit'])
  })
})

describe('useCalendarStore guarded offline queue integration', () => {
  // Enqueue surface map: create -> Etebase createItem; update + recurring updates ->
  // syncEventToEtebase update; offline calendar moves -> that helper's move fallback;
  // deleteEvent + recurring/all each have cached-item and temp-item delete branches.
  const queuedEvent = (id = 'temp-event') => makeRecurringEvent({ id, uid: id, recurrenceRule: null, calendarId: 'cal-1' })
  beforeEach(async () => { await resetRealOfflineQueue(); resetStore(); offlineAccount(); toastMock.showErrorToast.mockReset() })

  it.each([
    ['create', async () => { await useCalendarStore.getState().createEvent({ title: 'Create', startDate: new Date('2026-06-01T09:00:00Z'), endDate: new Date('2026-06-01T10:00:00Z'), calendarId: 'cal-1' }) }],
    ['update', async () => { useCalendarStore.setState({ events: [queuedEvent()] }); await useCalendarStore.getState().updateEvent('temp-event', { title: 'Update' }) }],
    ['delete', async () => { useCalendarStore.setState({ events: [queuedEvent()] }); await useCalendarStore.getState().deleteEvent('temp-event') }],
  ] as const)('persists, exposes, and replays an owned offline %s', async (type, mutate) => {
    await mutate()
    await replayOwnedEntry(await expectOwnedQueueEntry(type, 'calendar'))
  })

  it('isolates equal calendar IDs across account fingerprints', async () => {
    useCalendarStore.setState({ events: [queuedEvent()] })
    await useCalendarStore.getState().updateEvent('temp-event', { title: 'Owned' })
    expect(await getAll(queueGuard('other-account'))).toEqual([])
    expect(await getAll(queueGuard(TEST_FINGERPRINT))).toHaveLength(1)
  })

  it('quietly cancels at the actual IndexedDB commit boundary', async () => {
    useCalendarStore.setState({ events: [queuedEvent()] })
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const putSpy = bumpEpochWhenQueuePutRuns(() => {
      etebaseMock.state.account = {}; etebaseMock.state.accountFingerprint = 'new-account'
      useCalendarStore.setState({ events: [], selectedEventId: null })
    })
    await expect(useCalendarStore.getState().updateEvent('temp-event', { title: 'Stale' })).resolves.toBe('failed')
    putSpy.mockRestore()
    expect(useCalendarStore.getState().events).toEqual([])
    expect(await getAll()).toEqual([])
    expect(await getAll(queueGuard('new-account'))).toEqual([])
    expect(errorSpy).not.toHaveBeenCalled()
    expect(toastMock.showErrorToast).not.toHaveBeenCalled()
    errorSpy.mockRestore()
  })

  it.each([
    ['cached move fallback', () => {
      const event = queuedEvent('cached-move')
      useCalendarStore.setState({ events: [event] })
      etebaseMock.state.itemCache = new Map([[event.id, {}]])
      etebaseMock.state.itemCollectionMap = new Map([[event.id, 'cal-1']])
      etebaseMock.state.moveItem.mockRejectedValue(new TypeError('offline'))
      return useCalendarStore.getState().updateEvent(event.id, { calendarId: 'cal-2' })
    }],
    ['cached delete fallback', () => {
      const event = queuedEvent('cached-delete')
      useCalendarStore.setState({ events: [event] })
      etebaseMock.state.itemCache = new Map([[event.id, {}]])
      etebaseMock.state.itemCollectionMap = new Map([[event.id, 'cal-1']])
      etebaseMock.state.deleteItem.mockRejectedValue(new TypeError('offline'))
      return useCalendarStore.getState().deleteEvent(event.id)
    }],
    ['uncached delete', () => {
      const event = queuedEvent('uncached-delete')
      useCalendarStore.setState({ events: [event] })
      return useCalendarStore.getState().deleteEvent(event.id)
    }],
    ['cached recurring delete fallback', () => {
      const event = makeRecurringEvent({ id: 'cached-recurring-delete' })
      useCalendarStore.setState({ events: [event] })
      etebaseMock.state.itemCache = new Map([[event.id, {}]])
      etebaseMock.state.itemCollectionMap = new Map([[event.id, 'cal-1']])
      etebaseMock.state.deleteItem.mockRejectedValue(new TypeError('offline'))
      return useCalendarStore.getState().deleteRecurringEvent(event.id, 'all', new Date('2026-06-03T09:00:00Z'))
    }],
    ['uncached recurring delete', () => {
      const event = makeRecurringEvent({ id: 'uncached-recurring-delete' })
      useCalendarStore.setState({ events: [event] })
      return useCalendarStore.getState().deleteRecurringEvent(event.id, 'all', new Date('2026-06-03T09:00:00Z'))
    }],
  ] as const)('quietly cancels the %s direct branch at the actual IndexedDB commit boundary', async (_branch, mutate) => {
    await expectQuietQueueCommitCancellation(
      mutate,
      () => { etebaseMock.state.account = {}; etebaseMock.state.accountFingerprint = 'new-account'; useCalendarStore.setState({ events: [], selectedEventId: null }) },
      () => { expect(useCalendarStore.getState().events).toEqual([]); expect(useCalendarStore.getState().selectedEventId).toBeNull() },
      toastMock,
    )
  })
})

// C3a import-store contract (PLAN §4, §7 R1–R4, R3b, R3c) for importEvents. This file mocks the
// bridge module and runs in jsdom, where the pinned SDK cannot load, so the store reaches the
// actual bridge (vi.importActual) and the transport is controlled at its item-manager boundary.
// The same contract runs against the pinned SDK in the task and contact store tests.
type ChunkFault = { chunk: number; kind: 'offline-before-apply' | 'refused' | 'response-lost' }

const positions = (from: number, to: number) => Array.from({ length: to - from }, (_, index) => from + index)
const settle = <T>(promise: Promise<T>) => promise.then((value) => ({ resolved: value }), (error: unknown) => ({ rejected: error }))

const importContractCases: {
  id: string
  label: string
  setup: 'transport' | 'missing-collection' | 'no-account'
  count: number
  fault?: ChunkFault
  batches: string[]
  serverCount: number
  saved: number
  unsaved: number[]
  uncertain: boolean
}[] = [
  { id: 'C3a-R1', label: 'missing collection', setup: 'missing-collection', count: 2, batches: [], serverCount: 0, saved: 0, unsaved: [0, 1], uncertain: true },
  { id: 'C3a-R2', label: 'offline before the first chunk is applied', setup: 'transport', count: 2, fault: { chunk: 1, kind: 'offline-before-apply' }, batches: ['network-failure'], serverCount: 0, saved: 0, unsaved: [0, 1], uncertain: true },
  { id: 'C3a-R3', label: 'server refuses the second chunk', setup: 'transport', count: 21, fault: { chunk: 2, kind: 'refused' }, batches: ['acknowledged', 'refused', 'refused', 'refused'], serverCount: 20, saved: 20, unsaved: [20], uncertain: true },
  { id: 'C3a-R3b', label: 'offline before the second chunk is applied', setup: 'transport', count: 25, fault: { chunk: 2, kind: 'offline-before-apply' }, batches: ['acknowledged', 'network-failure'], serverCount: 20, saved: 20, unsaved: positions(20, 25), uncertain: true },
  { id: 'C3a-R3c', label: 'second chunk applied but its response lost', setup: 'transport', count: 25, fault: { chunk: 2, kind: 'response-lost' }, batches: ['acknowledged', 'applied-response-lost'], serverCount: 25, saved: 20, unsaved: positions(20, 25), uncertain: true },
  { id: 'C3a-R4', label: 'no account', setup: 'no-account', count: 2, batches: [], serverCount: 0, saved: 0, unsaved: [0, 1], uncertain: false },
]

describe('C3a import-store contract: importEvents', () => {
  let bridge: typeof import('@/app/stores/use-etebase-store')

  beforeEach(async () => {
    bridge = await vi.importActual<typeof import('@/app/stores/use-etebase-store')>('@/app/stores/use-etebase-store')
    await resetRealOfflineQueue()
    // Production queue configuration: plaintext create content is refused.
    _setEncryptedQueuePersistenceAvailableForTests(false)
    resetStore()
    bridge.useEtebaseStore.setState(bridge.useEtebaseStore.getInitialState(), true)
    toastMock.showErrorToast.mockReset()
  })

  /** The actual bridge with an item manager whose batches can fail before, or after, the "server" applies them. */
  function installBridgeTransport(collections: { uid: string }[], fault?: ChunkFault) {
    const serverUids: string[] = []
    const batches: string[] = []
    let created = 0
    const manager = {
      create: vi.fn(async () => ({ uid: `c3a-event-item-${++created}` })),
      batch: vi.fn(async (items: { uid: string }[]) => {
        const request = batches.length + 1
        if (fault?.kind === 'offline-before-apply' && request === fault.chunk) {
          batches.push('network-failure')
          throw new TypeError('Failed to fetch')
        }
        if (fault?.kind === 'refused' && request >= fault.chunk) {
          batches.push('refused')
          throw new Error('Server refused the batch')
        }
        serverUids.push(...items.map((item) => item.uid))
        if (fault?.kind === 'response-lost' && request === fault.chunk) {
          batches.push('applied-response-lost')
          throw new TypeError('Failed to fetch')
        }
        batches.push('acknowledged')
      }),
    }
    const account = { getCollectionManager: () => ({ getItemManager: () => manager }) }
    bridge.useEtebaseStore.setState({
      account,
      accountFingerprint: TEST_FINGERPRINT,
      collections: { calendar: collections, tasks: [], contacts: [], notes: [], preferences: [] },
      itemCache: new Map(),
      itemTypeMap: new Map(),
      itemCollectionMap: new Map(),
      syncEngine: null,
    } as any)
    etebaseMock.state.account = account
    etebaseMock.state.accountFingerprint = TEST_FINGERPRINT
    etebaseMock.state.createItemsBatch.mockImplementation((...args: any[]) => (
      (bridge.useEtebaseStore.getState().createItemsBatch as (...forwarded: any[]) => unknown)(...args)
    ))
    return { batches, serverUids }
  }

  it.each(importContractCases)('$id events: $label reports only acknowledged events and keeps no unacknowledged temp', async (c) => {
    let transport: ReturnType<typeof installBridgeTransport> | null = null
    if (c.setup === 'transport') transport = installBridgeTransport([{ uid: 'c3a-calendar' }], c.fault)
    if (c.setup === 'missing-collection') transport = installBridgeTransport([])
    const inputs = Array.from({ length: c.count }, (_, index) => ({
      title: `C3a event ${index}`,
      startDate: new Date('2026-06-01T09:00:00Z'),
      endDate: new Date('2026-06-01T10:00:00Z'),
      calendarId: 'c3a-calendar',
    }))
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const outcome = await settle(useCalendarStore.getState().importEvents(inputs))

      // Fixture proof: which chunks reached and were applied, and an empty production queue.
      expect(transport?.batches ?? []).toEqual(c.batches)
      expect(transport?.serverUids ?? []).toHaveLength(c.serverCount)
      expect(await getAll(queueGuard())).toEqual([])

      // Contract: never the requested count; only acknowledged positions are saved.
      expect(outcome).toMatchObject({ rejected: { name: 'ImportIncompleteError', saved: c.saved, unsaved: c.unsaved, uncertain: c.uncertain } })

      // Settlement: acknowledged events carry the item ids the "server" applied and keep their own VEVENT UID.
      const events = useCalendarStore.getState().events
      expect(events.map((event) => event.title)).toEqual(inputs.slice(0, c.saved).map((input) => input.title))
      const applied = new Set(transport?.serverUids ?? [])
      for (const event of events) {
        expect(applied.has(event.id), `applied item for ${event.title}`).toBe(true)
        expect(event.uid).not.toBe(event.id)
      }
    } finally {
      errorSpy.mockRestore()
    }
  }, 20_000)
})

// ── WEB-05: a refused queue write is reported, not hidden as "offline" ──
// Real fake-IndexedDB queue in production mode (plaintext refused), a stubbed
// account, and an uncached temporary event. updateEvent reaches the real
// enqueue and the real isOfflineError; only navigator.onLine is fixed per case.

describe('WEB-05 calendar update refused by the production queue', () => {
  // Local equivalent of the guarded-queue block's queuedEvent helper.
  const uncachedTempEvent = () => makeRecurringEvent({ id: 'web05-temp-event', uid: 'web05-temp-event', recurrenceRule: null, calendarId: 'cal-1' })

  beforeEach(async () => {
    await resetRealOfflineQueue()
    resetStore()
    offlineAccount()
    toastMock.showErrorToast.mockReset()
  })

  it('keeps the editor draft when a deletion arrives during a refused save', async () => {
    const event = { ...uncachedTempEvent(), revision: 'original' }
    useCalendarStore.setState({ events: [event], selectedEventId: event.id })
    etebaseMock.state.itemCache = new Map([[event.id, {}]])
    etebaseMock.state.itemCollectionMap = new Map([[event.id, 'cal-1']])
    etebaseMock.state.moveItem.mockResolvedValue(null)
    const store = useCalendarStore.getState()
    const save = store.updateEvent(event.id, { calendarId: 'cal-2', title: 'Draft' }, event)
    store.syncFromRemote([])
    expect(await save).toBe('conflict')
    expect(useCalendarStore.getState().events).toEqual([])
    expect(useCalendarStore.getState().openEventDeleted).toMatchObject({ id: event.id, title: 'Draft' })
    store.setSelectedEvent(null)
    expect(useCalendarStore.getState().openEventDeleted).toBeNull()
  })

  it.each(['single', 'all'])('restores the original event after a refused offline move (%s)', async (scope) => {
    const event = {
      ...makeRecurringEvent({ calendarId: 'cal-1', ...(scope === 'single' ? { recurrenceRule: null } : {}) }),
      revision: 'original',
    }
    useCalendarStore.setState({ events: [event] })
    etebaseMock.state.itemCache = new Map([[event.id, {}]])
    etebaseMock.state.itemCollectionMap = new Map([[event.id, 'cal-1']])
    etebaseMock.state.moveItem.mockResolvedValue(null)
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    _setEncryptedQueuePersistenceAvailableForTests(false)
    try {
      const store = useCalendarStore.getState()
      const patch = { calendarId: 'cal-2', title: 'Unsaved title' }
      const result = scope === 'single'
        ? store.updateEvent(event.id, patch)
        : store.updateRecurringEvent(event.id, patch, 'all', event.startDate)
      await expect(result).resolves.toBe('failed')
      expect(etebaseMock.state.moveItem).toHaveBeenCalledOnce()
      expect(useCalendarStore.getState().events).toEqual([event])
      expect(await getAll(queueGuard())).toEqual([])
    } finally {
      online.mockRestore()
      _setEncryptedQueuePersistenceAvailableForTests(true)
    }
  })

  it.each([
    ['online', true],
    ['offline', false],
  ] as const)('shows the existing failure toast and queues nothing when an uncached update is refused while %s', async (_state, online) => {
    const originalOnLine = Object.getOwnPropertyDescriptor(globalThis.navigator, 'onLine')
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    _setEncryptedQueuePersistenceAvailableForTests(false)
    Object.defineProperty(globalThis.navigator, 'onLine', { configurable: true, get: () => online })
    try {
      useCalendarStore.setState({ events: [uncachedTempEvent()] })
      expect(etebaseMock.state.itemCache.has('web05-temp-event')).toBe(false)

      await expect(useCalendarStore.getState().updateEvent('web05-temp-event', { title: 'WEB05 edited' })).resolves.toBe('failed')

      expect(etebaseMock.state.updateItem).not.toHaveBeenCalled()
      expect(await getAll()).toEqual([])
      expect(await getAll(queueGuard(TEST_FINGERPRINT))).toEqual([])

      expect(toastMock.showErrorToast).toHaveBeenCalledWith('Failed to save event. Please try again.')
    } finally {
      if (originalOnLine) Object.defineProperty(globalThis.navigator, 'onLine', originalOnLine)
      else delete (globalThis.navigator as { onLine?: boolean }).onLine
      _setEncryptedQueuePersistenceAvailableForTests(true)
      errorSpy.mockRestore()
    }
  })
})

describe('useCalendarStore keeps unsupported event content (WEB-03)', () => {
  const sharedFields = [
    'CLASS:PRIVATE',
    'URL:https://example.invalid/event',
    'CONFERENCE;VALUE=URI;FEATURE=VIDEO:https://example.invalid/video',
    'X-GOOGLE-CONFERENCE:https://meet.example.invalid/abc',
  ]
  const SERIES = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Other Client//EN',
    'BEGIN:VEVENT',
    'UID:web03-series',
    'DTSTART:20270301T100000Z',
    'DTEND:20270301T110000Z',
    'RRULE:FREQ=WEEKLY;COUNT=6',
    'RDATE:20270420T100000Z',
    'SUMMARY:Weekly',
    ...sharedFields,
    'TRANSP:TRANSPARENT',
    'ATTENDEE;CN=Guest:mailto:guest@example.invalid',
    'X-EXAMPLE-PROP:keep-me',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n')

  beforeEach(() => {
    resetStore()
  })

  it('retains the selected invited date when the server removes it during a refused save', async () => {
    const master = seedRemote(SERIES.replace('END:VEVENT', 'X-SILENTSUITE-INVITE:1\r\nEND:VEVENT'))
    useCalendarStore.setState({ selectedEventId: master.id, openEventDeleted: null })
    etebaseMock.state.updateItem.mockResolvedValueOnce(null)
    const store = useCalendarStore.getState()
    const save = store.updateRecurringEvent(master.id, { title: 'Rehearsal' }, 'this', master.startDate)
    store.syncFromRemote([])
    await save
    expect(useCalendarStore.getState().events).toEqual([])
    expect(useCalendarStore.getState().openEventDeleted?.overrides?.[0]).toContain('SUMMARY:Rehearsal')
  })

  it.each(['', 'X-SILENTSUITE-INVITE:1'])('keeps the reminder of a changed date when only its title is edited: %s', async invite => {
    const alarm = (trigger: string) => ['BEGIN:VALARM', 'ACTION:DISPLAY', `TRIGGER:${trigger}`, 'DESCRIPTION:Reminder', 'END:VALARM']
    const changed = (day: string, ...lines: string[]) => ['BEGIN:VEVENT', 'UID:web03-series', `RECURRENCE-ID:202703${day}T100000Z`,
      `DTSTART:202703${day}T150000Z`, `DTEND:202703${day}T160000Z`, ...lines, 'END:VEVENT']
    const ics = SERIES.replace('END:VEVENT', [invite, ...alarm('-PT15M'), 'END:VEVENT',
      ...changed('08', 'SUMMARY:Moved', ...alarm('-P1D')), ...changed('15', 'SUMMARY:Moved'), ...changed('22'),
    ].filter(Boolean).join('\r\n'))
    for (const [day, triggers] of [['08', ['-P1D']], ['15', []], ['22', ['-PT15M']]] as const) {
      resetStore()
      const master = seedRemote(ics)
      const slot = new Date(`2027-03-${day}T10:00:00Z`)
      await useCalendarStore.getState().updateRecurringEvent(master.id, { title: 'Renamed' }, 'this', slot)
      const saved = invite
        ? overriddenOccurrence(deserializeCalendarEvent(lastUpdated()), slot)
        : deserializeCalendarEvent(lastScoped().copyContent)
      expect(saved?.title).toBe('Renamed')
      expect(saved?.alarms.map(({ trigger }) => trigger)).toEqual(triggers)
    }
  })

  describe('an event with extra dates and no repeat rule', () => {
    const COURSE = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:course', 'DTSTART;TZID=Europe/Berlin:20270315T100000',
      'DTEND;TZID=Europe/Berlin:20270315T110000', 'RDATE;TZID=Europe/Berlin:20270317T100000,20270330T180000', 'SUMMARY:Course',
      'X-EXAMPLE-PROP:keep-me', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n')
    const dates = (ics: string) => expandEventsForRange([deserializeCalendarEvent(ics)],
      { start: new Date('2027-03-01'), end: new Date('2027-05-01') }).map(({ startDate }) => startDate.toISOString())

    it('changes one of its dates', async () => {
      const event = seedRemote(COURSE)
      await expect(useCalendarStore.getState().updateRecurringEvent(event.id, { title: 'Room 2' }, 'this', new Date('2027-03-17T09:00:00Z')))
        .resolves.toBe('saved')
      expect(dates(lastScoped().masterContent)).toEqual(['2027-03-15T09:00:00.000Z', '2027-03-30T16:00:00.000Z'])
      expect(dates(lastScoped().copyContent)).toEqual(['2027-03-17T09:00:00.000Z'])
    })

    it('deletes one of its dates, also the first', async () => {
      const event = seedRemote(COURSE)
      await useCalendarStore.getState().deleteRecurringEvent(event.id, 'this', event.startDate)
      expect(dates(lastUpdated())).toEqual(['2027-03-17T09:00:00.000Z', '2027-03-30T16:00:00.000Z'])
    })

    it('moves all of its dates together', async () => {
      const event = seedRemote(COURSE)
      // An hour later and a day later, across the change to summer time on 28 March.
      await useCalendarStore.getState().updateRecurringEvent(event.id, {
        startDate: new Date('2027-03-16T10:00:00Z'), endDate: new Date('2027-03-16T11:00:00Z'),
      }, 'all', event.startDate)
      expect(lastUpdated()).toContain('RDATE;TZID=Europe/Berlin:20270318T110000,20270331T190000')
      expect(lastUpdated()).toContain('X-EXAMPLE-PROP:keep-me')
      expect(dates(lastUpdated())).toEqual(['2027-03-16T10:00:00.000Z', '2027-03-18T10:00:00.000Z', '2027-03-31T17:00:00.000Z'])
    })

    it('keeps its dates when it becomes all-day', async () => {
      const event = seedRemote(COURSE)
      await useCalendarStore.getState().updateRecurringEvent(event.id, {
        allDay: true, startDate: new Date(2027, 2, 15), endDate: new Date(2027, 2, 16),
      }, 'all', event.startDate)
      expect(lastUpdated()).toContain('RDATE;VALUE=DATE:20270317,20270330')
    })

    it('leaves its dates alone when only the title changes', async () => {
      const event = seedRemote(COURSE)
      await useCalendarStore.getState().updateRecurringEvent(event.id, { title: 'Course B' }, 'all', event.startDate)
      expect(lastUpdated()).toContain('RDATE;TZID=Europe/Berlin:20270317T100000,20270330T180000')
    })
  })

  const html = 'DESCRIPTION;ALTREP="data:text/html,Weekly":Hello'
  const formatted = SERIES.replace('SUMMARY:Weekly', 'SUMMARY:Weekly\r\n' + html)

  it.each(['this', 'this_and_future'] as const)('keeps formatted text on a title-only %s edit', async scope => {
    const master = seedRemote(formatted)
    await useCalendarStore.getState().updateRecurringEvent(master.id, { title: 'Copy' }, scope, new Date('2027-03-15T10:00:00Z'))
    expect(lastScoped().copyContent).toContain(html)
  })

  it.each(['DESCRIPTION;ALTREP="data:text/html,Own":Hello', 'DESCRIPTION:Hello', ''])(
    'keeps the invited date’s description when changing its title: %s', async own => {
      const master = seedRemote(formatted.replace('END:VEVENT', [
        'X-SILENTSUITE-INVITE:1', 'END:VEVENT', 'BEGIN:VEVENT', 'UID:web03-series',
        'RECURRENCE-ID:20270315T100000Z', 'DTSTART:20270315T150000Z', 'DTEND:20270315T160000Z',
        'SUMMARY:Moved', own, 'END:VEVENT',
      ].filter(Boolean).join('\r\n')))
      await useCalendarStore.getState().updateRecurringEvent(master.id, { title: 'Renamed' }, 'this', new Date('2027-03-15T10:00:00Z'))
      const saved = deserializeCalendarEvent(lastUpdated())
      expect(saved.overrides?.[0]?.filter(line => line.startsWith('DESCRIPTION'))).toEqual([own || html])
    },
  )

  it('a title edit uploads the attendee, transparency and extra properties unchanged', async () => {
    const event = seedRemote(SERIES)
    await useCalendarStore.getState().updateEvent(event.id, { title: 'Weekly v2' })

    const uploaded = lastUpdated()
    expect(uploaded).toMatch(/^SUMMARY:Weekly v2$/m)
    expect(uploaded).toMatch(/^ATTENDEE;CN=Guest:mailto:guest@example\.invalid$/m)
    expect(uploaded).toMatch(/^TRANSP:TRANSPARENT$/m)
    expect(uploaded).toMatch(/^X-EXAMPLE-PROP:keep-me$/m)
    expect(uploaded).toMatch(/^RDATE:20270420T100000Z$/m)
  })

  it('a "this" copy gets a new item with its privacy and links; the master keeps them', async () => {
    const master = seedRemote(SERIES)
    await useCalendarStore.getState().updateRecurringEvent(master.id, { title: 'Copy' }, 'this', new Date('2027-03-08T10:00:00Z'))

    const copy = lastScoped().copyContent
    expect(copy).toMatch(/^SUMMARY:Copy$/m)
    expect(copy.split('\r\n')).toEqual(expect.arrayContaining(sharedFields))
    expect(copy).not.toMatch(/^(RDATE|ATTENDEE|X-EXAMPLE-PROP)[;:]/m)
    const masterIcs = lastScoped().masterContent
    expect(masterIcs).toMatch(/^RDATE:20270420T100000Z$/m)
    expect(masterIcs).toMatch(/^X-EXAMPLE-PROP:keep-me$/m)
  })

  it('a "this and future" edit moves later RDATEs to the new series and keeps the rest on the original', async () => {
    const master = seedRemote(SERIES)
    await useCalendarStore.getState().updateRecurringEvent(master.id, { title: 'Split' }, 'this_and_future', new Date('2027-03-15T10:00:00Z'))

    const series = lastScoped().copyContent
    expect(series.split('\r\n')).toEqual(expect.arrayContaining(sharedFields))
    expect(series).toMatch(/^RDATE:20270420T100000Z$/m)
    expect(series).not.toMatch(/^(ATTENDEE|X-EXAMPLE-PROP)[;:]/m)
    const masterIcs = lastScoped().masterContent
    expect(masterIcs).toMatch(/^RRULE:FREQ=WEEKLY;UNTIL=20270315T095959Z$/m)
    expect(masterIcs).not.toMatch(/^RDATE/m)
    expect(masterIcs).toMatch(/^X-EXAMPLE-PROP:keep-me$/m)
  })

  it('a "this and future" edit keeps earlier RDATEs on the original only', async () => {
    const master = seedRemote(SERIES.replace('RDATE:20270420T100000Z', 'RDATE:20270310T100000Z,20270420T100000Z'))
    await useCalendarStore.getState().updateRecurringEvent(master.id, { title: 'Split' }, 'this_and_future', new Date('2027-03-15T10:00:00Z'))

    expect(lastScoped().masterContent).toMatch(/^RDATE:20270310T100000Z$/m)
    expect(lastScoped().copyContent).toMatch(/^RDATE:20270420T100000Z$/m)
  })

  const WEEK_SERIES = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VEVENT',
    'UID:web03-week',
    'DTSTART;TZID=America/New_York:20260226T100000',
    'DURATION:P1W',
    'RRULE:FREQ=WEEKLY;COUNT=6',
    'SUMMARY:Week',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n')

  it('a "this" copy of a P1W occurrence across DST keeps the nominal week', async () => {
    const master = seedRemote(WEEK_SERIES)
    await useCalendarStore.getState().updateRecurringEvent(master.id, { title: 'Copy' }, 'this', new Date('2026-03-05T15:00:00Z'))

    const copy = lastScoped().copyContent
    expect(copy).toMatch(/^DTSTART;TZID=America\/New_York:20260305T100000$/m)
    expect(copy).toMatch(/^DURATION:P1W$/m)
    expect(copy).not.toMatch(/^DTEND/m)
    expect(deserializeCalendarEvent(copy).endDate.toISOString()).toBe('2026-03-12T14:00:00.000Z')
  })

  it('a "this and future" series from a P1W occurrence across DST keeps the nominal week', async () => {
    const master = seedRemote(WEEK_SERIES)
    await useCalendarStore.getState().updateRecurringEvent(master.id, { title: 'Split' }, 'this_and_future', new Date('2026-03-05T15:00:00Z'))

    const series = lastScoped().copyContent
    expect(series).toMatch(/^DTSTART;TZID=America\/New_York:20260305T100000$/m)
    expect(series).toMatch(/^DURATION:P1W$/m)
    expect(series).not.toMatch(/^DTEND/m)
    expect(lastScoped().masterContent).toMatch(/^DURATION:P1W$/m)
  })

  it('after the series length is edited, a later "this" copy uses the edited length, not the old DURATION', async () => {
    const master = seedRemote(WEEK_SERIES)
    await useCalendarStore.getState().updateEvent(master.id, { endDate: new Date('2026-02-26T17:00:00Z') })
    expect(lastUpdated()).toMatch(/^DTEND;TZID=America\/New_York:20260226T120000$/m)

    await useCalendarStore.getState().updateRecurringEvent(master.id, { title: 'Copy' }, 'this', new Date('2026-03-05T15:00:00Z'))

    const copy = lastScoped().copyContent
    expect(copy).toMatch(/^DTEND;TZID=America\/New_York:20260305T120000$/m)
    expect(copy).not.toMatch(/^DURATION/m)
  })

  it('control: a copy whose length is edited writes DTEND', async () => {
    const master = seedRemote(WEEK_SERIES)
    await useCalendarStore.getState().updateRecurringEvent(
      master.id,
      { endDate: new Date('2026-03-05T17:00:00Z') },
      'this',
      new Date('2026-03-05T15:00:00Z'),
    )

    const copy = lastScoped().copyContent
    expect(copy).toMatch(/^DTEND;TZID=America\/New_York:20260305T120000$/m)
    expect(copy).not.toMatch(/^DURATION/m)
  })

  it('a "this and future" delete drops later RDATEs from the original', async () => {
    const master = seedRemote(SERIES.replace('RDATE:20270420T100000Z', 'RDATE:20270310T100000Z,20270420T100000Z'))
    await useCalendarStore.getState().deleteRecurringEvent(master.id, 'this_and_future', new Date('2027-03-15T10:00:00Z'))

    const masterIcs = lastUpdated()
    expect(masterIcs).toMatch(/^RRULE:FREQ=WEEKLY;UNTIL=20270315T095959Z$/m)
    expect(masterIcs).toMatch(/^RDATE:20270310T100000Z$/m)
    expect(masterIcs).not.toMatch(/20270420/)
    expect(etebaseMock.state.createItem).not.toHaveBeenCalled()
  })
})

describe('useCalendarStore "this and future" split of a COUNT series (WEB-02)', () => {
  beforeEach(() => {
    resetStore()
  })

  const weekly = () => makeRecurringEvent({
    startDate: new Date('2026-06-01T09:00:00Z'),
    endDate: new Date('2026-06-01T09:30:00Z'),
    recurrenceRule: 'FREQ=WEEKLY;COUNT=5',
    timezone: 'Europe/Berlin',
  })
  const june = { start: new Date('2026-05-01T00:00:00Z'), end: new Date('2026-09-01T00:00:00Z') }
  const startsOf = (events: CalendarEvent[]) => expandEventsForRange(events, june)
    .map((e) => e.startDate.toISOString())
    .sort()

  async function splitAt(master: CalendarEvent, instance: Date, patch: Partial<CalendarEvent> = { title: 'Later' }) {
    useCalendarStore.setState({ events: [master] })
    await useCalendarStore.getState().updateRecurringEvent(master.id, patch, 'this_and_future', instance)
    const events = useCalendarStore.getState().events
    return {
      original: events.find((e) => e.id === master.id)!,
      series: events.find((e) => e.id !== master.id)!,
    }
  }

  it('gives the new series only the occurrences that were still to come', async () => {
    const master = weekly()
    const { original, series } = await splitAt(master, new Date('2026-06-15T09:00:00Z'))

    expect(original.recurrenceRule).toBe('FREQ=WEEKLY;UNTIL=20260615T085959Z')
    expect(series.recurrenceRule).toBe('FREQ=WEEKLY;COUNT=3')
    expect(startsOf([original, series])).toEqual(startsOf([master]))
    expect(startsOf([original, series])).toHaveLength(5)
  })

  it('counts an excluded occurrence before the split, as COUNT does', async () => {
    const master = weekly()
    master.exceptions = [new Date('2026-06-08T09:00:00Z')]
    const { original, series } = await splitAt(master, new Date('2026-06-22T09:00:00Z'))

    expect(series.recurrenceRule).toBe('FREQ=WEEKLY;COUNT=2')
    expect(startsOf([original, series])).toEqual(startsOf([master]))
  })

  it('control: a split at the first occurrence keeps the full COUNT', async () => {
    const master = weekly()
    const { original, series } = await splitAt(master, master.startDate)

    expect(series.recurrenceRule).toBe('FREQ=WEEKLY;COUNT=5')
    expect(startsOf([original, series])).toEqual(startsOf([master]))
  })

  it('control: an explicitly chosen new rule is kept as chosen', async () => {
    const { series } = await splitAt(weekly(), new Date('2026-06-15T09:00:00Z'), { recurrenceRule: 'FREQ=DAILY;COUNT=4' })

    expect(series.recurrenceRule).toBe('FREQ=DAILY;COUNT=4')
  })

  it('control: an open-ended or UNTIL series keeps its rule on the new series', async () => {
    const open = await splitAt(makeRecurringEvent({ recurrenceRule: 'FREQ=WEEKLY', timezone: 'Europe/Berlin' }), new Date('2026-06-15T09:00:00Z'))
    expect(open.series.recurrenceRule).toBe('FREQ=WEEKLY')

    resetStore()
    const until = await splitAt(
      makeRecurringEvent({ recurrenceRule: 'FREQ=WEEKLY;UNTIL=20260630T090000Z', timezone: 'Europe/Berlin' }),
      new Date('2026-06-15T09:00:00Z'),
    )
    expect(until.series.recurrenceRule).toBe('FREQ=WEEKLY;UNTIL=20260630T090000Z')
  })
})

describe('useCalendarStore occurrence-scoped time edits (WEB-01)', () => {
  beforeEach(() => {
    resetStore()
  })

  const weekly = () => makeRecurringEvent({
    startDate: new Date('2026-06-01T09:00:00Z'),
    endDate: new Date('2026-06-01T09:30:00Z'),
    recurrenceRule: 'FREQ=WEEKLY;COUNT=5',
    timezone: 'UTC',
  })
  const june = { start: new Date('2026-05-01T00:00:00Z'), end: new Date('2026-09-01T00:00:00Z') }
  const startsOf = (events: CalendarEvent[]) => expandEventsForRange(events, june)
    .map((e) => e.startDate.toISOString())
    .sort()

  it.each(['this', 'this_and_future'] as const)('%s: an occurrence-dated time patch moves only that occurrence onward', async (scope) => {
    const master = weekly()
    useCalendarStore.setState({ events: [master] })
    // The patch the edit dialog builds for the 15 June occurrence moved from 09:00 to 10:00.
    await useCalendarStore.getState().updateRecurringEvent(master.id, {
      startDate: new Date('2026-06-15T10:00:00Z'),
      endDate: new Date('2026-06-15T10:30:00Z'),
    }, scope, new Date('2026-06-15T09:00:00Z'))

    const starts = startsOf(useCalendarStore.getState().events)
    expect(starts).toEqual(scope === 'this'
      ? ['2026-06-01T09:00:00.000Z', '2026-06-08T09:00:00.000Z', '2026-06-15T10:00:00.000Z', '2026-06-22T09:00:00.000Z', '2026-06-29T09:00:00.000Z']
      : ['2026-06-01T09:00:00.000Z', '2026-06-08T09:00:00.000Z', '2026-06-15T10:00:00.000Z', '2026-06-22T10:00:00.000Z', '2026-06-29T10:00:00.000Z'])
  })
})

describe('useCalendarStore moves a repeating event to another day', () => {
  beforeEach(resetStore)

  const HOUR = 3_600_000
  const summer = { start: new Date('2026-05-01T00:00:00Z'), end: new Date('2026-09-01T00:00:00Z') }
  const series = (recurrenceRule: string, overrides?: Partial<CalendarEvent>) => {
    const startDate = overrides?.startDate ?? new Date('2026-06-03T09:00:00Z') // a Wednesday
    return makeRecurringEvent({ timezone: 'UTC', recurrenceRule, startDate, endDate: new Date(+startDate + HOUR / 2), ...overrides })
  }
  /** Moves the series start by `hours`, as the editor does for "All events". */
  async function moveAll(master: CalendarEvent, hours: number) {
    useCalendarStore.setState({ events: [master] })
    await useCalendarStore.getState().updateRecurringEvent(master.id, {
      startDate: new Date(+master.startDate + hours * HOUR),
      endDate: new Date(+master.endDate + hours * HOUR),
    }, 'all', master.startDate)
    return useCalendarStore.getState().events[0]!
  }
  const starts = (events: CalendarEvent[]) => expandEventsForRange(events, summer).map((e) => e.startDate.toISOString().slice(0, 16)).sort()
  const at9 = (...days: string[]) => days.map((day) => `2026-${day}T09:00`)

  it.each([
    ['one weekday', 'FREQ=WEEKLY;BYDAY=WE;COUNT=3', 'FREQ=WEEKLY;BYDAY=TH;COUNT=3', ['06-04', '06-11', '06-18']],
    ['one weekday every two weeks', 'FREQ=WEEKLY;INTERVAL=2;BYDAY=WE;COUNT=3', 'FREQ=WEEKLY;INTERVAL=2;BYDAY=TH;COUNT=3', ['06-04', '06-18', '07-02']],
    ['no named weekday', 'FREQ=WEEKLY;COUNT=3', 'FREQ=WEEKLY;COUNT=3', ['06-04', '06-11', '06-18']],
    ['a monthly date', 'FREQ=MONTHLY;COUNT=3', 'FREQ=MONTHLY;COUNT=3', ['06-04', '07-04', '08-04']],
    ['an end time', 'FREQ=WEEKLY;BYDAY=WE;UNTIL=20260617T235959Z', 'FREQ=WEEKLY;BYDAY=TH;UNTIL=20260618T235959Z', ['06-04', '06-11', '06-18']],
    ['an empty end from an import', 'FREQ=WEEKLY;BYDAY=WE;COUNT=3;UNTIL=', 'FREQ=WEEKLY;BYDAY=TH;COUNT=3;UNTIL=', ['06-04', '06-11', '06-18']],
    ['an end time and no named weekday', 'FREQ=WEEKLY;UNTIL=20260617T090000Z', 'FREQ=WEEKLY;UNTIL=20260618T090000Z', ['06-04', '06-11', '06-18']],
  ])('all events, one day later: %s', async (_name, rule, expectedRule, days) => {
    const moved = await moveAll(series(rule), 24)
    expect(moved.recurrenceRule).toBe(expectedRule)
    expect(starts([moved])).toEqual(at9(...days))
  })

  it.each([
    ['later than the end time', 'UNTIL=20260617T090000Z', 24 + 5, ['2026-06-04T14:00', '2026-06-11T14:00', '2026-06-18T14:00']],
    ['earlier than a cut-off date', 'UNTIL=20260624T085959Z', 24 - 3, ['2026-06-04T06:00', '2026-06-11T06:00', '2026-06-18T06:00']],
  ])('keeps the number of events when the new time is %s', async (_name, until, hours, expected) => {
    const master = series(`FREQ=WEEKLY;BYDAY=WE;${until}`)
    expect(starts([master])).toHaveLength(3)
    expect(starts([await moveAll(master, hours)])).toEqual(expected)
  })

  it('moves an all-day series with its last day', async () => {
    const master = series('FREQ=WEEKLY;BYDAY=WE;UNTIL=20260617', {
      allDay: true, timezone: undefined, startDate: new Date(2026, 5, 3), endDate: new Date(2026, 5, 4),
    })
    const moved = await moveAll(master, 24)
    expect(moved.recurrenceRule).toBe('FREQ=WEEKLY;BYDAY=TH;UNTIL=20260618')
    expect(expandEventsForRange([moved], summer).map((e) => e.startDate.getDate())).toEqual([4, 11, 18])
  })

  it.each([
    // Wednesday 08:00 in Auckland is Tuesday in UTC.
    ['the zone of the series', 'Pacific/Auckland', '2026-06-02T20:00:00Z', 24, 'WE', 'TH'],
    // The day changes in Auckland, not in UTC.
    ['a day change UTC does not have', 'Pacific/Auckland', '2026-06-03T10:00:00Z', 4, 'WE', 'TH'],
    // The day changes in UTC, not in Auckland.
    ['a day change only UTC has', 'Pacific/Auckland', '2026-06-02T20:00:00Z', 6, 'WE', 'WE'],
    ['a week back over Sunday', 'Europe/Berlin', '2026-06-03T09:00:00Z', -72, 'WE', 'SU'],
  ])('reads the weekday in %s', async (_name, timezone, start, hours, from, to) => {
    const startDate = new Date(start)
    const moved = await moveAll(series(`FREQ=WEEKLY;BYDAY=${from};COUNT=3`, { timezone, startDate }), hours)
    expect(moved.recurrenceRule).toBe(`FREQ=WEEKLY;BYDAY=${to};COUNT=3`)
    const first = +startDate + hours * HOUR
    expect(starts([moved])).toEqual([0, 7, 14].map((days) => new Date(first + days * 24 * HOUR).toISOString().slice(0, 16)))
  })

  it('keeps removed and changed dates on their events', async () => {
    const event = seedRemote([
      'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Other Client//EN',
      'BEGIN:VEVENT', 'UID:moved-series', 'DTSTART;TZID=Europe/Berlin:20260603T100000', 'DTEND;TZID=Europe/Berlin:20260603T110000',
      'RRULE:FREQ=WEEKLY;BYDAY=WE;COUNT=4', 'EXDATE;TZID=Europe/Berlin:20260610T100000', 'SUMMARY:Weekly', 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:moved-series', 'RECURRENCE-ID;TZID=Europe/Berlin:20260617T100000',
      'DTSTART;TZID=Europe/Berlin:20260619T150000', 'DTEND;TZID=Europe/Berlin:20260619T160000', 'SUMMARY:Changed', 'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n'))
    expect(starts([event])).toEqual(['2026-06-03T08:00', '2026-06-19T13:00', '2026-06-24T08:00'])

    await moveAll(event, 24)

    const saved = deserializeCalendarEvent(lastUpdated())
    expect(starts([saved])).toEqual(['2026-06-04T08:00', '2026-06-19T13:00', '2026-06-25T08:00'])
  })

  it('this and all future events: the new part moves to the new weekday and keeps its last event', async () => {
    const master = series('FREQ=WEEKLY;BYDAY=WE;UNTIL=20260624T090000Z')
    useCalendarStore.setState({ events: [master] })
    await useCalendarStore.getState().updateRecurringEvent(master.id, {
      startDate: new Date('2026-06-18T09:00:00Z'), endDate: new Date('2026-06-18T09:30:00Z'),
    }, 'this_and_future', new Date('2026-06-17T09:00:00Z'))
    expect(starts(useCalendarStore.getState().events)).toEqual(at9('06-03', '06-10', '06-18', '06-25'))
  })

  it('a whole-week move keeps several weekdays and moves the end along', async () => {
    const moved = await moveAll(series('FREQ=WEEKLY;BYDAY=MO,WE,FR;UNTIL=20260608T090000Z'), 7 * 24)
    expect(moved.recurrenceRule).toBe('FREQ=WEEKLY;BYDAY=MO,WE,FR;UNTIL=20260615T090000Z')
    expect(starts([moved])).toEqual(at9('06-10', '06-12', '06-15'))
  })

  it.each([
    ['all', '06-10', '06-11', ['06-01', '06-04', '06-05', '06-08', '06-11', '06-12', '06-15']],
    ['this_and_future', '06-10', '06-11', ['06-01', '06-03', '06-05', '06-08', '06-11', '06-12', '06-15']],
    // Onto a weekday the series already has: one event on that day.
    ['all', '06-10', '06-12', ['06-01', '06-05', '06-08', '06-12', '06-15']],
    // Back onto a date that stays in the earlier part: not listed twice.
    ['this_and_future', '06-10', '06-08', ['06-01', '06-03', '06-05', '06-08', '06-12', '06-15']],
    // The earlier part keeps its 8 June, and the new one does not add another 10 June.
    ['this_and_future', '06-12', '06-09', ['06-01', '06-03', '06-05', '06-08', '06-09', '06-10', '06-15']],
  ] as const)('%s: moves only the weekday of the moved event (%s to %s)', async (scope, from, to, expected) => {
    const master = series('FREQ=WEEKLY;BYDAY=MO,WE,FR;UNTIL=20260615T235959Z', { startDate: new Date('2026-06-01T09:00:00Z') })
    useCalendarStore.setState({ events: [master] })
    const slot = new Date(`2026-${from}T09:00:00Z`)
    const dropped = new Date(`2026-${to}T09:00:00Z`)
    // "All events" carries the series start moved by the same days, "this and future" the new date.
    const startDate = scope === 'all' ? new Date(+master.startDate + +dropped - +slot) : dropped
    await useCalendarStore.getState().updateRecurringEvent(master.id, { startDate, endDate: new Date(+startDate + HOUR / 2) }, scope, slot)
    expect(starts(useCalendarStore.getState().events)).toEqual(at9(...expected))
  })

  describe('a series cut on 17 June keeps its dates when its time changes', () => {
    const cutSeries = async (over: Partial<CalendarEvent> = {}) => {
      const master = seedRemote(serializeCalendarEvent(series('FREQ=WEEKLY;BYDAY=WE', over)))
      await useCalendarStore.getState().deleteRecurringEvent(master.id, 'this_and_future', new Date('2026-06-17T09:00:00Z'))
      return useCalendarStore.getState().events[0]!
    }
    const retime = async (event: CalendarEvent, hours: number, scope: 'all' | 'this_and_future' = 'all', slot = event.startDate, patch: Partial<CalendarEvent> = {}) => {
      const startDate = new Date(+slot + hours * HOUR)
      await useCalendarStore.getState().updateRecurringEvent(event.id, { startDate, endDate: new Date(+startDate + HOUR / 2), ...patch }, scope, slot)
      return starts(useCalendarStore.getState().events)
    }

    it.each([['earlier', -1, 'T08:00'], ['later', 3, 'T12:00']])('all events, %s', async (_name, hours, time) => {
      expect(await retime(await cutSeries(), hours)).toEqual([`2026-06-03${time}`, `2026-06-10${time}`])
    })

    it('this and all future events, earlier', async () => {
      expect(await retime(await cutSeries(), -1, 'this_and_future', new Date('2026-06-10T09:00:00Z'))).toEqual(['2026-06-03T09:00', '2026-06-10T08:00'])
    })

    it('in a zone further east', async () => {
      const event = await cutSeries({ timezone: 'Europe/Berlin' })
      // 11:00 in Berlin becomes 11:00 in Tokyo.
      expect(await retime(event, -7, 'all', event.startDate, { timezone: 'Asia/Tokyo' })).toEqual(['2026-06-03T02:00', '2026-06-10T02:00'])
    })

    it('an end on the last event itself still lets it in at a later time', async () => {
      const event = series('FREQ=WEEKLY;BYDAY=WE;UNTIL=20260610T090000Z')
      useCalendarStore.setState({ events: [event] })
      expect(await retime(event, 2)).toEqual(['2026-06-03T11:00', '2026-06-10T11:00'])
    })

    it('an end at the close of a day stays as chosen', async () => {
      const event = series('FREQ=WEEKLY;BYDAY=WE;UNTIL=20260610T235959Z')
      useCalendarStore.setState({ events: [event] })
      await retime(event, 2)
      expect(useCalendarStore.getState().events[0]!.recurrenceRule).toBe('FREQ=WEEKLY;BYDAY=WE;UNTIL=20260610T235959Z')
    })
  })

  it('this and all future events: each part has its share of a number of events', async () => {
    const master = series('FREQ=WEEKLY;BYDAY=MO,WE,FR;COUNT=7', { startDate: new Date('2026-06-01T09:00:00Z') })
    useCalendarStore.setState({ events: [master] })
    await useCalendarStore.getState().updateRecurringEvent(master.id, {
      startDate: new Date('2026-06-11T09:00:00Z'), endDate: new Date('2026-06-11T09:30:00Z'),
    }, 'this_and_future', new Date('2026-06-10T09:00:00Z'))
    expect(starts(useCalendarStore.getState().events)).toEqual(at9('06-01', '06-03', '06-05', '06-08', '06-11', '06-12', '06-15'))
  })

  it.each([
    ['FREQ=DAILY;COUNT=7', '06-02', '06-04', ['06-01', '06-02', '06-03', '06-04', '06-05', '06-06']],
    ['FREQ=DAILY;COUNT=7', '06-02', '06-06', ['06-01', '06-02', '06-03', '06-04', '06-05', '06-06']],
    ['FREQ=WEEKLY;BYDAY=MO;COUNT=6', '06-08', '06-29', ['06-01', '06-08', '06-15', '06-22', '06-29']],
    ['FREQ=WEEKLY;BYDAY=MO,WE;COUNT=7', '06-08', '06-15', ['06-01', '06-03', '06-08', '06-10', '06-15', '06-17']],
  ] as const)('keeps dates unique after splitting %s back onto removed date %s from %s', async (rule, target, cut, expected) => {
    const date = (day: string) => new Date(`2026-${day}T09:00:00Z`)
    const master = series(rule, { startDate: date('06-01'), exceptions: [date(target)] })
    useCalendarStore.setState({ events: [master] })
    await useCalendarStore.getState().updateRecurringEvent(master.id, {
      startDate: date(target), endDate: new Date(+date(target) + HOUR / 2),
    }, 'this_and_future', date(cut))
    const reloaded = useCalendarStore.getState().events.map(event => deserializeCalendarEvent(serializeCalendarEvent(event)))
    expect(starts(reloaded)).toEqual(at9(...expected))
  })

  it.each([
    ['cancelled there', ['DTSTART;TZID=Europe/Berlin:20260608T100000', 'STATUS:CANCELLED'], ['06-08']],
    ['moved away from there', ['DTSTART;TZID=Europe/Berlin:20260607T100000'], ['06-07', '06-08']],
    ['only renamed there', ['DTSTART;TZID=Europe/Berlin:20260608T100000', 'SUMMARY:Renamed'], ['06-08']],
  ])('this and all future events: moved back onto a day whose own date was %s', async (_name, lines, around) => {
    const master = seedRemote([
      'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Other Client//EN',
      'BEGIN:VEVENT', 'UID:back', 'DTSTART;TZID=Europe/Berlin:20260601T100000', 'DTEND;TZID=Europe/Berlin:20260601T110000',
      'RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR;UNTIL=20260619T215959Z', 'SUMMARY:Days', 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:back', 'RECURRENCE-ID;TZID=Europe/Berlin:20260608T100000', ...lines, 'END:VEVENT',
      'END:VCALENDAR', '',
    ].join('\r\n'))
    await useCalendarStore.getState().updateRecurringEvent(master.id, {
      startDate: new Date('2026-06-08T08:00:00Z'), endDate: new Date('2026-06-08T09:00:00Z'),
    }, 'this_and_future', new Date('2026-06-10T08:00:00Z'))
    // The moved event shows there exactly once.
    expect(starts(useCalendarStore.getState().events).map((start) => start.slice(5, 10)))
      .toEqual(['06-01', '06-03', '06-05', ...around, '06-12', '06-15', '06-19'])
  })

  it('saves removed and changed dates with their own weekday', async () => {
    const event = seedRemote([
      'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Other Client//EN',
      'BEGIN:VEVENT', 'UID:days', 'DTSTART;TZID=Europe/Berlin:20260601T100000', 'DTEND;TZID=Europe/Berlin:20260601T110000',
      'RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR;COUNT=9', 'EXDATE;TZID=Europe/Berlin:20260603T100000,20260605T100000', 'SUMMARY:Days', 'END:VEVENT',
      ...['20260610', '20260612'].flatMap((day) => [
        'BEGIN:VEVENT', 'UID:days', `RECURRENCE-ID;TZID=Europe/Berlin:${day}T100000`,
        `DTSTART;TZID=Europe/Berlin:${day}T150000`, `DTEND;TZID=Europe/Berlin:${day}T160000`, 'SUMMARY:Changed', 'END:VEVENT',
      ]),
      'END:VCALENDAR',
    ].join('\r\n'))
    await useCalendarStore.getState().updateRecurringEvent(event.id, {
      startDate: new Date('2026-06-02T08:00:00Z'), endDate: new Date('2026-06-02T09:00:00Z'),
    }, 'all', new Date('2026-06-17T08:00:00Z'))

    const saved = lastUpdated()
    expect(saved).toContain('DTSTART;TZID=Europe/Berlin:20260601T100000')
    expect(saved).toContain('RRULE:FREQ=WEEKLY;BYDAY=MO,TH,FR;COUNT=9')
    expect(saved).toContain('EXDATE;TZID=Europe/Berlin:20260604T100000,20260605T100000')
    expect(saved.match(/^RECURRENCE-ID.*$/gm)!.map((line) => line.trim().split(':')[1])).toEqual(['20260611T100000', '20260612T100000'])
    // The changed dates keep the times they were changed to.
    expect(starts([deserializeCalendarEvent(saved)])).toEqual([
      '2026-06-01T08:00', '2026-06-08T08:00', '2026-06-10T13:00', '2026-06-12T13:00', '2026-06-15T08:00', '2026-06-18T08:00', '2026-06-19T08:00',
    ])
  })

  it('an end the user chose in the same edit is kept', async () => {
    const master = series('FREQ=WEEKLY;BYDAY=WE;UNTIL=20260617T235959Z')
    useCalendarStore.setState({ events: [master] })
    await useCalendarStore.getState().updateRecurringEvent(master.id, {
      startDate: new Date('2026-06-04T09:00:00Z'), endDate: new Date('2026-06-04T09:30:00Z'),
      recurrenceRule: 'FREQ=WEEKLY;BYDAY=WE;UNTIL=20260630T235959Z',
    }, 'all', master.startDate)
    expect(useCalendarStore.getState().events[0]!.recurrenceRule).toBe('FREQ=WEEKLY;BYDAY=TH;UNTIL=20260630T235959Z')
  })

  it('control: a time change on the same day leaves the rule as written', async () => {
    const rule = 'FREQ=WEEKLY;BYDAY=WE;UNTIL=20260617T235959Z'
    expect((await moveAll(series(rule), 2)).recurrenceRule).toBe(rule)
  })
})

describe('useCalendarStore.createEvent outcome (WEB-04)', () => {
  beforeEach(() => {
    resetStore()
    toastMock.showErrorToast.mockReset()
  })

  const input = { title: 'New', startDate: new Date('2026-06-01T09:00:00Z'), endDate: new Date('2026-06-01T10:00:00Z'), calendarId: 'cal-1' }

  it('without an account, rejects as never sent and lists nothing', async () => {
    await expect(useCalendarStore.getState().createEvent(input)).rejects.toMatchObject({ name: 'CalendarSaveError', unconfirmed: false })
    expect(useCalendarStore.getState().events).toEqual([])
    expect(etebaseMock.state.createItem).not.toHaveBeenCalled()
  })

  it('when the create is refused or fails, rejects as unconfirmed and removes the temporary event', async () => {
    etebaseMock.state.account = {}
    etebaseMock.state.createItem.mockResolvedValue(null)
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    await expect(useCalendarStore.getState().createEvent(input)).rejects.toMatchObject({ name: 'CalendarSaveError', unconfirmed: true })
    expect(useCalendarStore.getState().events).toEqual([])
    errorSpy.mockRestore()
  })

  it('when the create throws, rejects as unconfirmed and removes the temporary event', async () => {
    etebaseMock.state.account = {}
    etebaseMock.state.createItem.mockRejectedValue(new Error('boom'))
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    await expect(useCalendarStore.getState().createEvent(input)).rejects.toMatchObject({ name: 'CalendarSaveError', unconfirmed: true })
    expect(useCalendarStore.getState().events).toEqual([])
    errorSpy.mockRestore()
  })

  it('control: a confirmed create resolves and lists the event under its item id', async () => {
    etebaseMock.state.account = {}
    etebaseMock.state.createItem.mockResolvedValue('remote-1')

    await expect(useCalendarStore.getState().createEvent(input)).resolves.toMatchObject({ id: 'remote-1', title: 'New' })
    expect(useCalendarStore.getState().events.map((e) => e.id)).toEqual(['remote-1'])
  })

  it('control: a create held in the offline queue resolves and keeps the event listed', async () => {
    await resetRealOfflineQueue()
    offlineAccount()

    const created = await useCalendarStore.getState().createEvent(input)

    expect(useCalendarStore.getState().events.map((e) => e.id)).toEqual([created.id])
    await expectOwnedQueueEntry('create', 'calendar')
  })
})

describe('useCalendarStore keeps VTIMEZONE blocks and overrides of a series', () => {
  const VTIMEZONE = [
    'BEGIN:VTIMEZONE', 'TZID:Europe/Berlin',
    'BEGIN:STANDARD', 'DTSTART:19701025T030000', 'TZOFFSETFROM:+0200', 'TZOFFSETTO:+0100', 'END:STANDARD',
    'END:VTIMEZONE',
  ]
  const OVERRIDE = [
    'BEGIN:VEVENT', 'UID:override-series',
    'RECURRENCE-ID;TZID=Europe/Berlin:20270315T100000',
    'DTSTART;TZID=Europe/Berlin:20270315T150000', 'DTEND;TZID=Europe/Berlin:20270315T160000',
    'SUMMARY:Moved', 'END:VEVENT',
  ]
  const ITEM = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Other Client//EN',
    ...VTIMEZONE,
    'BEGIN:VEVENT', 'UID:override-series',
    'DTSTART;TZID=Europe/Berlin:20270301T100000', 'DTEND;TZID=Europe/Berlin:20270301T110000',
    'RRULE:FREQ=WEEKLY;COUNT=4', 'SUMMARY:Weekly', 'END:VEVENT',
    ...OVERRIDE,
    'END:VCALENDAR',
  ].join('\r\n')

  beforeEach(() => {
    resetStore()
  })

  it('a title edit uploads the VTIMEZONE and the override unchanged', async () => {
    const event = seedRemote(ITEM)
    await useCalendarStore.getState().updateEvent(event.id, { title: 'Weekly v2' })

    const uploaded = lastUpdated()
    expect(uploaded).toMatch(/^SUMMARY:Weekly v2$/m)
    expect(uploaded).toContain(VTIMEZONE.join('\r\n'))
    expect(uploaded).toContain(OVERRIDE.join('\r\n'))
  })

  it('an "all events" start-time edit keeps the override for its date, at its own time', async () => {
    const event = seedRemote(ITEM)
    await useCalendarStore.getState().updateRecurringEvent(event.id, {
      startDate: new Date('2027-03-01T10:00:00Z'),
      endDate: new Date('2027-03-01T11:00:00Z'),
    }, 'all', event.startDate)

    const uploaded = lastUpdated()
    expect(uploaded).toContain(VTIMEZONE.join('\r\n'))
    expect(uploaded).toContain(OVERRIDE.join('\r\n').replace('RECURRENCE-ID;TZID=Europe/Berlin:20270315T100000', 'RECURRENCE-ID;TZID=Europe/Berlin:20270315T110000'))
  })

  describe('a series with a moved and a cancelled date', () => {
    /** Weekly at 10:00 from 1 March 2027: the 15th is moved to the 17th at 15:00, the 22nd is cancelled. */
    const item = (tzid: string) => {
      const at = (name: string, value: string) => (tzid ? `${name};TZID=${tzid}:${value}` : `${name}:${value}`)
      return [
        'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Other Client//EN',
        'BEGIN:VEVENT', 'UID:changed-dates', at('DTSTART', '20270301T100000'), at('DTEND', '20270301T110000'),
        'RRULE:FREQ=WEEKLY;COUNT=5', 'SUMMARY:Weekly', 'END:VEVENT',
        'BEGIN:VEVENT', 'UID:changed-dates', at('RECURRENCE-ID', '20270315T100000'),
        at('DTSTART', '20270317T150000'), at('DTEND', '20270317T160000'), 'SUMMARY:Moved', 'END:VEVENT',
        'BEGIN:VEVENT', 'UID:changed-dates', at('RECURRENCE-ID', '20270322T100000'),
        at('DTSTART', '20270322T100000'), 'STATUS:CANCELLED', 'END:VEVENT',
        'END:VCALENDAR',
      ].join('\r\n')
    }
    const HOUR = 3_600_000
    const shown = (...contents: string[]) => expandEventsForRange(
      contents.map((content) => deserializeCalendarEvent(content)), { start: new Date(2027, 1, 1), end: new Date(2027, 4, 1) },
    ).sort((a, b) => +a.startDate - +b.startDate)
    const days = (events: ReturnType<typeof shown>, timeZone = 'Europe/Berlin') =>
      events.map((entry) => Number(entry.startDate.toLocaleDateString('en-US', { day: 'numeric', timeZone })))

    it('does not fill months without a 31st when moving May 31 to May 28', async () => {
      const event = seedRemote(['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:monthly',
        'DTSTART:20270101T100000Z', 'DTEND:20270101T110000Z', 'SUMMARY:Monthly',
        'RRULE:FREQ=MONTHLY;BYMONTHDAY=1,31;COUNT=8', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n'))
      await useCalendarStore.getState().updateRecurringEvent(event.id, {
        startDate: new Date(+event.startDate - 72 * HOUR), endDate: new Date(+event.endDate - 72 * HOUR),
      }, 'all', new Date('2027-05-31T10:00:00Z'))
      const saved = deserializeCalendarEvent(lastUpdated())
      const dates = expandEventsForRange([saved], { start: new Date('2027-01-01'), end: new Date('2028-01-01') })
      expect(dates.map(e => e.startDate.toISOString().slice(5, 10)))
        .toEqual(['01-01', '01-28', '02-01', '03-01', '03-28', '04-01', '05-01', '05-28'])
    })

    it('keeps moved and cancelled dates after splitting an all-day series into timed events', async () => {
      const source = item('').replace(/(DTSTART|DTEND|RECURRENCE-ID):(\d{8})T\d{6}/g, '$1;VALUE=DATE:$2')
        .replace('DTEND;VALUE=DATE:20270301', 'DTEND;VALUE=DATE:20270302')
        .replace('DTEND;VALUE=DATE:20270317', 'DTEND;VALUE=DATE:20270318')
      const event = seedRemote(source)
      await useCalendarStore.getState().updateRecurringEvent(event.id, {
        allDay: false, floating: true, recurrenceRule: 'FREQ=WEEKLY;COUNT=3',
        startDate: new Date(2027, 2, 8, 10), endDate: new Date(2027, 2, 8, 11),
      }, 'this_and_future', new Date(2027, 2, 8))
      const { masterContent, copyContent } = lastScoped()
      const after = shown(masterContent, copyContent)
      expect(after.map(e => e.startDate.getDate())).toEqual([1, 8, 17])
      expect(copyContent).toContain('RECURRENCE-ID:20270322T100000')
      expect(after[2]!.title).toBe('Moved')
    })

    it.each([['zoned', 'Europe/Berlin'], ['Windows zone', 'W. Europe Standard Time'], ['floating', '']])('all events, %s: a new time keeps both', async (_name, tzid) => {
      const event = seedRemote(item(tzid))
      const zone = tzid ? 'Europe/Berlin' : Intl.DateTimeFormat().resolvedOptions().timeZone
      expect(days(shown(item(tzid)), zone)).toEqual([1, 8, 17, 29])
      await useCalendarStore.getState().updateRecurringEvent(event.id, {
        startDate: new Date(+event.startDate + HOUR), endDate: new Date(+event.endDate + HOUR),
      }, 'all', event.startDate)

      const after = shown(lastUpdated())
      expect(days(after, zone)).toEqual([1, 8, 17, 29])
      expect(+after[2]!.startDate).toBe(+shown(item(tzid))[2]!.startDate)
    })

    it('all events: a new time zone keeps both', async () => {
      const event = seedRemote(item('Europe/Berlin'))
      await useCalendarStore.getState().updateRecurringEvent(event.id, {
        timezone: 'America/New_York', startDate: new Date('2027-03-01T15:00:00Z'), endDate: new Date('2027-03-01T16:00:00Z'),
      }, 'all', event.startDate)

      expect(shown(lastUpdated()).map((entry) => entry.startDate.toISOString().slice(0, 16)))
        .toEqual(['2027-03-01T15:00', '2027-03-08T15:00', '2027-03-17T14:00', '2027-03-29T14:00'])
    })

    it.each([
      ['another place', {}, [1, 8, 17, 29]],
      ['a new time', { startDate: new Date('2027-03-08T11:00:00Z'), endDate: new Date('2027-03-08T12:00:00Z') }, [1, 8, 17, 29]],
      // The dates that were not changed move from Monday to Tuesday.
      ['a new day', { startDate: new Date('2027-03-09T09:00:00Z'), endDate: new Date('2027-03-09T10:00:00Z') }, [1, 9, 17, 30]],
    ])('this and all future events, %s: the new series keeps both', async (_name, times, expected) => {
      const event = seedRemote(item('Europe/Berlin').replace('SUMMARY:Moved', 'SUMMARY:Moved\r\nORGANIZER:mailto:host@example.com\r\nATTENDEE:mailto:guest@example.com'))
      await useCalendarStore.getState().updateRecurringEvent(event.id, { ...times, location: 'Room 2' }, 'this_and_future', new Date('2027-03-08T09:00:00Z'))

      const { masterContent, copyContent } = lastScoped()
      const after = shown(masterContent, copyContent)
      expect(days(after)).toEqual(expected)
      expect(after[2]).toMatchObject({ title: 'Moved', location: 'Room 2', startDate: new Date('2027-03-17T14:00:00Z') })
      expect(masterContent).not.toMatch(/^RECURRENCE-ID/m)
      expect(copyContent).not.toMatch(/^(UID:changed-dates|ORGANIZER|ATTENDEE)/m)
    })

    it.each([
      ['COUNT=1', [1, 8]],
      ['UNTIL=20270308T235959Z', [1, 8]],
      ['COUNT=2', [1, 8, 17]],
      ['UNTIL=20270315T090000Z', [1, 8, 17]],
    ] as const)('shortened split %s keeps changes by original date after reload', async (end, expected) => {
      const event = seedRemote(item('Europe/Berlin'))
      await useCalendarStore.getState().updateRecurringEvent(event.id, { recurrenceRule: `FREQ=WEEKLY;${end}` }, 'this_and_future', new Date('2027-03-08T09:00:00Z'))

      const { masterContent, copyContent } = lastScoped()
      expect(days(shown(masterContent, copyContent))).toEqual(expected)
      expect(masterContent).not.toMatch(/^RECURRENCE-ID/m)
      expect(copyContent.match(/^RECURRENCE-ID.*$/gm) ?? []).toEqual(
        expected.length === 3 ? ['RECURRENCE-ID;TZID=Europe/Berlin:20270315T100000'] : [],
      )
    })

    it.each([
      ['UNTIL=20570301T235959Z', true],
      ['UNTIL=20550301T235959Z', false],
      ['COUNT=10000', false],
      ['COUNT=12000', true],
    ] as const)('shortened split %s checks the end without losing dates beyond the expansion limit', async (end, kept) => {
      // A Monday within the original weekly expansion, but beyond 10,000 daily periods.
      const raw = item('Europe/Berlin')
        .replace('FREQ=WEEKLY;COUNT=5', 'FREQ=WEEKLY;UNTIL=20600301T235959Z')
        .replace('20270315T', '20560313T')
        .replaceAll('20270317T', '20560317T')
      const event = seedRemote(raw)
      await useCalendarStore.getState().updateRecurringEvent(event.id, {
        recurrenceRule: `FREQ=DAILY;${end}`,
      }, 'this_and_future', new Date('2027-03-08T09:00:00Z'))

      const reloaded = deserializeCalendarEvent(lastScoped().copyContent)
      expect(reloaded.overrides?.some((block) => block.includes('SUMMARY:Moved'))).toBe(kept)
    })

    it.each([
      ['2027-03-08', 'Europe/Berlin', '100000'],
      ['2027-03-09', 'Europe/Berlin', '100000'],
      ['2027-03-08', 'Europe/London', '090000'],
    ] as const)('a split moved to %s in %s keeps a changed RDATE at its explicit slot', async (day, timezone, time) => {
      const original = item('Europe/Berlin')
        .replace('SUMMARY:Weekly', 'RDATE;TZID=Europe/Berlin:20270316T100000\r\nSUMMARY:Weekly')
        .replace('20270315T', '20270316T')
      const event = seedRemote(original)
      await useCalendarStore.getState().updateRecurringEvent(event.id, {
        recurrenceRule: 'FREQ=WEEKLY;COUNT=1',
        timezone, startDate: new Date(day + 'T11:00:00Z'), endDate: new Date(day + 'T12:00:00Z'),
      }, 'this_and_future', new Date('2027-03-08T09:00:00Z'))

      const { masterContent, copyContent } = lastScoped()
      expect(copyContent).toContain(`RECURRENCE-ID;TZID=${timezone}:20270316T${time}`)
      expect(shown(masterContent, copyContent).at(-1)?.title).toBe('Moved')
    })

    it('a split keeps changes to times generated by an unsupported BYHOUR selector', async () => {
      const raw = item('Europe/Berlin')
        .replace('FREQ=WEEKLY;COUNT=5', 'FREQ=DAILY;BYHOUR=10,15;COUNT=50')
        .replace('20270315T100000', '20270315T150000')
      const event = seedRemote(raw)
      await useCalendarStore.getState().updateRecurringEvent(event.id, {
        recurrenceRule: 'FREQ=DAILY;BYHOUR=10,15;COUNT=30',
      }, 'this_and_future', new Date('2027-03-08T09:00:00Z'))
      expect(lastScoped().copyContent).toContain('SUMMARY:Moved')
    })

    it.each([
      ['timed', 'RECURRENCE-ID;VALUE=DATE:20270315', 3],
      ['timed', 'RECURRENCE-ID:20270315', 4],
      ['all-day', 'RECURRENCE-ID:20270315T100000Z', 3],
    ] as const)('refuses a split when a %s series has a mismatched %s', async (kind, id, count) => {
      const original = item('Europe/Berlin')
        .replace('RECURRENCE-ID;TZID=Europe/Berlin:20270315T100000', id)
        .replace('SUMMARY:Moved', 'SUMMARY:Moved\r\nDESCRIPTION:Only on the changed appointment')
      const raw = kind === 'timed' ? original : original
        .replace('DTSTART;TZID=Europe/Berlin:20270301T100000', 'DTSTART;VALUE=DATE:20270301')
        .replace('DTEND;TZID=Europe/Berlin:20270301T110000', 'DTEND;VALUE=DATE:20270302')
        .replaceAll(';TZID=Europe/Berlin:20270322T100000', ';VALUE=DATE:20270322')
      const event = seedRemote(raw)
      const before = serializeCalendarEvent(event)
      expect(before).toContain('DESCRIPTION:Only on the changed appointment')
      const split = event.allDay ? new Date(2027, 2, 8) : new Date('2027-03-08T09:00:00Z')
      const result = await useCalendarStore.getState().updateRecurringEvent(event.id, {
        recurrenceRule: `FREQ=WEEKLY;COUNT=${count}`,
      }, 'this_and_future', split)

      expect(result).toBe('unsafe-split')
      expect(etebaseMock.state.saveScopedCalendarEdit).not.toHaveBeenCalled()
      expect(useCalendarStore.getState().events.map((entry) => serializeCalendarEvent(entry))).toEqual([before])
    })

    it.each(['edit', 'delete'] as const)('rejects a split onto another changed date before either write, then allows a single %s', async (action) => {
      const original = item('Europe/Berlin')
        .replace('SUMMARY:Weekly', 'RDATE;TZID=Europe/Berlin:20270316T100000\r\nSUMMARY:Weekly')
        .replace('END:VCALENDAR', [
          'BEGIN:VEVENT', 'UID:changed-dates', 'RECURRENCE-ID;TZID=Europe/Berlin:20270316T100000',
          'DTSTART;TZID=Europe/Berlin:20270318T120000', 'DTEND;TZID=Europe/Berlin:20270318T130000',
          'SUMMARY:Added', 'END:VEVENT', 'END:VCALENDAR',
        ].join('\r\n'))
      const event = seedRemote(original)
      const before = serializeCalendarEvent(event)
      const result = await useCalendarStore.getState().updateRecurringEvent(event.id, {
        startDate: new Date('2027-03-09T09:00:00Z'), endDate: new Date('2027-03-09T10:00:00Z'),
      }, 'this_and_future', new Date('2027-03-08T09:00:00Z'))

      expect(result).toBe('unsafe-split')
      expect(etebaseMock.state.saveScopedCalendarEdit).not.toHaveBeenCalled()
      expect(etebaseMock.state.updateItem).not.toHaveBeenCalled()
      expect(etebaseMock.state.createItem).not.toHaveBeenCalled()
      expect(useCalendarStore.getState().events.map((entry) => serializeCalendarEvent(entry))).toEqual([before])

      const moved = shown(before).find((date) => date.title === 'Moved')!
      if (action === 'edit') {
        await useCalendarStore.getState().updateRecurringEvent(event.id, { title: 'Edited' }, 'this', moved.instanceDate)
        expect(lastScoped().copyContent).toContain('SUMMARY:Edited')
      } else {
        await useCalendarStore.getState().deleteRecurringEvent(event.id, 'this', moved.instanceDate)
      }
      const saved = action === 'edit' ? lastScoped().masterContent : lastUpdated()
      expect(shown(saved).map((date) => date.title)).toContain('Added')
      expect(saved).not.toContain('SUMMARY:Moved')
    })

    it.each(['UTC', 'floating'])('refuses mixed time forms on a %s series before saving', async (form) => {
      const raw = item('').replace('SUMMARY:Moved', 'SUMMARY:Moved\r\nDESCRIPTION:Keep this appointment')
      const event = seedRemote(form === 'UTC'
        ? raw.replace(/(DTSTART|DTEND):(\d{8}T\d{6})/g, '$1:$2Z')
        : raw.replace('RECURRENCE-ID:20270315T100000', 'RECURRENCE-ID:20270315T100000Z'))
      const before = serializeCalendarEvent(event)
      const cut = shown(before).find((date) => date.title === 'Weekly' && date.startDate.getUTCDate() === 8)!
      const result = await useCalendarStore.getState().updateRecurringEvent(event.id, {
        recurrenceRule: 'FREQ=WEEKLY;COUNT=3',
      }, 'this_and_future', cut.instanceDate)
      expect(result).toBe('unsafe-split')
      expect(etebaseMock.state.saveScopedCalendarEdit).not.toHaveBeenCalled()
      expect(useCalendarStore.getState().events.map((entry) => serializeCalendarEvent(entry))).toEqual([before])
    })

    it('keeps a changed date left outside the pattern by an earlier all-events edit', async () => {
      const weekly = seedRemote(item('Europe/Berlin').replace('SUMMARY:Moved', 'SUMMARY:Moved\r\nDESCRIPTION:Keep this appointment'))
      await useCalendarStore.getState().updateRecurringEvent(weekly.id, {
        recurrenceRule: 'FREQ=WEEKLY;INTERVAL=3;COUNT=5',
      }, 'all', weekly.startDate)
      const prior = seedRemote(lastUpdated())
      await useCalendarStore.getState().updateRecurringEvent(prior.id, {
        recurrenceRule: 'FREQ=WEEKLY;COUNT=2',
      }, 'this_and_future', prior.startDate)
      expect(shown(lastScoped().copyContent).find((date) => date.title === 'Moved')?.description).toBe('Keep this appointment')
    })

    it.each([
      ['22', '08T10', false],
      ['22', '08T10', true],
      ['22', '09T09', false],
      ['15', '08T10', false],
    ] as const)('rejects retiming an explicit March %s change shared with the rule to %s (shorten: %s)', async (day, target, shorten) => {
      const raw = item('Europe/Berlin').replace('SUMMARY:Weekly', 'RDATE;TZID=Europe/Berlin:202703' + day + 'T100000\r\nSUMMARY:Weekly')
      const event = seedRemote(raw)
      const before = serializeCalendarEvent(event)
      const startDate = new Date('2027-03-' + target + ':00:00Z')
      const result = await useCalendarStore.getState().updateRecurringEvent(event.id, {
        startDate, endDate: new Date(+startDate + HOUR),
        ...(shorten ? { recurrenceRule: 'FREQ=WEEKLY;COUNT=3' } : {}),
      }, 'this_and_future', new Date('2027-03-08T09:00:00Z'))
      expect(result).toBe('unsafe-split')
      for (const write of [etebaseMock.state.saveScopedCalendarEdit, etebaseMock.state.updateItem, etebaseMock.state.createItem]) {
        expect(write).not.toHaveBeenCalled()
      }
      expect(useCalendarStore.getState().events.map((entry) => serializeCalendarEvent(entry))).toEqual([before])
    })

    it.each(['cancelled', 'moved', 'hour', 'earlier edit', 'rule only'])('refuses to move the rule onto a fixed date: %s', async (kind) => {
      const hour = kind === 'hour'
      const slot = hour ? '20270322T110000' : kind === 'moved' ? '20270316T100000' : '20270323T100000'
      let raw = item('Europe/Berlin')
      if (kind === 'earlier edit' || kind === 'rule only') {
        const daily = seedRemote(raw.replace('FREQ=WEEKLY;COUNT=5', 'FREQ=DAILY;COUNT=31').replaceAll('20270322T', '20270323T'))
        await useCalendarStore.getState().updateRecurringEvent(daily.id, { recurrenceRule: 'FREQ=WEEKLY;COUNT=5' }, 'all', daily.startDate)
        raw = lastUpdated()
        resetStore()
      } else {
        raw = raw.replace('SUMMARY:Weekly', 'RDATE;TZID=Europe/Berlin:' + slot + '\r\nSUMMARY:Weekly')
          .replaceAll(kind === 'moved' ? '20270315T100000' : '20270322T100000', slot)
      }
      const event = seedRemote(raw)
      const before = serializeCalendarEvent(event)
      const startDate = new Date(hour ? '2027-03-08T10:00:00Z' : '2027-03-09T09:00:00Z')
      const result = await useCalendarStore.getState().updateRecurringEvent(event.id, kind === 'rule only' ? { recurrenceRule: 'FREQ=DAILY;COUNT=17' } : {
        startDate, endDate: new Date(+startDate + HOUR),
        ...(kind === 'earlier edit' ? { recurrenceRule: 'FREQ=WEEKLY;COUNT=3' } : {}),
      }, 'this_and_future', new Date('2027-03-08T09:00:00Z'))
      expect(result).toBe('unsafe-split')
      for (const write of [etebaseMock.state.saveScopedCalendarEdit, etebaseMock.state.updateItem, etebaseMock.state.createItem]) {
        expect(write).not.toHaveBeenCalled()
      }
      expect(useCalendarStore.getState().events.map((entry) => serializeCalendarEvent(entry))).toEqual([before])
    })

    it.each(['both', 'time', 'count'])('protects cancellations when editing an unsupported hourly constraint: %s', async (change) => {
      const event = seedRemote(item('Europe/Berlin').replace('FREQ=WEEKLY;COUNT=5', 'FREQ=WEEKLY;BYHOUR=10;COUNT=5'))
      const before = serializeCalendarEvent(event)
      const result = await useCalendarStore.getState().updateRecurringEvent(event.id, {
        ...(change === 'count' ? {} : { startDate: new Date('2027-03-08T10:00:00Z'), endDate: new Date('2027-03-08T11:00:00Z') }),
        ...(change === 'time' ? {} : { recurrenceRule: 'FREQ=WEEKLY;BYHOUR=10;COUNT=3' }),
      }, 'this_and_future', new Date('2027-03-08T09:00:00Z'))
      if (change === 'both') {
        expect(result).toBe('unsafe-split')
        for (const write of [etebaseMock.state.saveScopedCalendarEdit, etebaseMock.state.updateItem, etebaseMock.state.createItem]) {
          expect(write).not.toHaveBeenCalled()
        }
        expect(useCalendarStore.getState().events.map((entry) => serializeCalendarEvent(entry))).toEqual([before])
      } else {
        const { masterContent, copyContent } = lastScoped()
        expect(days(shown(masterContent, copyContent))).toEqual(change === 'time' ? [1, 8, 17, 29] : [1, 8, 17])
      }
    })

    it.each(['retime', 'stop'])('protects an unmatched appointment on a split that would %s', async (action) => {
      const event = seedRemote(item('Europe/Berlin').replace('20270315T100000', '20270316T100000'))
      const result = await useCalendarStore.getState().updateRecurringEvent(event.id, action === 'stop'
        ? { recurrenceRule: null }
        : { recurrenceRule: 'FREQ=WEEKLY;COUNT=3', startDate: new Date('2027-03-08T11:00:00Z'), endDate: new Date('2027-03-08T12:00:00Z') },
      'this_and_future', new Date('2027-03-08T09:00:00Z'))
      if (action === 'stop') {
        expect(result).toBe('unsafe-split')
        expect(etebaseMock.state.saveScopedCalendarEdit).not.toHaveBeenCalled()
      } else {
        expect(lastScoped().copyContent).toContain('RECURRENCE-ID;TZID=Europe/Berlin:20270316T100000')
      }
    })

    it('keeps a date beyond the original expansion limit even if the new count is smaller', async () => {
      const event = seedRemote(item('Europe/Berlin').replace('FREQ=WEEKLY;COUNT=5', 'FREQ=DAILY;COUNT=10300')
        .replace('20270315T', '20560315T').replaceAll('20270317T', '20560317T'))
      await useCalendarStore.getState().updateRecurringEvent(event.id, {
        recurrenceRule: 'FREQ=DAILY;COUNT=9000',
      }, 'this_and_future', new Date('2027-03-08T09:00:00Z'))
      expect(lastScoped().copyContent).toContain('SUMMARY:Moved')
    })

    it('a shorter series keeps a moved date whose retimed slot is still in the rule', async () => {
      const event = seedRemote(item('Europe/Berlin'))
      await useCalendarStore.getState().updateRecurringEvent(event.id, {
        recurrenceRule: 'FREQ=WEEKLY;COUNT=2',
        startDate: new Date('2027-03-08T11:00:00Z'), endDate: new Date('2027-03-08T12:00:00Z'),
      }, 'this_and_future', new Date('2027-03-08T09:00:00Z'))

      const { masterContent, copyContent } = lastScoped()
      expect(days(shown(masterContent, copyContent))).toEqual([1, 8, 17])
      expect(copyContent).toContain('RECURRENCE-ID;TZID=Europe/Berlin:20270315T120000')
      expect(copyContent).not.toContain('STATUS:CANCELLED')
    })

    it.each([false, true])('a new pattern retains a moved date only when added by RDATE (%s)', async (added) => {
      const extra = 'RDATE;TZID=Europe/Berlin:20270315T100000'
      const original = item('Europe/Berlin')
      const event = seedRemote(added ? original.replace('SUMMARY:Weekly', extra + '\r\nSUMMARY:Weekly') : original)
      await useCalendarStore.getState().updateRecurringEvent(event.id, {
        recurrenceRule: 'FREQ=WEEKLY;INTERVAL=2;COUNT=2',
      }, 'this_and_future', new Date('2027-03-08T09:00:00Z'))

      const { masterContent, copyContent } = lastScoped()
      // March 22 still belongs to the new pattern, so its cancellation must survive.
      expect(copyContent).toContain('STATUS:CANCELLED')
      expect(copyContent.includes(extra)).toBe(added)
      expect(days(shown(masterContent, copyContent))).toEqual(added ? [1, 8, 17] : [1, 8])
    })

    it('this and all future events that no longer repeat: the single event takes no later changed dates', async () => {
      const event = seedRemote(item('Europe/Berlin'))
      await useCalendarStore.getState().updateRecurringEvent(event.id, { recurrenceRule: null }, 'this_and_future', new Date('2027-03-08T09:00:00Z'))
      expect(lastScoped().copyContent).not.toMatch(/^(RRULE|RECURRENCE-ID)/m)
      expect(days(shown(lastScoped().masterContent, lastScoped().copyContent))).toEqual([1, 8])
    })

    it('this and all future events: an earlier changed date stays with the original only', async () => {
      const event = seedRemote(item('Europe/Berlin'))
      await useCalendarStore.getState().updateRecurringEvent(event.id, { title: 'Later' }, 'this_and_future', new Date('2027-03-29T08:00:00Z'))
      expect(lastScoped().masterContent.match(/^RECURRENCE-ID/gm)).toHaveLength(2)
      expect(lastScoped().copyContent).not.toMatch(/^RECURRENCE-ID/m)
    })
  })

  it('deleting the overridden occurrence ("this") removes its override; another occurrence keeps it', async () => {
    const event = seedRemote(ITEM)
    await useCalendarStore.getState().deleteRecurringEvent(event.id, 'this', new Date('2027-03-08T09:00:00Z'))
    expect(lastUpdated()).toContain(OVERRIDE.join('\r\n'))

    await useCalendarStore.getState().deleteRecurringEvent(event.id, 'this', new Date('2027-03-15T09:00:00Z'))
    expect(lastUpdated()).not.toMatch(/^RECURRENCE-ID/m)
  })

  it.each(['edit', 'delete'] as const)('a "this and future" %s at or before the override removes it from the original', async (action) => {
    const event = seedRemote(ITEM)
    const cut = new Date('2027-03-15T09:00:00Z')
    if (action === 'edit') await useCalendarStore.getState().updateRecurringEvent(event.id, { title: 'Later' }, 'this_and_future', cut)
    else await useCalendarStore.getState().deleteRecurringEvent(event.id, 'this_and_future', cut)

    const written = action === 'edit' ? lastScoped().masterContent : lastUpdated()
    expect(written).not.toMatch(/^RECURRENCE-ID/m)
    expect(written).toContain(VTIMEZONE.join('\r\n'))
  })

  it('control: a "this and future" split after the override keeps it on the original', async () => {
    const event = seedRemote(ITEM)
    await useCalendarStore.getState().updateRecurringEvent(event.id, { title: 'Later' }, 'this_and_future', new Date('2027-03-22T09:00:00Z'))

    expect(lastScoped().masterContent).toContain(OVERRIDE.join('\r\n'))
  })

  describe('after the series is converted from floating to a zone in the same session', () => {
    const FLOATING = [
      'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Other Client//EN',
      'BEGIN:VEVENT', 'UID:floating-series', 'DTSTART:20260706T100000', 'DTEND:20260706T110000',
      'RRULE:FREQ=WEEKLY;COUNT=4', 'SUMMARY:Floating', 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:floating-series', 'RECURRENCE-ID:20260720T100000',
      'DTSTART:20260720T140000', 'DTEND:20260720T150000', 'SUMMARY:Moved', 'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n')
    // Floating times are host-local; the conversion keeps each instant.
    const july = (day: number) => new Date(2026, 6, day, 10, 0, 0)

    async function convert() {
      const event = seedRemote(FLOATING)
      await useCalendarStore.getState().updateRecurringEvent(event.id, { timezone: 'Europe/Vienna', floating: undefined }, 'all', event.startDate)
      expect(lastUpdated()).toMatch(/^RECURRENCE-ID;TZID=Europe\/Vienna:/m)
      return event
    }

    it('review repro: deleting the overridden occurrence removes its override', async () => {
      const event = await convert()
      await useCalendarStore.getState().deleteRecurringEvent(event.id, 'this', july(20))

      expect(lastUpdated()).toMatch(/^EXDATE;TZID=Europe\/Vienna:/m)
      expect(lastUpdated()).not.toMatch(/^RECURRENCE-ID/m)
    })

    it('review repro (split): a "this and future" cut at the overridden occurrence removes its override', async () => {
      const event = await convert()
      await useCalendarStore.getState().updateRecurringEvent(event.id, { title: 'Later' }, 'this_and_future', july(20))

      const original = lastScoped().masterContent
      expect(original).toMatch(/^RRULE:.*UNTIL=/m)
      expect(original).not.toMatch(/^RECURRENCE-ID/m)
    })

    it('control: deleting another occurrence keeps the override in its new form', async () => {
      const event = await convert()
      await useCalendarStore.getState().deleteRecurringEvent(event.id, 'this', july(13))

      expect(lastUpdated()).toMatch(/^RECURRENCE-ID;TZID=Europe\/Vienna:/m)
      expect(useCalendarStore.getState().events[0]!.overridesForm).toBe('tzid')
    })
  })

  it('a "this" copy does not carry the series\' overrides', async () => {
    const master = seedRemote(ITEM)
    await useCalendarStore.getState().updateRecurringEvent(master.id, { title: 'Copy' }, 'this', new Date('2027-03-08T09:00:00Z'))

    expect(lastScoped().copyContent).not.toMatch(/^RECURRENCE-ID/m)
    expect(lastScoped().masterContent).toContain(OVERRIDE.join('\r\n'))
  })

  it('a "this" edit of the overridden occurrence keeps the override\'s time and title', async () => {
    const master = seedRemote(ITEM)
    await useCalendarStore.getState().updateRecurringEvent(master.id, { location: 'Room 2' }, 'this', new Date('2027-03-15T09:00:00Z'))

    const copy = lastScoped().copyContent
    expect(copy).toMatch(/^DTSTART;TZID=Europe\/Berlin:20270315T150000$/m)
    expect(copy).toMatch(/^DTEND;TZID=Europe\/Berlin:20270315T160000$/m)
    expect(copy).toMatch(/^SUMMARY:Moved$/m)
    expect(copy).toMatch(/^LOCATION:Room 2$/m)
    expect(lastScoped().masterContent).not.toMatch(/^RECURRENCE-ID/m)
  })
})


describe('useCalendarStore "this" edit of an occurrence moved to another time form', () => {
  beforeEach(resetStore)

  it('keeps a timed override of an all-day series timed', async () => {
    const master = seedRemote([
      'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Other Client//EN',
      'BEGIN:VEVENT', 'UID:mixed-series',
      'DTSTART;VALUE=DATE:20270301', 'DTEND;VALUE=DATE:20270302',
      'RRULE:FREQ=WEEKLY;COUNT=4', 'SUMMARY:Weekly', 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:mixed-series', 'RECURRENCE-ID;VALUE=DATE:20270315',
      'DTSTART:20270315T150000Z', 'DTEND:20270315T160000Z', 'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n'))
    await useCalendarStore.getState().updateRecurringEvent(master.id, { location: 'Room 2' }, 'this', new Date(2027, 2, 15))

    const copy = lastScoped().copyContent
    expect(copy).toMatch(/^DTSTART:20270315T150000Z$/m)
    expect(copy).toMatch(/^DTEND:20270315T160000Z$/m)
    expect(copy).toMatch(/^LOCATION:Room 2$/m)
  })

  it('keeps an all-day override of a timed series all-day', async () => {
    const master = seedRemote([
      'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Other Client//EN',
      'BEGIN:VEVENT', 'UID:mixed-series-2',
      'DTSTART;TZID=Europe/Berlin:20270301T100000', 'DTEND;TZID=Europe/Berlin:20270301T110000',
      'RRULE:FREQ=WEEKLY;COUNT=4', 'SUMMARY:Weekly', 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:mixed-series-2', 'RECURRENCE-ID;TZID=Europe/Berlin:20270315T100000',
      'DTSTART;VALUE=DATE:20270316', 'DTEND;VALUE=DATE:20270317', 'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n'))
    await useCalendarStore.getState().updateRecurringEvent(master.id, { location: 'Room 2' }, 'this', new Date('2027-03-15T09:00:00Z'))

    const copy = lastScoped().copyContent
    expect(copy).toMatch(/^DTSTART;VALUE=DATE:20270316$/m)
    expect(copy).toMatch(/^DTEND;VALUE=DATE:20270317$/m)
  })

  it('gives an all-day override without its own end one day, not the timed series\' length', async () => {
    const master = seedRemote([
      'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Other Client//EN',
      'BEGIN:VEVENT', 'UID:mixed-series-3',
      'DTSTART;TZID=Europe/Berlin:20270301T100000', 'DTEND;TZID=Europe/Berlin:20270301T110000',
      'RRULE:FREQ=WEEKLY;COUNT=4', 'SUMMARY:Weekly', 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:mixed-series-3', 'RECURRENCE-ID;TZID=Europe/Berlin:20270315T100000',
      'DTSTART;VALUE=DATE:20270316', 'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n'))
    await useCalendarStore.getState().updateRecurringEvent(master.id, { location: 'Room 2' }, 'this', new Date('2027-03-15T09:00:00Z'))

    const copy = lastScoped().copyContent
    expect(copy).toMatch(/^DTSTART;VALUE=DATE:20270316$/m)
    expect(copy).toMatch(/^DTEND;VALUE=DATE:20270317$/m)
  })
})


describe('file series import', () => {
  beforeEach(resetStore)
  it('imports a Windows master, moved and cancelled occurrences as one stored item', async () => {
    acknowledgeImports()
    const source = ['BEGIN:VCALENDAR', 'BEGIN:VEVENT', 'UID:file-series', 'SUMMARY:Series',
      'DTSTART;TZID=W. Europe Standard Time:20261117T100000', 'DTEND;TZID=W. Europe Standard Time:20261117T110000',
      'RRULE:FREQ=DAILY;COUNT=4', 'EXDATE;TZID=W. Europe Standard Time:20261120T100000', 'STATUS:CONFIRMED', 'TRANSP:TRANSPARENT', 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:file-series', 'RECURRENCE-ID;TZID=W. Europe Standard Time:20261118T100000',
      'DTSTART;TZID=W. Europe Standard Time:20261118T120000', 'DTEND;TZID=W. Europe Standard Time:20261118T130000', 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:file-series', 'RECURRENCE-ID;TZID=W. Europe Standard Time:20261119T100000',
      'DTSTART;TZID=W. Europe Standard Time:20261119T100000', 'STATUS:CANCELLED', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n')
    expect(await useCalendarStore.getState().importEvents(parseVCalendar(source).map(e => vEventToImportEvent(e, 'cal-1')))).toBe(1)
    const contents = etebaseMock.state.createItemsBatch.mock.calls[0]![1] as { content: string }[]
    expect(contents).toHaveLength(1)
    const saved = contents[0]!.content
    expect(saved).not.toContain('W. Europe Standard Time')
    expect(saved).toContain('RECURRENCE-ID;TZID=Europe/Berlin:20261118T100000')
    const restored = deserializeCalendarEvent(saved)
    expect(restored).toMatchObject({ uid: 'file-series', status: 'CONFIRMED', transp: 'TRANSPARENT' })
    expect(restored.overrides).toHaveLength(2)
    expect(expandEventsForRange([restored], { start: new Date('2026-11-17Z'), end: new Date('2026-11-21Z') }).map(e => e.startDate.toISOString())).toEqual(['2026-11-17T09:00:00.000Z', '2026-11-18T11:00:00.000Z'])
  })
})

describe('useCalendarStore edits while the create is still being saved', () => {
  const input = { title: 'Quick', startDate: new Date('2026-06-01T09:00:00Z'), endDate: new Date('2026-06-01T10:00:00Z'), calendarId: 'cal-1' }

  function deferredCreate(withRevision = true) {
    let finish!: () => void
    const gate = new Promise<void>((resolve) => { finish = resolve })
    etebaseMock.state.account = {}
    etebaseMock.state.accountFingerprint = TEST_FINGERPRINT
    etebaseMock.state.itemCache = new Map()
    etebaseMock.state.createItem.mockImplementation(async (_type, _body, _tempId, _calendar, _meta, onCommitted) => {
      await gate
      const item = withRevision ? { etag: 'create-revision', encryptedItem: { lastEtag: 'create-revision' } } : {}
      etebaseMock.state.itemCache = new Map([...etebaseMock.state.itemCache, ['remote-event', item]])
      onCommitted?.(item)
      return 'remote-event'
    })
    etebaseMock.state.updateItem.mockResolvedValue('remote')
    etebaseMock.state.deleteItem.mockResolvedValue(undefined)
    mockScopedAcknowledgement()
    return finish
  }

  beforeEach(async () => {
    await resetRealOfflineQueue()
    resetStore()
    // Production has no encrypted queue content store.
    _setEncryptedQueuePersistenceAvailableForTests(false)
    toastMock.showErrorToast.mockReset()
  })
  afterEach(() => _setEncryptedQueuePersistenceAvailableForTests(true))

  it('syncs edits and deletes during import under the corresponding batch item ids', async () => {
    acknowledgeImports()
    etebaseMock.state.createItemsBatch.mockImplementation(async () => {
      etebaseMock.state.itemCache = new Map([['first', {}], ['second', {}]])
      return ['first', 'second']
    })
    etebaseMock.state.updateItem.mockResolvedValue('remote')
    const store = useCalendarStore.getState()
    const importing = store.importEvents([input, { ...input, title: 'Second' }])
    const [first, second] = useCalendarStore.getState().events
    const edit = store.updateEvent(first!.id, { title: 'Edited' })
    const remove = store.deleteEvent(second!.id)
    await Promise.all([importing, edit, remove])
    expect(etebaseMock.state.updateItem.mock.calls[0]?.[1]).toBe('first')
    expect(etebaseMock.state.deleteItem).toHaveBeenCalledWith('calendar', 'second', expect.not.objectContaining({ conditional: true }))
    expect(useCalendarStore.getState().events).toMatchObject([{ id: 'first', title: 'Edited' }])
  })

  it('uploads an edit made before the create was acknowledged', async () => {
    const finish = deferredCreate()
    const creating = useCalendarStore.getState().createEvent(input)
    const tempId = useCalendarStore.getState().events[0]!.id

    const editing = useCalendarStore.getState().updateEvent(tempId, { title: 'Renamed' })
    finish()
    await creating
    await editing

    expect(useCalendarStore.getState().events.map((e) => [e.id, e.title])).toEqual([['remote-event', 'Renamed']])
    expect(etebaseMock.state.updateItem).toHaveBeenCalledTimes(1)
    expect(etebaseMock.state.updateItem.mock.calls[0]![1]).toBe('remote-event')
    expect(etebaseMock.state.updateItem.mock.calls[0]![2]).toContain('SUMMARY:Renamed')
    expect(await getAll()).toHaveLength(0)
    expect(toastMock.showErrorToast).not.toHaveBeenCalled()
  })

  it('deletes on the server an event removed before the create was acknowledged', async () => {
    const finish = deferredCreate()
    const creating = useCalendarStore.getState().createEvent(input)
    const tempId = useCalendarStore.getState().events[0]!.id

    const deleting = useCalendarStore.getState().deleteEvent(tempId)
    finish()
    await creating
    await deleting

    expect(useCalendarStore.getState().events).toHaveLength(0)
    expect(etebaseMock.state.deleteItem).toHaveBeenCalledWith('calendar', 'remote-event', expect.not.objectContaining({ conditional: true }))
    expect(await getAll()).toHaveLength(0)
  })

  it.each([
    ['an "all" edit', (id: string) => useCalendarStore.getState().updateRecurringEvent(id, { title: 'Renamed' }, 'all', new Date('2026-06-03T09:00:00Z')), 'update'],
    ['a "this" edit', (id: string) => useCalendarStore.getState().updateRecurringEvent(id, { title: 'Renamed' }, 'this', new Date('2026-06-03T09:00:00Z')), 'scoped'],
    ['a "this and future" edit', (id: string) => useCalendarStore.getState().updateRecurringEvent(id, { title: 'Renamed' }, 'this_and_future', new Date('2026-06-03T09:00:00Z')), 'scoped'],
    ['a "this" delete', (id: string) => useCalendarStore.getState().deleteRecurringEvent(id, 'this', new Date('2026-06-03T09:00:00Z')), 'update'],
    ['a "this and future" delete', (id: string) => useCalendarStore.getState().deleteRecurringEvent(id, 'this_and_future', new Date('2026-06-03T09:00:00Z')), 'update'],
    ['an "all" delete', (id: string) => useCalendarStore.getState().deleteRecurringEvent(id, 'all', new Date('2026-06-03T09:00:00Z')), 'delete'],
  ] as const)('syncs %s of a new series to its item once the create is acknowledged', async (_name, run, kind) => {
    const finish = deferredCreate()
    const creating = useCalendarStore.getState().createEvent({ ...input, recurrenceRule: 'FREQ=DAILY' })
    const tempId = useCalendarStore.getState().events[0]!.id

    const operation = run(tempId)
    finish()
    await creating
    await operation

    if (kind === 'scoped') {
      expect(etebaseMock.state.saveScopedCalendarEdit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        masterUid: 'remote-event', tempUid: tempId, baseRevision: 'create-revision',
      }))
      expect(etebaseMock.state.updateItem).not.toHaveBeenCalled()
    } else if (kind === 'update') {
      expect(etebaseMock.state.updateItem).toHaveBeenCalledTimes(1)
      expect(etebaseMock.state.updateItem.mock.calls[0]![1]).toBe('remote-event')
    } else {
      expect(etebaseMock.state.deleteItem).toHaveBeenCalledWith('calendar', 'remote-event', expect.not.objectContaining({ conditional: true }))
    }
    expect(await getAll()).toHaveLength(0)
    expect(toastMock.showErrorToast).not.toHaveBeenCalled()
  })

  it('drops an edit whose pending create finishes after the account changed', async () => {
    const finish = deferredCreate()
    const creating = useCalendarStore.getState().createEvent(input)
    const tempId = useCalendarStore.getState().events[0]!.id

    const editing = useCalendarStore.getState().updateEvent(tempId, { title: 'Renamed' })
    bumpAccountEpoch()
    etebaseMock.state.accountFingerprint = 'account-b'
    etebaseMock.state.itemCache = new Map()
    finish()
    await creating.catch(() => {})
    await editing

    expect(etebaseMock.state.updateItem).not.toHaveBeenCalled()
    expect(await getAll()).toHaveLength(0)
  })

  it('first exposes a scoped copy at its acknowledged item id', async () => {
    const master = { ...makeRecurringEvent(), revision: 'opened' }
    etebaseMock.state.account = {}
    etebaseMock.state.accountFingerprint = TEST_FINGERPRINT
    etebaseMock.state.itemCache = new Map([[master.id, {}]])
    etebaseMock.state.updateItem.mockResolvedValue('remote')
    mockScopedAcknowledgement()
    const commit = etebaseMock.state.saveScopedCalendarEdit.getMockImplementation()!
    let finish!: () => void
    const gate = new Promise<void>((resolve) => { finish = resolve })
    etebaseMock.state.saveScopedCalendarEdit.mockImplementation(async (request) => {
      await gate
      etebaseMock.state.itemCache.set('remote-copy', {})
      return commit(request)
    })
    useCalendarStore.setState({ events: [master] })

    const scoped = useCalendarStore.getState().updateRecurringEvent(master.id, { title: 'Copy' }, 'this', new Date('2026-06-03T09:00:00Z'), master)
    await vi.waitFor(() => expect(etebaseMock.state.saveScopedCalendarEdit).toHaveBeenCalledTimes(1))
    expect(useCalendarStore.getState().events).toEqual([master])
    finish()
    await expect(scoped).resolves.toBe('saved')
    await useCalendarStore.getState().updateEvent('remote-copy', { title: 'Copy renamed' })

    expect(etebaseMock.state.updateItem.mock.calls.find((call) => call[1] === 'remote-copy')?.[2]).toContain('SUMMARY:Copy renamed')
    expect(await getAll()).toHaveLength(0)
  })

  it('refuses a pending create that did not acknowledge a revision for the submitted master', async () => {
    const finish = deferredCreate(false)
    const creating = useCalendarStore.getState().createEvent({ ...input, recurrenceRule: 'FREQ=DAILY' })
    const opened = useCalendarStore.getState().events[0]!
    const scoped = useCalendarStore.getState().updateRecurringEvent(opened.id, { title: 'Copy' }, 'this', opened.startDate, opened)
    finish()
    await creating
    await expect(scoped).resolves.toBe('failed')
    expect(etebaseMock.state.saveScopedCalendarEdit).not.toHaveBeenCalled()
    expect(useCalendarStore.getState().events.map((event) => event.id)).toEqual(['remote-event'])
  })

  it('does not publish an acknowledged scoped edit after the account changes', async () => {
    const opened = { ...makeRecurringEvent(), revision: 'opened' }
    etebaseMock.state.account = {}
    useCalendarStore.setState({ events: [opened] })
    let finish!: () => void
    etebaseMock.state.saveScopedCalendarEdit.mockImplementation(() => new Promise((resolve) => {
      finish = () => resolve({
        kind: 'saved',
        master: opened,
        copy: { ...opened, id: 'old-account-copy' },
      })
    }))
    const scoped = useCalendarStore.getState().updateRecurringEvent(opened.id, { title: 'Copy' }, 'this', opened.startDate, opened)
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
    bumpAccountEpoch()
    useCalendarStore.setState({ events: [] })
    finish()
    await expect(scoped).resolves.toBe('failed')
    expect(useCalendarStore.getState().events).toEqual([])
  })
})

describe('exclusions on each side of a recurring split', () => {
  beforeEach(resetStore)

  function series(...lines: string[]) {
    return deserializeCalendarEvent([
      'BEGIN:VEVENT', 'UID:exclusions', 'SUMMARY:Series', 'RRULE:FREQ=DAILY;COUNT=6',
      ...lines, 'END:VEVENT',
    ].join('\r\n'))
  }

  async function split(master: CalendarEvent, cut: Date, patch: Partial<CalendarEvent>) {
    useCalendarStore.setState({ events: [master] })
    await useCalendarStore.getState().updateRecurringEvent(master.id, patch, 'this_and_future', cut)
    return useCalendarStore.getState().events
      .map((event) => deserializeCalendarEvent(serializeCalendarEvent(event))) as [CalendarEvent, CalendarEvent]
  }

  function starts(event: CalendarEvent) {
    const range = { start: new Date(2026, 2, 1), end: new Date(2026, 2, 31) }
    return expandEventsForRange([event], range).map((entry) => entry.startDate)
  }

  it('keeps exclusions before, at, and after the cutoff on the correct series after a title change', async () => {
    const master = series('DTSTART:20260305T090000Z', 'DTEND:20260305T100000Z',
      'EXDATE:20260306T090000Z,20260307T090000Z,20260309T090000Z')
    const [prior, later] = await split(master, new Date('2026-03-07T09:00:00Z'), { title: 'New title' })

    expect(prior.exceptions).toEqual([new Date('2026-03-06T09:00:00Z')])
    expect(later.exceptions).toEqual([new Date('2026-03-07T09:00:00Z'), new Date('2026-03-09T09:00:00Z')])
    expect(starts(prior)).toEqual([new Date('2026-03-05T09:00:00Z')])
    expect(starts(later)).toEqual([new Date('2026-03-08T09:00:00Z'), new Date('2026-03-10T09:00:00Z')])
    expect(later.recurrenceRule).toBe('FREQ=DAILY;COUNT=4')
  })

  it('shifts later zoned exclusions by a civil day across a DST change', async () => {
    const master = series('DTSTART;TZID=America/New_York:20260305T090000',
      'DTEND;TZID=America/New_York:20260305T100000',
      'EXDATE;TZID=America/New_York:20260306T090000,20260307T090000,20260309T090000')
    const [prior, later] = await split(master, new Date('2026-03-07T14:00:00Z'), {
      startDate: new Date('2026-03-08T13:00:00Z'),
      endDate: new Date('2026-03-08T14:00:00Z'),
    })

    expect(prior.exceptions).toEqual([new Date('2026-03-06T14:00:00Z')])
    expect(later.exceptions).toEqual([new Date('2026-03-08T13:00:00Z'), new Date('2026-03-10T13:00:00Z')])
    expect(starts(later)).toEqual([new Date('2026-03-09T13:00:00Z'), new Date('2026-03-11T13:00:00Z')])
  })

  it('shifts all-day exclusions by local calendar dates', async () => {
    const master = series('DTSTART;VALUE=DATE:20260305', 'DTEND;VALUE=DATE:20260306',
      'EXDATE;VALUE=DATE:20260306,20260307,20260309')
    const [prior, later] = await split(master, new Date(2026, 2, 7), {
      startDate: new Date(2026, 2, 9), endDate: new Date(2026, 2, 10),
    })

    expect(prior.exceptions).toEqual([new Date(2026, 2, 6)])
    expect(later.exceptions).toEqual([new Date(2026, 2, 9), new Date(2026, 2, 11)])
    expect(starts(later)).toEqual([new Date(2026, 2, 10), new Date(2026, 2, 12)])
  })

  it('uses an explicit exceptions patch for the new series', async () => {
    const master = series('DTSTART:20260305T090000Z', 'DTEND:20260305T100000Z',
      'EXDATE:20260306T090000Z,20260309T090000Z')
    const supplied = new Date('2026-03-08T09:00:00Z')
    const [prior, later] = await split(master, new Date('2026-03-07T09:00:00Z'), { exceptions: [supplied] })

    expect(prior.exceptions).toEqual([new Date('2026-03-06T09:00:00Z')])
    expect(later.exceptions).toEqual([supplied])
  })
})

describe('useCalendarStore keeps an event whose queued delete fails on storage', () => {
  let failure: ReturnType<typeof failCommits> | null = null
  let errorSpy: ReturnType<typeof vi.spyOn> | null = null
  beforeEach(async () => {
    await resetRealOfflineQueue(); resetStore(); offlineAccount(); toastMock.showErrorToast.mockReset()
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  })
  afterEach(() => { failure?.restore(); failure = null; errorSpy?.mockRestore(); errorSpy = null })

  it('an event created offline stays listed and the failure is said when its delete does not commit on a full disk', async () => {
    const event = makeRecurringEvent({ id: 'temp-event', uid: 'temp-event', recurrenceRule: null })
    useCalendarStore.setState({ events: [event] })
    failure = failCommits('QuotaExceededError', { storeName: 'mutations' })

    await expect(useCalendarStore.getState().deleteEvent(event.id)).resolves.toBe('failed')
    failure.restore()

    expect(failure.log).toHaveLength(1)
    expect(failure.log[0]!.transactionErrorName).toBe('QuotaExceededError')
    expect(useCalendarStore.getState().events.map((e) => e.id)).toEqual(['temp-event'])
    expect(toastMock.showErrorToast).toHaveBeenCalledExactlyOnceWith('Failed to delete event. Please try again.')
    expect(await getAll(queueGuard())).toEqual([])
  })

  it('says a move of a synced event was not saved when the queued move does not commit on a full disk', async () => {
    const event = makeRecurringEvent({ id: 'cached-move', uid: 'cached-move', recurrenceRule: null, calendarId: 'cal-1' })
    useCalendarStore.setState({ events: [event] })
    etebaseMock.state.itemCache = new Map([[event.id, {}]])
    etebaseMock.state.itemCollectionMap = new Map([[event.id, 'cal-1']])
    etebaseMock.state.moveItem.mockRejectedValue(new TypeError('offline'))
    failure = failCommits('QuotaExceededError', { storeName: 'mutations' })

    await expect(useCalendarStore.getState().updateEvent(event.id, { calendarId: 'cal-2' })).resolves.toBe('failed')
    failure.restore()

    expect(etebaseMock.state.moveItem).toHaveBeenCalledOnce()
    expect(failure.log).toHaveLength(1)
    expect(failure.log[0]!.transactionErrorName).toBe('QuotaExceededError')
    expect(toastMock.showErrorToast).toHaveBeenCalledExactlyOnceWith('Failed to save event. Please try again.')
    expect(await getAll(queueGuard())).toEqual([])
  })

  it('a series created offline stays listed and the failure is said when deleting all of it does not commit on a full disk', async () => {
    const master = makeRecurringEvent({ id: 'temp-series', uid: 'temp-series' })
    useCalendarStore.setState({ events: [master] })
    failure = failCommits('QuotaExceededError', { storeName: 'mutations' })

    await expect(useCalendarStore.getState().deleteRecurringEvent(master.id, 'all', new Date('2026-06-03T09:00:00Z'))).resolves.toBe('failed')
    failure.restore()

    expect(failure.log).toHaveLength(1)
    expect(failure.log[0]!.transactionErrorName).toBe('QuotaExceededError')
    expect(useCalendarStore.getState().events.map((e) => e.id)).toEqual(['temp-series'])
    expect(useCalendarStore.getState().events[0]!.recurrenceRule).toBe('FREQ=DAILY')
    expect(toastMock.showErrorToast).toHaveBeenCalledExactlyOnceWith('Failed to delete event. Please try again.')
    expect(await getAll(queueGuard())).toEqual([])
  })
})

describe('useCalendarStore shows an event again when its delete neither reached the server nor was queued', () => {
  beforeEach(async () => {
    await resetRealOfflineQueue(); resetStore(); offlineAccount(); toastMock.showErrorToast.mockReset()
  })

  it('a synced event comes back when deleteItem reports it was not deleted', async () => {
    const event = makeRecurringEvent({ id: 'remote-event', uid: 'remote-event', recurrenceRule: null })
    useCalendarStore.setState({ events: [event] })
    etebaseMock.state.itemCache = new Map([['remote-event', {}]])
    etebaseMock.state.deleteItem.mockResolvedValue(false)

    await useCalendarStore.getState().deleteEvent(event.id)

    expect(etebaseMock.state.deleteItem).toHaveBeenCalledExactlyOnceWith('calendar', 'remote-event', expect.not.objectContaining({ conditional: true }))
    expect(useCalendarStore.getState().events.map((e) => e.id)).toEqual(['remote-event'])
  })

  it('a synced series comes back when deleteItem reports it was not deleted', async () => {
    const master = makeRecurringEvent({ id: 'remote-series', uid: 'remote-series' })
    useCalendarStore.setState({ events: [master] })
    etebaseMock.state.itemCache = new Map([['remote-series', {}]])
    etebaseMock.state.deleteItem.mockResolvedValue(false)

    await useCalendarStore.getState().deleteRecurringEvent(master.id, 'all', new Date('2026-06-03T09:00:00Z'))

    expect(etebaseMock.state.deleteItem).toHaveBeenCalledExactlyOnceWith('calendar', 'remote-series', { onRefused: expect.any(Function) })
    expect(useCalendarStore.getState().events.map((e) => [e.id, e.recurrenceRule])).toEqual([['remote-series', 'FREQ=DAILY']])
  })

  it('an event stays gone when the account changed while its delete ran', async () => {
    const event = makeRecurringEvent({ id: 'remote-event', uid: 'remote-event', recurrenceRule: null })
    useCalendarStore.setState({ events: [event] })
    etebaseMock.state.itemCache = new Map([['remote-event', {}]])
    etebaseMock.state.deleteItem.mockImplementation(async () => { bumpAccountEpoch(); return false })

    await useCalendarStore.getState().deleteEvent(event.id)

    expect(etebaseMock.state.deleteItem).toHaveBeenCalledOnce()
    expect(useCalendarStore.getState().events).toEqual([])
  })
})

describe('all-day series around a clock change', () => {
  const previousTZ = process.env.TZ
  beforeEach(() => {
    resetStore()
    process.env.TZ = 'Europe/Berlin'
  })
  afterEach(() => {
    if (previousTZ === undefined) delete process.env.TZ
    else process.env.TZ = previousTZ
  })

  const series = (start: string, end: string) => [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Other Client//EN',
    'BEGIN:VEVENT', 'UID:all-day', `DTSTART;VALUE=DATE:${start}`, `DTEND;VALUE=DATE:${end}`, 'RRULE:FREQ=WEEKLY', 'SUMMARY:Weekend', 'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n')
  const lastDays = (ics: string) => [
    ...new Set(expandEventsForRange([deserializeCalendarEvent(ics)], { start: new Date(2026, 2, 1), end: new Date(2026, 11, 1) })
      .map((entry) => `${entry.startDate.getDay()}-${entry.endDate.getDay()} ${entry.endDate.getHours()}`)),
  ]

  it.each([
    ['a weekend, over the autumn change', '20260905', '20260907', '6-1 0'],
    ['a Sunday, over the autumn change', '20260906', '20260907', '0-1 0'],
    ['a Sunday that starts on the spring change', '20260329', '20260330', '0-1 0'],
  ])('%s: every date has its full days', (_name, start, end, expected) => {
    expect(lastDays(series(start, end))).toEqual([expected])
  })

  it.each([
    ['20260905', '20260907', '20261024', '20261026'],
    ['20260906', '20260907', '20261025', '20261026'],
  ])('a series from %s to %s renamed from the clock change on is saved with its full days', async (start, end, from, to) => {
    const slot = new Date(2026, 9, Number(from.slice(6)))
    const master = seedRemote(series(start, end))
    for (const scope of ['this', 'this_and_future'] as const) {
      useCalendarStore.setState({ events: [master] })
      await useCalendarStore.getState().updateRecurringEvent(master.id, { title: 'Renamed' }, scope, slot)
      expect(lastScoped().copyContent).toMatch(new RegExp(`^DTSTART;VALUE=DATE:${from}\\r?\\nDTEND;VALUE=DATE:${to}\\r?$`, 'm'))
    }
  })
})

describe('privacy and meeting links on a changed date', () => {
  beforeEach(resetStore)

  it.each([false, true])('prefers the date’s own fields and inherits missing fields (first invitation: %s)', async (invite) => {
    const { withInvitation } = await import('@silentsuite/core')
    const master = seedRemote([
      'BEGIN:VCALENDAR', 'VERSION:2.0',
      'BEGIN:VEVENT', 'UID:weekly', 'DTSTART:20270301T100000Z', 'DTEND:20270301T110000Z',
      'RRULE:FREQ=WEEKLY;COUNT=4', 'SUMMARY:Weekly', 'CLASS:PUBLIC', 'URL:https://example.invalid/series',
      'CONFERENCE:https://example.invalid/call', 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:weekly', 'RECURRENCE-ID:20270315T100000Z',
      'DTSTART:20270315T150000Z', 'DTEND:20270315T160000Z', 'SUMMARY:Moved',
      'CLASS:PRIVATE', 'URL:https://example.invalid/own', 'END:VEVENT', 'END:VCALENDAR',
    ].join('\r\n'))
    const patch = invite
      ? { uid: 'new-uid', unknownProperties: withInvitation(undefined, {
          organizer: 'o@example.invalid', guests: ['g@example.invalid'], sequence: 0, stamp: '20270101T000000Z',
        }) }
      : { location: 'Room 2' }
    await useCalendarStore.getState().updateRecurringEvent(master.id, patch, 'this', new Date('2027-03-15T10:00:00Z'))
    const lines = lastScoped().copyContent.split('\r\n')
    expect(lines).toContain('CLASS:PRIVATE')
    expect(lines).not.toContain('CLASS:PUBLIC')
    expect(lines).toContain('URL:https://example.invalid/own')
    expect(lines).not.toContain('URL:https://example.invalid/series')
    expect(lines).toContain('CONFERENCE:https://example.invalid/call')
    expect(lines.some((line: string) => line.startsWith('ATTENDEE'))).toBe(invite)
  })
})
