import { describe, it, expect, afterEach, beforeEach, onTestFinished, vi } from 'vitest'
import { getAccountEpoch } from '@/app/lib/account-epoch'
import { useBirthdayMarkerStore } from '@/app/lib/birthday-calendar/markers'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import CalendarImport from '../CalendarImport'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { useCalendarStore } from '@/app/stores/use-calendar-store'
import { useCalendarListStore } from '@/app/stores/use-calendar-list-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { _setEncryptedQueuePersistenceAvailableForTests } from '@/app/lib/offline-queue'

// C3a-R7/R8 (PLAN U1, U2, U4, U5). The real calendar, calendar-list and bridge stores run here.
// The pinned SDK cannot load in jsdom, so the account is controlled at its collection and item
// manager boundary: calendar uploads and item batches succeed or fail as each case plans. The
// SDK-level batch outcomes are proven in the store and integration tests, not here.

const toastMock = vi.hoisted(() => ({ showErrorToast: vi.fn() }))
vi.mock('@/app/stores/use-toast-store', () => toastMock)
const importReports = vi.hoisted(() => vi.fn())
vi.mock('@/app/lib/sync-activity', async (importOriginal) => ({ ...(await importOriginal<object>()), recordWebImport: importReports }))
/** The problem-report rows recorded so far: one per Import click, as the screen reports it. */
const reportRows = () => importReports.mock.calls.map(([, service, outcome, retried, , error]) =>
  [service, outcome, retried, (error as { name?: string } | undefined)?.name])

const onImportComplete = vi.fn()
const caveat = /may already be saved/i

const ics = (name: string, summaries: string[]) => new File([[
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  `X-WR-CALNAME:${name}`,
  ...summaries.flatMap((summary, index) => [
    'BEGIN:VEVENT',
    `UID:${name.toLowerCase()}-${index}`,
    `SUMMARY:${summary}`,
    'DTSTART:20260601T090000Z',
    'DTEND:20260601T100000Z',
    'END:VEVENT',
  ]),
  'END:VCALENDAR',
].join('\r\n')], `${name.toLowerCase()}.ics`, { type: 'text/calendar' })

/**
 * The real bridge with a controlled account. `uploads` and `batches` are consumed in call
 * order (default 'ok'); an offline batch fails before anything is applied. `holdBatches`
 * keeps each batch pending, after it is recorded, until that promise settles.
 */
function installCalendarAccount(options: {
  existing: { uid: string; name: string }[]
  uploads?: ('ok' | 'fail')[]
  batches?: ('ok' | 'offline-before-apply')[]
  holdBatches?: Promise<void>
}) {
  const uploads = [...(options.uploads ?? [])]
  const batchPlan = [...(options.batches ?? [])]
  const created: { uid: string; name: string }[] = []
  const stored = new Map<string, { uid: string; content: string }[]>()
  const server = { readable: true }
  const batchCalls: { collectionUid: string; summaries: string[]; outcome: string }[] = []
  let collectionSequence = 0
  let itemSequence = 0
  const collection = (uid: string, meta: { name: string; color?: string }) => ({ uid, getMeta: () => meta })
  const account = {
    getCollectionManager: () => ({
      fetch: async (uid: string) => ({ uid }),
      create: async (_type: string, meta: { name: string; color?: string }) => collection(`created-${++collectionSequence}`, meta),
      upload: async (target: { uid: string; getMeta: () => { name: string } }) => {
        if ((uploads.shift() ?? 'ok') === 'fail') throw new Error('Server refused the calendar')
        created.push({ uid: target.uid, name: target.getMeta().name })
      },
      getItemManager: (target: { uid: string }) => ({
        create: async (_meta: unknown, content: string) => ({ uid: `event-item-${++itemSequence}`, content, etag: 'v1', encryptedItem: { lastEtag: 'v1' } }),
        list: async () => {
          if (!server.readable) throw new TypeError('Failed to fetch')
          return { data: (stored.get(target.uid) ?? []).map((item) => ({ ...item, getContent: async () => item.content })), stoken: null, done: true }
        },
        batch: async (items: { uid: string; content: string }[]) => {
          const outcome = batchPlan.shift() ?? 'ok'
          batchCalls.push({
            collectionUid: target.uid,
            summaries: items.map(({ content }) => /SUMMARY:(.*)/.exec(content)?.[1]?.trim() ?? ''),
            outcome,
          })
          await options.holdBatches
          if (outcome === 'offline-before-apply') throw new TypeError('Failed to fetch')
          stored.set(target.uid, [...(stored.get(target.uid) ?? []), ...items])
        },
      }),
    }),
  }
  useEtebaseStore.setState({
    account,
    accountFingerprint: 'c3a-calendar-import',
    collections: { calendar: options.existing.map(({ uid, name }) => collection(uid, { name })), tasks: [], contacts: [], notes: [], preferences: [] },
    itemCache: new Map(),
    itemTypeMap: new Map(),
    itemCollectionMap: new Map(),
    syncEngine: null,
  } as any)
  // A loaded session: markers read. Tests that mark calendars replace this snapshot.
  if (useBirthdayMarkerStore.getState().snapshot === null) {
    useBirthdayMarkerStore.setState({ snapshot: { epoch: getAccountEpoch(), fingerprint: 'c3a-calendar-import', activeIds: [], retiredIds: [] } })
  }
  return { created, batchCalls, server, stored }
}

async function dropFiles(files: File[]) {
  const view = renderWithIntl(<CalendarImport onImportComplete={onImportComplete} />)
  fireEvent.change(view.container.querySelector('input[type="file"]')!, { target: { files } })
  return view
}

const importButton = () => screen.getByRole('button', { name: /^Import (into \d+ calendars|\d+ events)$/ })

describe('C3a CalendarImport reports only acknowledged events and retries only the rest', () => {
  beforeEach(() => {
    // Production queue configuration: plaintext create content is refused.
    _setEncryptedQueuePersistenceAvailableForTests(false)
    useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
    useAuthStore.setState({ canWrite: () => true } as any)
    useCalendarStore.setState({ events: [] })
    useCalendarListStore.setState({ calendars: [{ id: 'cal-work', name: 'Work', color: '#123456', visible: true }], defaultCalendarId: 'cal-work' })
    toastMock.showErrorToast.mockReset()
    onImportComplete.mockReset()
    importReports.mockClear()
    useBirthdayMarkerStore.setState({ snapshot: null })
  })

  describe('#738 never imports into a managed Birthdays calendar', () => {
    const markManaged = (uids: string[]) => useBirthdayMarkerStore.setState({
      snapshot: { epoch: getAccountEpoch(), fingerprint: 'c3a-calendar-import', activeIds: uids, retiredIds: [] },
    })
    afterEach(() => useBirthdayMarkerStore.setState({ snapshot: null }))

    it('does not offer or default to the managed calendar; the ordinary calendar receives the import', async () => {
      useCalendarListStore.setState({
        calendars: [
          { id: 'bday-1', name: 'Birthdays', color: '#f59e0b', visible: true },
          { id: 'cal-work', name: 'Work', color: '#123456', visible: true },
        ],
        defaultCalendarId: 'bday-1',
      })
      const account = installCalendarAccount({ existing: [{ uid: 'bday-1', name: 'Birthdays' }, { uid: 'cal-work', name: 'Work' }] })
      markManaged(['bday-1'])
      await dropFiles([ics('Work', ['Event one', 'Event two'])])

      expect(screen.queryByText('Birthdays')).toBeNull()
      fireEvent.click(await screen.findByRole('button', { name: 'Import 2 events' }))
      await waitFor(() => expect(onImportComplete).toHaveBeenCalledWith(2))
      expect(account.batchCalls).toEqual([{ collectionUid: 'cal-work', summaries: ['Event one', 'Event two'], outcome: 'ok' }])
    })

    it('does not offer or default to a retired Birthdays calendar either', async () => {
      useCalendarListStore.setState({
        calendars: [
          { id: 'bday-old', name: 'Old Birthdays', color: '#f59e0b', visible: true },
          { id: 'cal-work', name: 'Work', color: '#123456', visible: true },
        ],
        defaultCalendarId: 'bday-old',
      })
      const account = installCalendarAccount({ existing: [{ uid: 'bday-old', name: 'Old Birthdays' }, { uid: 'cal-work', name: 'Work' }] })
      useBirthdayMarkerStore.setState({ snapshot: { epoch: getAccountEpoch(), fingerprint: 'c3a-calendar-import', activeIds: [], retiredIds: ['bday-old'] } })
      await dropFiles([ics('Work', ['Event one', 'Event two'])])

      expect(screen.queryByText('Old Birthdays')).toBeNull()
      fireEvent.click(await screen.findByRole('button', { name: 'Import 2 events' }))
      await waitFor(() => expect(onImportComplete).toHaveBeenCalledWith(2))
      expect(account.batchCalls).toEqual([{ collectionUid: 'cal-work', summaries: ['Event one', 'Event two'], outcome: 'ok' }])
    })

    it('falls back from a retired default past a read-only shared calendar to a writable one', async () => {
      useCalendarListStore.setState({
        calendars: [
          { id: 'bday-old', name: 'Old Birthdays', color: '#f59e0b', visible: true, accessLevel: 1 },
          { id: 'cal-shared', name: 'Shared', color: '#3b82f6', visible: true, accessLevel: 0 },
          { id: 'cal-work', name: 'Work', color: '#123456', visible: true, accessLevel: 2 },
        ],
        defaultCalendarId: 'bday-old',
      })
      const account = installCalendarAccount({ existing: [{ uid: 'bday-old', name: 'Old Birthdays' }, { uid: 'cal-shared', name: 'Shared' }, { uid: 'cal-work', name: 'Work' }] })
      useBirthdayMarkerStore.setState({ snapshot: { epoch: getAccountEpoch(), fingerprint: 'c3a-calendar-import', activeIds: [], retiredIds: ['bday-old'] } })
      await dropFiles([ics('Work', ['Event one', 'Event two'])])

      fireEvent.click(await screen.findByRole('button', { name: 'Import 2 events' }))
      await waitFor(() => expect(onImportComplete).toHaveBeenCalledWith(2))
      expect(account.batchCalls).toEqual([{ collectionUid: 'cal-work', summaries: ['Event one', 'Event two'], outcome: 'ok' }])
    })

    it('with only a managed calendar, offers none, keeps “Create new”, and writes nothing into it', async () => {
      useCalendarListStore.setState({ calendars: [{ id: 'bday-1', name: 'Birthdays', color: '#f59e0b', visible: true }], defaultCalendarId: 'bday-1' })
      const account = installCalendarAccount({ existing: [{ uid: 'bday-1', name: 'Birthdays' }] })
      markManaged(['bday-1'])
      await dropFiles([ics('Work', ['Event one'])])

      expect(screen.queryByText('Birthdays')).toBeNull()
      expect(screen.getByText('Create new')).toBeInTheDocument()
      const importNow = screen.queryByRole('button', { name: 'Import 1 events' }) ?? screen.queryByRole('button', { name: 'Import 1 event' })
      if (importNow && !(importNow as HTMLButtonElement).disabled) fireEvent.click(importNow)
      await act(async () => {})
      expect(account.batchCalls).toEqual([])
      expect(useCalendarStore.getState().events.filter((event) => event.calendarId === 'bday-1')).toEqual([])
    })
  })

  it('C3a-R7 control: a single-calendar import into an existing calendar reports its true count', async () => {
    const account = installCalendarAccount({ existing: [{ uid: 'cal-work', name: 'Work' }] })
    await dropFiles([ics('Work', ['Event one', 'Event two'])])
    fireEvent.click(await screen.findByRole('button', { name: 'Import 2 events' }))

    await waitFor(() => expect(onImportComplete).toHaveBeenCalledWith(2))
    expect(screen.getByText('2 events imported')).toBeInTheDocument()
    expect(account.batchCalls).toEqual([{ collectionUid: 'cal-work', summaries: ['Event one', 'Event two'], outcome: 'ok' }])
    expect(useCalendarStore.getState().events.map((event) => event.title)).toEqual(['Event one', 'Event two'])
  })

  it('imports the series after a detached timed occurrence changed to all-day', async () => {
    const account = installCalendarAccount({ existing: [{ uid: 'cal-work', name: 'Work' }] })
    const event = (...lines: string[]) => new File([[
      'BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:weekly', ...lines,
      'END:VEVENT', 'END:VCALENDAR',
    ].join('\r\n')], 'weekly.ics', { type: 'text/calendar' })
    const detached = (stamp: string) => event('DTSTAMP:' + stamp, 'SUMMARY:Moved', 'RECURRENCE-ID:20260608T090000Z',
      'DTSTART;VALUE=DATE:20260608', 'DTEND;VALUE=DATE:20260609')
    const master = event('SUMMARY:Weekly', 'DTSTART:20260601T090000Z', 'DTEND:20260601T100000Z',
      'RRULE:FREQ=WEEKLY;COUNT=3')
    const { container } = await dropFiles([detached('20260601T100000Z')])
    fireEvent.click(await screen.findByRole('button', { name: 'Import 1 events' }))
    await screen.findByText('1 events imported')
    const again = async (file: File) => {
      fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [file] } })
      fireEvent.click(await screen.findByRole('button', { name: 'Import 1 events' }))
    }
    await again(detached('20260602T100000Z'))
    fireEvent.click(await screen.findByRole('button', { name: 'Continue' }))
    await screen.findByText('1 already imported event was skipped.')
    await again(master)
    await screen.findByText('1 events imported')
    expect(account.batchCalls.map(call => call.summaries)).toEqual([['Moved'], ['Weekly']])
    expect(useCalendarStore.getState().events.map(event => event.uid)).toEqual([expect.stringMatching(/^import-/), 'weekly'])
  })

  describe('importing the same file again', () => {
    const file = () => new File([[
      'BEGIN:VCALENDAR', 'VERSION:2.0',
      'BEGIN:VEVENT', 'UID:series', 'SUMMARY:Series', 'DTSTART:20260601T090000Z', 'DTEND:20260601T100000Z', 'RRULE:FREQ=DAILY;COUNT=3', 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:series', 'RECURRENCE-ID:20260602T090000Z', 'SUMMARY:Moved', 'DTSTART:20260602T120000Z', 'DTEND:20260602T130000Z', 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:alone', 'RECURRENCE-ID:20260701T090000Z', 'SUMMARY:First date', 'DTSTART:20260701T090000Z', 'DTEND:20260701T100000Z', 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:alone', 'RECURRENCE-ID:20260702T090000Z', 'SUMMARY:Second date', 'DTSTART:20260702T090000Z', 'DTEND:20260702T100000Z', 'END:VEVENT',
      'BEGIN:VEVENT', 'SUMMARY:No UID', 'DTSTART:20260801T090000Z', 'DTEND:20260801T100000Z', 'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n')], 'same.ics', { type: 'text/calendar' })

    it('saves the moved date with each copy of a series exported under the same UID', async () => {
      const account = installCalendarAccount({ existing: [{ uid: 'cal-work', name: 'Work' }] })
      const series = (label: string) => [
        'BEGIN:VEVENT', 'UID:series', 'SUMMARY:' + label, 'DTSTART:20260601T090000Z', 'RRULE:FREQ=DAILY;COUNT=3', 'END:VEVENT',
        'BEGIN:VEVENT', 'UID:series', 'RECURRENCE-ID:20260602T090000Z', 'SUMMARY:Moved ' + label, 'DTSTART:20260602T120000Z', 'END:VEVENT',
      ]
      const text = ['BEGIN:VCALENDAR', 'VERSION:2.0', ...series('A'), ...series('B'), 'END:VCALENDAR'].join('\r\n')
      await dropFiles([new File([text], 'copies.ics')])
      fireEvent.click(await screen.findByRole('button', { name: 'Import 2 events' }))
      await screen.findByText('2 events imported')
      const contents = account.stored.get('cal-work')!.map(item => item.content)
      expect(contents[0]).toContain('SUMMARY:Moved A')
      expect(contents[1]).toContain('SUMMARY:Moved B')
      expect(contents[1]).not.toContain('SUMMARY:Moved A')
      expect(contents[1]!.match(/^UID:import-/gm)).toHaveLength(2)
    })

    it('skips the events the calendar already has, a series counting once', async () => {
      const account = installCalendarAccount({ existing: [{ uid: 'cal-work', name: 'Work' }] })
      const { container } = await dropFiles([file()])
      fireEvent.click(await screen.findByRole('button', { name: 'Import 4 events' }))
      await screen.findByText('4 events imported')

      fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [file(), ics('New', ['New event'])] } })
      fireEvent.click(await screen.findByRole('button', { name: /Import all into one calendar/ }))
      fireEvent.click(importButton())
      fireEvent.click(await screen.findByRole('button', { name: 'Continue' }))
      await screen.findByText('1 events imported')
      expect(screen.getByText('4 already imported events were skipped.')).toBeInTheDocument()
      expect(account.batchCalls.map(({ summaries }) => summaries.length)).toEqual([4, 1])

      fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [ics('New', ['New event'])] } })
      fireEvent.click(await screen.findByRole('button', { name: 'Import 1 events' }))
      fireEvent.click(await screen.findByRole('button', { name: 'Continue' }))
      await screen.findByText('1 already imported event was skipped.')
      expect(account.batchCalls).toHaveLength(2)
      expect(useCalendarStore.getState().events).toHaveLength(5)
    })

    it('cancels without writing, defaults to Skip again and can add an independent copy', async () => {
      const account = installCalendarAccount({ existing: [{ uid: 'cal-work', name: 'Work' }] })
      const { container } = await dropFiles([ics('Work', ['Original'])])
      fireEvent.click(await screen.findByRole('button', { name: 'Import 1 events' }))
      await screen.findByText('1 events imported')
      fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [ics('Work', ['Copy'])] } })
      fireEvent.click(await screen.findByRole('button', { name: 'Import 1 events' }))
      fireEvent.click(await screen.findByText('Update'))
      fireEvent.keyDown(document, { key: 'Escape' })
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(account.batchCalls).toHaveLength(1)
      fireEvent.click(importButton())
      expect(await screen.findByRole('radio', { name: /^Skip/ })).toBeChecked()
      fireEvent.click(screen.getByText('Add copies'))
      fireEvent.click(screen.getByText('Continue'))
      await screen.findByText('1 events imported')
      const events = useCalendarStore.getState().events
      expect(events.map(event => event.title)).toEqual(['Original', 'Copy'])
      expect(events[1]!.uid).not.toBe(events[0]!.uid)
    })

    it('updates the displayed revision in place without creating a second event', async () => {
      useCalendarListStore.setState({ calendars: [{ id: 'cal-work', name: 'Work', color: '#123456', visible: true, accessLevel: 1 }] })
      const account = installCalendarAccount({ existing: [{ uid: 'cal-work', name: 'Work' }] })
      const { container } = await dropFiles([ics('Work', ['Original'])])
      fireEvent.click(await screen.findByRole('button', { name: 'Import 1 events' }))
      await screen.findByText('1 events imported')
      const original = useCalendarStore.getState().events[0]!
      const link = 'X-SILENTSUITE-IMPORT-SOURCE:google/account/work/event'
      useCalendarStore.setState({ events: [{ ...original, unknownProperties: [link] }] })
      const updateItem = vi.fn().mockResolvedValue('remote')
      useEtebaseStore.setState({ updateItem })
      fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [ics('Work', ['Edited'])] } })
      fireEvent.click(await screen.findByRole('button', { name: 'Import 1 events' }))
      fireEvent.click(await screen.findByText('Update'))
      fireEvent.click(screen.getByText('Update and import'))
      await screen.findByText('1 events imported')
      expect(updateItem).toHaveBeenCalledWith('calendar', original.id, expect.stringContaining('SUMMARY:Edited'),
        expect.objectContaining({ expectedRevision: 'v1' }))
      expect(updateItem.mock.calls[0]![2]).toContain(link)
      expect(account.batchCalls).toHaveLength(1)
      expect(useCalendarStore.getState().events).toMatchObject([{ id: original.id, title: 'Edited' }])
    })

    it('asks before creating separate calendars when one file was already imported', async () => {
      const account = installCalendarAccount({ existing: [{ uid: 'cal-work', name: 'Work' }] })
      useCalendarListStore.setState({ calendars: [{ id: 'cal-work', name: 'Work', color: '#123456', visible: true, accessLevel: 1 }] })
      const { container } = await dropFiles([ics('Work', ['Original'])])
      fireEvent.click(await screen.findByRole('button', { name: 'Import 1 events' }))
      await screen.findByText('1 events imported')
      fireEvent.change(container.querySelector('input[type="file"]')!, {
        target: { files: [ics('Work', ['Already here']), ics('Home', ['New'])] },
      })
      fireEvent.click(await screen.findByRole('button', { name: 'Import into 2 calendars' }))
      await screen.findByText('1 event already exists')
      expect(account.created).toHaveLength(0)
      fireEvent.click(screen.getByText('Continue'))
      await screen.findByText('1 events imported')
      expect(account.created.map(item => item.name)).toEqual(['Home'])
      expect(account.batchCalls.map(batch => batch.summaries)).toEqual([['Original'], ['New']])
    })

    it('writes nothing when the calendar cannot be read first, and keeps the events for a retry', async () => {
      const account = installCalendarAccount({ existing: [{ uid: 'cal-work', name: 'Work' }] })
      vi.spyOn(console, 'error').mockImplementation(() => {})
      account.server.readable = false
      await dropFiles([ics('Alpha', ['Alpha one'])])
      fireEvent.click(await screen.findByRole('button', { name: 'Import 1 events' }))
      await screen.findByText(/Couldn't check what is already saved/)
      expect(account.batchCalls).toEqual([])
      account.server.readable = true
      fireEvent.click(importButton())
      await screen.findByText('1 events imported')
    })
  })

  it('C3a-R7 events: a missing destination calendar reports no confirmed events and keeps every event for retry', async () => {
    // The chosen calendar is listed, but the account holds no such collection.
    const account = installCalendarAccount({ existing: [] })
    await dropFiles([ics('Work', ['Event one', 'Event two'])])
    fireEvent.click(await screen.findByRole('button', { name: 'Import 2 events' }))

    const message = await screen.findByText(/Imported 0 of 2 events/)
    expect(message.textContent).toMatch(caveat)
    expect(screen.queryByText(/events imported/)).toBeNull()
    expect(onImportComplete).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Import 2 events' })).toBeInTheDocument()
    expect(screen.getByText('Event one')).toBeInTheDocument()
    expect(screen.getByText('Event two')).toBeInTheDocument()
    expect(account.batchCalls).toEqual([])
    expect(useCalendarStore.getState().events).toEqual([])
  })

  it('C3a-R7 events: a file chosen while an import is pending is refused, so the failed import keeps its own file, preview and retry', async () => {
    let releaseBatch!: () => void
    const account = installCalendarAccount({
      existing: [{ uid: 'cal-work', name: 'Work' }],
      batches: ['offline-before-apply'],
      holdBatches: new Promise<void>((resolve) => { releaseBatch = resolve }),
    })
    // Never leave the held batch pending, even when an assertion fails first.
    onTestFinished(() => releaseBatch())
    const view = await dropFiles([ics('Work', ['Event one', 'Event two'])])
    const input = view.container.querySelector('input[type="file"]')!
    fireEvent.click(await screen.findByRole('button', { name: 'Import 2 events' }))
    await waitFor(() => expect(account.batchCalls).toHaveLength(1))

    // Another file while the first import is still pending, given time to be read if it were accepted.
    fireEvent.change(input, { target: { files: [ics('Other', ['Other event'])] } })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)) })
    expect(screen.queryByText('other.ics')).toBeNull()
    expect(screen.getByText('work.ics')).toBeInTheDocument()
    expect(screen.queryByText('Other event')).toBeNull()
    expect(screen.getByText('Event one')).toBeInTheDocument()

    await act(async () => { releaseBatch() })
    await screen.findByText(/Imported 0 of 2 events/)
    expect(screen.getByText('work.ics')).toBeInTheDocument()
    expect(screen.queryByText('Other event')).toBeNull()
    expect(screen.getByText('Event one')).toBeInTheDocument()
    expect(screen.getByText('Event two')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Import 2 events' }))
    await waitFor(() => expect(onImportComplete).toHaveBeenCalledWith(2))
    expect(account.batchCalls.map(({ summaries, outcome }) => [summaries, outcome])).toEqual([
      [['Event one', 'Event two'], 'offline-before-apply'],
      [['Event one', 'Event two'], 'ok'],
    ])
  })

  it('C3a-R7 events control: after an import settles, choosing another file still replaces the file, preview and retry', async () => {
    const account = installCalendarAccount({ existing: [{ uid: 'cal-work', name: 'Work' }], batches: ['offline-before-apply'] })
    const view = await dropFiles([ics('Work', ['Event one', 'Event two'])])
    const input = view.container.querySelector('input[type="file"]')!
    fireEvent.click(await screen.findByRole('button', { name: 'Import 2 events' }))
    await screen.findByText(/Imported 0 of 2 events/)

    fireEvent.change(input, { target: { files: [ics('Other', ['Other event'])] } })
    await screen.findByText('Other event')
    expect(screen.queryByText('Event one')).toBeNull()
    expect(screen.queryByText(/Imported 0 of 2 events/)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Import 1 events' }))

    await waitFor(() => expect(onImportComplete).toHaveBeenCalledWith(1))
    expect(screen.getByText('other.ics')).toBeInTheDocument()
    expect(account.batchCalls.map(({ summaries, outcome }) => [summaries, outcome])).toEqual([
      [['Event one', 'Event two'], 'offline-before-apply'],
      [['Other event'], 'ok'],
    ])
  })

  it('C3a-R8 events: when the second calendar cannot be created, only that file is kept and a lone retry creates only its calendar', async () => {
    const account = installCalendarAccount({ existing: [{ uid: 'cal-work', name: 'Work' }], uploads: ['ok', 'fail'] })
    await dropFiles([ics('Alpha', ['Alpha one', 'Alpha two']), ics('Beta', ['Beta one'])])
    fireEvent.click(await screen.findByRole('button', { name: 'Import into 2 calendars' }))

    // Alpha's calendar and events were acknowledged; Beta's events were never sent.
    const message = await screen.findByText(/Imported 2 of 3 events/)
    expect(message.textContent).not.toMatch(caveat)
    expect(onImportComplete).not.toHaveBeenCalled()
    expect(screen.queryByText(/events imported/)).toBeNull()
    expect(account.created.map(({ name }) => name)).toEqual(['Alpha'])
    expect(account.batchCalls.map(({ summaries }) => summaries)).toEqual([['Alpha one', 'Alpha two']])
    expect(useCalendarStore.getState().events.map((event) => event.title)).toEqual(['Alpha one', 'Alpha two'])

    // Only Beta stays for retry.
    expect(screen.queryByText('Alpha one')).toBeNull()
    expect(screen.getByText('Beta one')).toBeInTheDocument()

    fireEvent.click(importButton())
    await waitFor(() => expect(onImportComplete).toHaveBeenCalledWith(1))
    expect(screen.getByText('1 events imported')).toBeInTheDocument()

    // The retry creates Beta's own calendar once; Alpha's calendar and events are not created or sent again.
    expect(account.created.map(({ name }) => name)).toEqual(['Alpha', 'Beta'])
    const beta = account.created.find(({ name }) => name === 'Beta')!
    expect(account.batchCalls.slice(1)).toEqual([{ collectionUid: beta.uid, summaries: ['Beta one'], outcome: 'ok' }])
    expect(useCalendarStore.getState().events.map((event) => event.title)).toEqual(['Alpha one', 'Alpha two', 'Beta one'])
    // One report row per click, matching the screen: part saved, then saved.
    expect(reportRows()).toEqual([['calendar', 'partly_saved', false, undefined], ['calendar', 'saved', false, undefined]])
  })

  it('C3a-R8 events: when the first file\'s events are unconfirmed, retry reuses its created calendar and then imports the second file', async () => {
    const account = installCalendarAccount({ existing: [{ uid: 'cal-work', name: 'Work' }], batches: ['offline-before-apply'] })
    await dropFiles([ics('Alpha', ['Alpha one', 'Alpha two']), ics('Beta', ['Beta one'])])
    fireEvent.click(await screen.findByRole('button', { name: 'Import into 2 calendars' }))

    const message = await screen.findByText(/Imported 0 of 3 events/)
    expect(message.textContent).toMatch(caveat)
    expect(onImportComplete).not.toHaveBeenCalled()
    expect(account.created.map(({ name }) => name)).toEqual(['Alpha'])
    expect(useCalendarStore.getState().events).toEqual([])

    // Both files stay, still one calendar per file.
    expect(screen.getByRole('button', { name: 'Import into 2 calendars' })).toBeInTheDocument()
    expect(screen.getByText('alpha.ics -> 2 events')).toBeInTheDocument()
    expect(screen.getByText('beta.ics -> 1 event')).toBeInTheDocument()

    fireEvent.click(importButton())
    await waitFor(() => expect(onImportComplete).toHaveBeenCalledWith(3))
    expect(screen.getByText('3 events imported')).toBeInTheDocument()

    // Alpha's calendar is reused rather than created again; Beta gets its own.
    expect(account.created.map(({ name }) => name)).toEqual(['Alpha', 'Beta'])
    const [alpha, beta] = account.created
    expect(account.batchCalls).toEqual([
      { collectionUid: alpha!.uid, summaries: ['Alpha one', 'Alpha two'], outcome: 'offline-before-apply' },
      { collectionUid: alpha!.uid, summaries: ['Alpha one', 'Alpha two'], outcome: 'ok' },
      { collectionUid: beta!.uid, summaries: ['Beta one'], outcome: 'ok' },
    ])
    // Not confirmed, with the batch failure kept for the cause, then one saved row for both calendars.
    expect(reportRows()).toEqual([['calendar', 'uncertain', false, 'TypeError'], ['calendar', 'saved', false, undefined]])
  })
})
