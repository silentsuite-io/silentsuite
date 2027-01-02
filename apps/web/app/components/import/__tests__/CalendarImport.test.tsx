import { deserializeCalendarEvent } from '@silentsuite/core'
import { buildCalendarIcs, serializeEvents } from '@/app/lib/export-files'
import { describe, it, expect, afterEach, beforeEach, onTestFinished, vi } from 'vitest'
import { useFreeSelection } from '@/app/lib/hosted-plan'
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
import browserPaths from '@/app/lib/desktop-browser-paths.json'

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

const onDestination = vi.fn()
const onImportComplete = vi.fn()
const caveat = /may already be saved/i

const ics = (name: string, summaries: string[], uidPrefix = name, day = '20260601') => new File([[
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  `X-WR-CALNAME:${name}`,
  ...summaries.flatMap((summary, index) => [
    'BEGIN:VEVENT',
    `UID:${uidPrefix.toLowerCase()}-${index}`,
    `SUMMARY:${summary}`,
    `DTSTART:${day}T090000Z`,
    `DTEND:${day}T100000Z`,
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
  onBatch?: (attempt: number) => void
}) {
  const uploads = [...(options.uploads ?? [])]
  const batchPlan = [...(options.batches ?? [])]
  const created: { uid: string; name: string }[] = []
  const stored = new Map<string, { uid: string; content: string }[]>()
  const server = { readable: true }
  const batchCalls: { collectionUid: string; summaries: string[]; outcome: string }[] = []
  let collectionSequence = 0
  let itemSequence = 0
  const collection = (uid: string, meta: { name: string; color?: string }) => ({ uid, accessLevel: 1, getMeta: () => meta })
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
          options.onBatch?.(batchCalls.length)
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

async function dropFiles(files: File[], guided = false) {
  const view = renderWithIntl(<CalendarImport guided={guided} onDestination={onDestination} onImportComplete={onImportComplete} />)
  fireEvent.change(view.container.querySelector('input[type="file"]')!, { target: { files } })
  return view
}

const importButton = () => screen.getByRole('button', { name: /^Import (into \d+ calendars|\d+ events?)$/ })

describe('C3a CalendarImport reports only acknowledged events and retries only the rest', () => {
  beforeEach(() => {
    // Production queue configuration: plaintext create content is refused.
    _setEncryptedQueuePersistenceAvailableForTests(false)
    useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
    useAuthStore.setState({ hostedPlan: null, canWrite: () => true } as any)
    useCalendarStore.setState({ events: [] })
    useCalendarListStore.setState({ calendars: [{ id: 'cal-work', name: 'Work', color: '#123456', visible: true }], defaultCalendarId: 'cal-work' })
    toastMock.showErrorToast.mockReset()
    onDestination.mockReset()
    onImportComplete.mockReset()
    importReports.mockClear()
    useBirthdayMarkerStore.setState({ snapshot: null })
  })

  it.each([
    ['This action exceeds your hosted plan.', /Check your plan limits/],
    ['Write access required.', /Check that you can edit this calendar/],
  ] as const)('handles a refused calendar batch without replaying accepted events (%s)', async (message, advice) => {
    let refused = true
    const account = installCalendarAccount({
      existing: [{ uid: 'cal-work', name: 'Work' }],
      onBatch: attempt => {
        if (refused && attempt > 15) throw Object.assign(new Error(message), { name: 'PermissionDeniedError' })
      },
    })
    const titles = Array.from({ length: 400 }, (_, i) => `Event ${i}`)
    await dropFiles([ics('Work', titles)])
    fireEvent.click(await screen.findByRole('button', { name: 'Import 400 events' }))
    const result = await screen.findByText(/Imported 300 of 400 events/, {}, { timeout: 6000 })
    expect(result).toHaveTextContent(/100/)
    expect(result).toHaveTextContent(advice)
    expect(toastMock.showErrorToast).not.toHaveBeenCalled()
    expect(account.batchCalls).toHaveLength(16)
    expect(reportRows()).toEqual([['calendar', 'uncertain', false, 'PermissionDeniedError']])
    expect(useCalendarStore.getState().events).toHaveLength(300)
    refused = false
    fireEvent.click(screen.getByRole('button', { name: 'Import 100 events' }))
    await screen.findByText('100 events imported', {}, { timeout: 3000 })
    expect(account.batchCalls.slice(16).flatMap(call => call.summaries)).toEqual(titles.slice(300))
    expect(account.stored.get('cal-work')).toHaveLength(400)
  }, 12000)

  it('keeps the uncertainty warning when a lost response precedes a refusal of the same batch', async () => {
    const account = installCalendarAccount({
      existing: [{ uid: 'cal-work', name: 'Work' }],
      onBatch: attempt => {
        if (attempt === 1) throw Object.assign(new Error('Gateway timeout'), { status: 504 })
        throw Object.assign(new Error('Write access required.'), { name: 'PermissionDeniedError' })
      },
    })
    await dropFiles([ics('Work', ['Event'])])
    fireEvent.click(await screen.findByRole('button', { name: 'Import 1 event' }))
    const result = await screen.findByText(/Imported 0 of 1 events/, {}, { timeout: 4000 })
    expect(result).toHaveTextContent(caveat)
    expect(toastMock.showErrorToast).not.toHaveBeenCalled()
    expect(account.batchCalls).toHaveLength(2)
  })

  function setupFree(editableCollections = ['home']) {
    useAuthStore.setState({ hostedPlan: 'free', user: { id: 'owner', email: 'owner@example.test', planId: 'free', isAdmin: false, onboardedAt: null } })
    useFreeSelection.setState({ epoch: getAccountEpoch(), usage: {
      revision: 1, storagePercent: 0, ownedCollections: ['home'], editableCollections, incomingCollections: ['cal-work'],
    } })
    onTestFinished(() => { useAuthStore.setState({ user: null }) })
    onTestFinished(() => { useFreeSelection.setState({ epoch: -1, usage: null }) })
    useCalendarListStore.setState({ calendars: [
      { id: 'cal-work', name: 'Work', color: '#123456', visible: true, accessLevel: 2 },
      { id: 'home', name: 'Home', color: '#123456', visible: true, accessLevel: 1 },
    ] })
    return installCalendarAccount({ existing: [{ uid: 'cal-work', name: 'Work' }, { uid: 'home', name: 'Home' }] })
  }

  it.each(['unknown', 'paused', 'degraded'])('guided blocks imports when the destination is %s', async (reason) => {
    setupFree(['cal-work'])
    if (reason === 'degraded') {
      setupFree()
      useAuthStore.setState({ subscriptionStatus: 'billing_unavailable' })
      onTestFinished(() => { useAuthStore.setState({ subscriptionStatus: null }) })
    }
    if (reason === 'unknown') useAuthStore.setState({ hostedPlan: null })
    renderWithIntl(<CalendarImport guided onImportComplete={onImportComplete} />)
    expect(await screen.findByText(/Sync your account/)).toBeInTheDocument()
    expect(screen.queryByText('Create new')).toBeNull()
    expect(screen.queryByRole('radio')).toBeNull()
  })

  it('guided Free merges files into the existing writable calendar by default', async () => {
    const account = setupFree(['home', 'cal-work'])
    await dropFiles([ics('A', ['First']), ics('B', ['Second'])], true)
    await screen.findByText(/2 events found/)
    expect(screen.getByRole('radio', { name: 'All into one calendar' })).toBeChecked()
    expect(screen.queryByText('Create new')).toBeNull()
    fireEvent.click(importButton())
    await waitFor(() => expect(onImportComplete).toHaveBeenCalledWith(2))
    expect(onDestination).toHaveBeenCalledWith('home')
    expect(account.created).toEqual([])
    expect(account.batchCalls).toEqual([{ collectionUid: 'home', summaries: ['First', 'Second'], outcome: 'ok' }])
  })

  it.each([[20, true], [0, false]])('guided opens the first imported event when it is %s days away', async (days, moves) => {
    setupFree(['home', 'cal-work'])
    const today = new Date()
    useCalendarStore.setState({ currentDate: today })
    const start = new Date(today.getFullYear(), today.getMonth(), today.getDate() + days, 12)
    const stamp = [start.getFullYear(), start.getMonth() + 1, start.getDate()].map(part => String(part).padStart(2, '0')).join('')
    await dropFiles([ics('A', ['First'], 'A', stamp)], true)
    await screen.findByText(/1 event found/)
    fireEvent.click(importButton())
    await waitFor(() => expect(onImportComplete).toHaveBeenCalledWith(1))
    expect(useCalendarStore.getState().currentDate.toDateString()).toBe((moves ? start : today).toDateString())
  })

  it('guided rechecks a single destination after a duplicate decision', async () => {
    const account = setupFree()
    const files = [ics('A', ['First'])]
    const view = await dropFiles(files, true)
    fireEvent.click(await screen.findByRole('button', { name: /^Import 1 event?$/ }))
    await screen.findByText(/^1 events? imported$/)
    fireEvent.change(view.container.querySelector('input[type="file"]')!, { target: { files } })
    fireEvent.click(await screen.findByRole('button', { name: /^Import 1 event?$/ }))
    await screen.findByText('Add copies')
    act(() => useFreeSelection.setState({ usage: null }))
    expect(screen.queryByText('Add copies')).toBeNull()
    expect(screen.getByRole('status')).toBeInTheDocument()
    expect(account.batchCalls).toHaveLength(1)
  })

  it('guided discards the preview if the plan changes in either direction', async () => {
    setupFree()
    const files = [ics('A', ['First']), ics('B', ['Second'])]
    const view = await dropFiles(files, true)
    await screen.findByText('Only one')
    act(() => useAuthStore.setState({ hostedPlan: 'premium' }))
    expect(screen.queryByText(/events found/)).toBeNull()
    fireEvent.change(view.container.querySelector('input[type="file"]')!, { target: { files } })
    await screen.findByText('Create a calendar for each source')
    act(() => useAuthStore.setState({ hostedPlan: 'free', user: { id: 'owner', email: 'owner@example.test', planId: 'free', isAdmin: false, onboardedAt: null } }))
    expect(screen.queryByText(/events found/)).toBeNull()
  })

  it.each(['pause', 'owner', 'retry', 'admin'])('guided rechecks before every batch and retry on %s change', async (reason) => {
    setupFree()
    if (reason === 'admin') useAuthStore.setState({ hostedPlan: 'premium' })
    const account = installCalendarAccount({
      existing: [{ uid: 'home', name: 'Home' }],
      onBatch: attempt => {
        if (attempt !== 1) return
        if (reason === 'owner') {
          useAuthStore.setState({ user: null })
        } else if (reason === 'admin') {
          useCalendarListStore.setState({ calendars: [{ id: 'home', name: 'Home', color: '#123456', visible: true, accessLevel: 2 }] })
        } else {
          useFreeSelection.setState({ usage: null })
          if (reason === 'retry') throw new Error('Try again')
        }
      },
    })
    await dropFiles([ics('A', Array.from({ length: 21 }, (_, i) => String(i)))], true)
    fireEvent.click(await screen.findByRole('button', { name: 'Import 21 events' }))
    await waitFor(() => expect(importReports).toHaveBeenCalled(), { timeout: 3500 })
    expect(account.batchCalls).toHaveLength(1)
    expect(useCalendarStore.getState().events).toHaveLength(reason === 'retry' ? 0 : 20)
    expect(onImportComplete).not.toHaveBeenCalled()
  })

  it('guided does not advance the guide after dismissal during a save', async () => {
    setupFree()
    let finish!: () => void
    const holdBatches = new Promise<void>(resolve => { finish = resolve })
    const account = installCalendarAccount({ existing: [{ uid: 'home', name: 'Home' }], holdBatches })
    const view = await dropFiles([ics('A', ['First'])], true)
    fireEvent.click(await screen.findByRole('button', { name: /^Import 1 event?$/ }))
    await waitFor(() => expect(account.batchCalls).toHaveLength(1))
    view.unmount()
    await act(async () => { finish() })
    expect(useCalendarStore.getState().events).toHaveLength(1)
    expect(onImportComplete).not.toHaveBeenCalled()
  })

  it.each(['Premium', 'legacy', 'self-hosted'])('guided %s keeps separate creation and never defaults to a shared calendar', async (plan) => {
    const account = setupFree()
    if (plan === 'Premium') useAuthStore.setState({ hostedPlan: 'premium' })
    else if (plan === 'legacy') {
      useAuthStore.setState({ hostedPlan: null, legacyPlanConfirmed: true })
      onTestFinished(() => { useAuthStore.setState({ legacyPlanConfirmed: false }) })
    }
    else {
      useAuthStore.setState({ hostedPlan: null, user: { id: 'self-hosted', email: 'owner@example.test', planId: 'self-hosted', isAdmin: true, onboardedAt: null } })
      onTestFinished(() => { useAuthStore.setState({ user: null }) })
    }
    await dropFiles([ics('A', ['First']), ics('B', ['Second'])], true)
    await screen.findByText(/2 events found/)
    expect(screen.queryByRole('radio')).toBeNull()
    expect(importButton()).toHaveTextContent('Import into 2 calendars')
    fireEvent.click(screen.getByText('Import all into one calendar'))
    expect(screen.queryByText('Work')).toBeNull()
    expect(screen.getByText('Home')).toBeInTheDocument()
    fireEvent.click(importButton())
    await screen.findByText('2 events imported')
    expect(account.batchCalls.map(batch => batch.collectionUid)).toEqual(['home'])
  })

  const seriesFile = (name: string, minutes: number, extra: string[] = [], calendar?: string) => new File([[
    'BEGIN:VCALENDAR', 'VERSION:2.0', ...(calendar ? ['X-WR-CALNAME:' + calendar] : []),
    'BEGIN:VEVENT', 'UID:same', ...extra, 'SUMMARY:Meeting', 'DTSTART:20260601T090000Z', 'DTEND:20260601T100000Z',
    'RRULE:FREQ=DAILY;COUNT=3', 'BEGIN:VALARM', 'ACTION:DISPLAY', 'DESCRIPTION:Meeting',
    'TRIGGER:-PT' + minutes + 'M', 'END:VALARM', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:same', 'RECURRENCE-ID:20260602T090000Z', 'SUMMARY:Moved', 'DTSTART:20260602T120000Z', 'DTEND:20260602T130000Z', 'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n')], name + '.ics', { type: 'text/calendar' })

  it('guided treats two same-named exports in a new selection as separate sources', async () => {
    const account = setupFree()
    const files = [seriesFile('calendar', 15), seriesFile('calendar', 30)]
    const { container } = await dropFiles(files, true)
    fireEvent.click(await screen.findByRole('button', { name: 'Import 2 events' }))
    await screen.findByText('2 events imported')
    expect(new Set(useCalendarStore.getState().events.map(event => event.uid)).size).toBe(2)
    fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [files[1]!] } })
    fireEvent.click(await screen.findByRole('button', { name: /^Import 1 event?$/ }))
    fireEvent.click(await screen.findByText('Update'))
    fireEvent.click(screen.getByText('Update and import'))
    await screen.findByText(/Each event needs one matching original/)
    expect(account.batchCalls).toHaveLength(1)
  })

  it('guided keeps different alerts in equally named files, even when one was imported before', async () => {
    const account = setupFree()
    const files = [seriesFile('calendar', 15), seriesFile('calendar', 30)]
    const { container } = await dropFiles([files[0]!], true)
    fireEvent.click(await screen.findByRole('button', { name: /^Import 1 event?$/ }))
    await screen.findByText(/^1 events? imported$/)
    const again = async () => {
      fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files } })
      fireEvent.click(await screen.findByRole('button', { name: 'Import 2 events' }))
      fireEvent.click(await screen.findByText('Continue'))
    }
    await again()
    await screen.findByText(/^1 events? imported$/)
    expect(new Set(useCalendarStore.getState().events.map(event => JSON.stringify(event.alarms))).size).toBe(2)
    files.reverse()
    await again()
    await screen.findByText('2 already imported events were skipped.')
    expect(account.batchCalls).toHaveLength(2)
  })

  it('guided compares the phone-visible series without export metadata in either direction', async () => {
    setupFree()
    const phone = seriesFile('Phone', 15)
    const web = seriesFile('Export', 15, ['SEQUENCE:2', 'X-GOOGLE-EXAMPLE:value', 'ATTENDEE:mailto:owner@example.test'])
    for (const [first, next] of [[phone, web], [web, phone]] as const) {
      const current = installCalendarAccount({ existing: [{ uid: 'home', name: 'Home' }] })
      useCalendarStore.setState({ events: [] })
      const view = await dropFiles([first], true)
      fireEvent.click(await screen.findByRole('button', { name: /^Import 1 event?$/ }))
      await screen.findByText(/^1 events? imported$/)
      fireEvent.change(view.container.querySelector('input[type="file"]')!, { target: { files: [next] } })
      fireEvent.click(await screen.findByRole('button', { name: /^Import 1 event?$/ }))
      fireEvent.click(await screen.findByText('Continue'))
      await screen.findByText(/already imported event was skipped/)
      expect(current.batchCalls).toHaveLength(1)
      view.unmount()
    }
  })

  it('guided keeps an available UID for the ordinary picker and only stores a hashed source', async () => {
    const account = setupFree()
    const file = seriesFile('Private name', 15)
    const view = await dropFiles([file], true)
    fireEvent.click(await screen.findByRole('button', { name: /^Import 1 event?$/ }))
    await screen.findByText(/^1 events? imported$/)
    const event = useCalendarStore.getState().events[0]!
    expect(event.uid).toBe('same')
    expect(event.unknownProperties?.[0]).toMatch(/^X-SILENTSUITE-IMPORT-FILE:[a-f0-9]{64}$/)
    expect(event.unknownProperties?.join('')).not.toContain('Private name')
    view.unmount()
    useCalendarListStore.setState({ defaultCalendarId: 'home' })
    await dropFiles([file])
    fireEvent.click(await screen.findByRole('button', { name: /^Import 1 event?$/ }))
    fireEvent.click(await screen.findByText('Continue'))
    await screen.findByText(/already imported event was skipped/)
    expect(account.batchCalls).toHaveLength(1)
  })

  it('guided distinguishes a changed custom offset from an identical export', async () => {
    const account = setupFree()
    const file = (offset: string, stamp = '20260501') => new File([buildCalendarIcs([
      'BEGIN:VTIMEZONE', 'TZID:Office', 'LAST-MODIFIED:' + stamp + 'T090000Z', 'BEGIN:STANDARD', 'DTSTART:19700101T000000',
      'TZOFFSETFROM:+0100', 'TZOFFSETTO:' + offset, 'END:STANDARD', 'END:VTIMEZONE',
      'BEGIN:VEVENT', 'UID:same', 'SUMMARY:Meeting', 'DTSTART;TZID=Office:20260601T090000',
      'DTEND;TZID=Office:20260601T100000', 'END:VEVENT',
    ])], 'meetings.ics', { type: 'text/calendar' })
    const { container } = await dropFiles([file('+0100')], true)
    fireEvent.click(await screen.findByRole('button', { name: /^Import 1 event?$/ }))
    await screen.findByText(/^1 events? imported$/)
    for (const offset of ['+0100', '+0200']) {
      fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [file(offset, '20260502')] } })
      fireEvent.click(await screen.findByRole('button', { name: /^Import 1 event?$/ }))
      const next = await screen.findByText('Continue')
      expect(!!screen.queryByText(/1 matching event has different details/)).toBe(offset === '+0200')
      fireEvent.click(next)
      await screen.findByText(/already imported event was skipped/)
    }
    expect(account.batchCalls).toHaveLength(1)
  })

  it('guided skips and updates a changed alarm from the same file', async () => {
    const account = setupFree()
    const { container } = await dropFiles([seriesFile('A', 15)], true)
    const start = async () => {
      fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [seriesFile('A', 30)] } })
      fireEvent.click(await screen.findByRole('button', { name: /^Import 1 event?$/ }))
    }
    fireEvent.click(await screen.findByRole('button', { name: /^Import 1 event?$/ }))
    await screen.findByText(/^1 events? imported$/)
    const updateItem = vi.fn().mockResolvedValue('remote')
    useEtebaseStore.setState({ updateItem })
    await start()
    await screen.findByText(/1 matching event has different details/)
    fireEvent.click(await screen.findByText('Continue'))
    await screen.findByText(/already imported event was skipped/)
    expect(updateItem).not.toHaveBeenCalled()
    await start()
    fireEvent.click(await screen.findByText('Update'))
    fireEvent.click(screen.getByText('Update and import'))
    await screen.findByText(/^1 events? imported$/)
    expect(updateItem.mock.calls[0]![2]).toContain('TRIGGER:-PT30M')
    expect(account.batchCalls).toHaveLength(1)
  })

  it('links to the Google Calendar export page, which the desktop app opens', () => {
    renderWithIntl(<CalendarImport />)
    fireEvent.click(screen.getByRole('button', { name: /Google Calendar/ }))
    expect(browserPaths.downloadUrls).toContain(screen.getByRole<HTMLAnchorElement>('link').href)
  })

  // Browsers number a download whose name is taken. Each row: the first import, later exports.
  it.each([
    ['Calendar', ['Calendar (1)', 'Calendar (2)']],
    ['Calendar', ['Calendar(1)', 'Calendar(2)']],
    ['Calendar', ['Calendar-1', 'Calendar-2']],
    ['Calendar', ['Calendar 2', 'Calendar 3']],
    ['Calendar (1)', ['Calendar', 'Calendar (3)']],
    ['Calendar', ['Calendar (1)', 'Calendar (2)'], 'Team'],
    ['Calendar (1)', ['Calendar', 'Calendar (2)'], 'Calendar'],
  ])('guided updates events of %s from the exports the browser named %j (calendar name %s)', async (first, later, calendar?: string) => {
    const account = setupFree()
    const { container } = await dropFiles([seriesFile(first, 15, [], calendar)], true)
    fireEvent.click(await screen.findByRole('button', { name: /^Import 1 event?$/ }))
    await screen.findByText(/^1 events? imported$/)
    const original = useCalendarStore.getState().events[0]!
    const items = account.stored.get('home')!
    for (const [index, name] of later.entries()) {
      const updateItem = vi.fn(async (_type: string, _id: string, content: string, options?: { onSaved?: (etag: string) => void }) => {
        const etag = `saved-${index}`
        Object.assign(items[0]!, { content, etag, encryptedItem: { lastEtag: etag } })
        options?.onSaved?.(etag)
        return 'remote'
      })
      useEtebaseStore.setState({ updateItem } as any)
      fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [seriesFile(name, 30 + index, [], calendar)] } })
      fireEvent.click(await screen.findByRole('button', { name: /^Import 1 event?$/ }))
      await screen.findByText(/1 matching event has different details/)
      fireEvent.click(await screen.findByText('Update'))
      fireEvent.click(screen.getByText('Update and import'))
      await screen.findByText(/^1 events? imported$/)
      expect(updateItem.mock.calls[0]![1]).toBe(original.id)
      expect(updateItem.mock.calls[0]![2]).toContain(`TRIGGER:-PT${30 + index}M`)
    }
    expect(account.batchCalls).toHaveLength(1)
  })

  it('guided recognises events that came with a renamed export in the next one', async () => {
    const account = setupFree()
    const file = (name: string, titles: string[]) => new File([buildCalendarIcs(titles.flatMap((title, index) => [
      'BEGIN:VEVENT', `UID:event-${index}`, `SUMMARY:${title}`, 'DTSTART:20260601T090000Z', 'DTEND:20260601T100000Z', 'END:VEVENT',
    ]))], name + '.ics', { type: 'text/calendar' })
    const { container } = await dropFiles([file('Calendar', ['First'])], true)
    fireEvent.click(await screen.findByRole('button', { name: /^Import 1 event?$/ }))
    await screen.findByText(/^1 events? imported$/)
    fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [file('Calendar-1', ['First', 'Second'])] } })
    fireEvent.click(await screen.findByRole('button', { name: 'Import 2 events' }))
    fireEvent.click(await screen.findByText('Continue'))
    await screen.findByText(/^1 events? imported$/)
    fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [file('Calendar-2', ['First', 'Second, moved'])] } })
    fireEvent.click(await screen.findByRole('button', { name: 'Import 2 events' }))
    await screen.findByText(/1 matching event has different details/)
    fireEvent.click(screen.getByText('Continue'))
    await screen.findByText('2 already imported events were skipped.')
    expect(account.batchCalls.map(({ summaries }) => summaries)).toEqual([['First'], ['Second']])
  })

  it.each([
    ['another numbered calendar', 'Semester 1', ['Semester 2']],
    ['a date', 'Plan 2026', ['Plan 2026-12']],
    ['both files chosen together', 'Calendar', ['Calendar', 'Calendar (1)']],
    ['a calendar named Work 2', 'Work', ['Work 2'], true],
    ['a calendar named Team 1', 'Team', ['Team-1'], true],
  ])('guided keeps %s apart from a file imported before', async (_, first, names, named = false) => {
    // The calendar's own name, in the file.
    const calendar = (name: string) => named ? name.replace('-', ' ') : undefined
    const account = setupFree()
    const { container } = await dropFiles([seriesFile(first, 15, [], calendar(first))], true)
    fireEvent.click(await screen.findByRole('button', { name: /^Import 1 event?$/ }))
    await screen.findByText(/^1 events? imported$/)
    fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: names.map(name => seriesFile(name, name === first ? 15 : 30, [], calendar(name))) } })
    fireEvent.click(await screen.findByRole('button', { name: new RegExp(`^Import ${names.length} events?$`) }))
    if (names.length > 1) fireEvent.click(await screen.findByText('Continue'))
    await screen.findByText(/^1 events? imported$/)
    expect(new Set(useCalendarStore.getState().events.map(event => JSON.stringify(event.alarms))).size).toBe(2)
    expect(account.batchCalls).toHaveLength(2)
  })

  it('guided recognises a renamed identical export without authorising Update', async () => {
    const account = setupFree()
    const { container } = await dropFiles([seriesFile('A', 15)], true)
    fireEvent.click(await screen.findByRole('button', { name: /^Import 1 event?$/ }))
    await screen.findByText(/^1 events? imported$/)
    fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [seriesFile('New', 15)] } })
    fireEvent.click(await screen.findByRole('button', { name: /^Import 1 event?$/ }))
    fireEvent.click(await screen.findByText('Update'))
    fireEvent.click(screen.getByText('Update and import'))
    await screen.findByText(/Each event needs one matching original/)
    expect(account.batchCalls).toHaveLength(1)
  })

  it.each(['A', 'B', 'legacy'])('guided imports %s alone before both, without losing either alarm', async (first) => {
    const account = setupFree()
    const a = seriesFile('A', 15)
    const b = seriesFile('B', 30)
    const legacy = first === 'legacy'
    if (legacy) useCalendarListStore.setState({ defaultCalendarId: 'home' })
    const view = await dropFiles([first === 'A' ? a : b], !legacy)
    fireEvent.click(await screen.findByRole('button', { name: /^Import 1 event?$/ }))
    await screen.findByText(/^1 events? imported$/)
    view.unmount()
    const original = useCalendarStore.getState().events[0]!
    const updateItem = vi.fn().mockResolvedValue('remote')
    useEtebaseStore.setState({ updateItem })
    await dropFiles(first === 'A' ? [b, a] : [a, b], true)
    fireEvent.click(await screen.findByRole('button', { name: 'Import 2 events' }))
    fireEvent.click(await screen.findByText('Update'))
    fireEvent.click(screen.getByText('Update and import'))
    if (legacy) {
      await screen.findByText(/Each event needs one matching original/)
      expect(updateItem).not.toHaveBeenCalled()
      fireEvent.click(importButton())
      fireEvent.click(await screen.findByText('Continue'))
    } else {
      await waitFor(() => expect(updateItem).toHaveBeenCalledTimes(1))
      expect(updateItem.mock.calls[0]![1]).toBe(original.id)
      expect(updateItem.mock.calls[0]![2]).toContain(first === 'A' ? 'TRIGGER:-PT15M' : 'TRIGGER:-PT30M')
    }
    await waitFor(() => expect(account.batchCalls).toHaveLength(2))
    expect(account.batchCalls.map(batch => batch.summaries.length)).toEqual([1, 1])
    expect(new Set(useCalendarStore.getState().events.map(event => JSON.stringify(event.alarms))).size).toBe(2)
  })

  it('guided assigns the plain UID independently of file order and updates only the qualified source', async () => {
    const run = async (files: File[]) => {
      const account = setupFree()
      useCalendarStore.setState({ events: [] })
      const view = await dropFiles(files, true)
      fireEvent.click(await screen.findByRole('button', { name: 'Import 2 events' }))
      await screen.findByText('2 events imported')
      const events = useCalendarStore.getState().events
      return { account, view, plain: events.find(event => event.uid === 'same')!, qualified: events.find(event => event.uid !== 'same')! }
    }
    const a = seriesFile('A', 15)
    const b = seriesFile('B', 30)
    const first = await run([b, a])
    first.view.unmount()
    const second = await run([a, b])
    expect(first.plain.alarms).toEqual(second.plain.alarms)
    expect(first.qualified.uid).toBe(second.qualified.uid)
    const updateItem = vi.fn().mockResolvedValue('remote')
    useEtebaseStore.setState({ updateItem })
    const changed = seriesFile(second.qualified === useCalendarStore.getState().events[0] ? 'A' : 'B', 45)
    fireEvent.change(second.view.container.querySelector('input[type="file"]')!, { target: { files: [changed] } })
    fireEvent.click(await screen.findByRole('button', { name: /^Import 1 event?$/ }))
    fireEvent.click(await screen.findByText('Update'))
    fireEvent.click(screen.getByText('Update and import'))
    await screen.findByText(/^1 events? imported$/)
    expect(updateItem.mock.calls[0]![1]).toBe(second.qualified.id)
    expect(updateItem.mock.calls[0]![2]).toContain('TRIGGER:-PT45M')
    expect(second.account.batchCalls).toHaveLength(1)
  })

  it('guided retries a subset after the first batch was saved, even with no local cache', async () => {
    setupFree()
    const account = installCalendarAccount({ existing: [{ uid: 'home', name: 'Home' }], batches: ['ok', 'offline-before-apply'] })
    const b = seriesFile('B', 30)
    const first = await dropFiles([b, ics('Other', Array.from({ length: 19 }, (_, i) => String(i))), seriesFile('A', 15)], true)
    fireEvent.click(await screen.findByRole('button', { name: 'Import 21 events' }))
    await screen.findByText(/Imported 20 of 21 events/)
    first.unmount()
    useCalendarStore.setState({ events: [] })
    await dropFiles([b], true)
    fireEvent.click(await screen.findByRole('button', { name: /^Import 1 event?$/ }))
    fireEvent.click(await screen.findByText('Continue'))
    await screen.findByText(/already imported event was skipped/)
    expect(account.batchCalls).toHaveLength(2)
  })

  it('guided Free preserves conflicting series, deduplicates identical ones and survives reversed file order', async () => {
    const account = setupFree()
    const files = [seriesFile('Z', 15), seriesFile('A', 30), seriesFile('B', 30)]
    const { container } = await dropFiles(files, true)
    await screen.findByText(/events found/)
    fireEvent.click(importButton())
    fireEvent.click(await screen.findByRole('button', { name: 'Continue' }))
    await screen.findByText('2 events imported')
    const events = useCalendarStore.getState().events
    expect(new Set(events.map(event => event.uid)).size).toBe(2)
    expect(new Set(events.map(event => JSON.stringify(event.alarms))).size).toBe(2)
    for (const event of events) expect(event.overrides?.[0]).toContain('UID:' + event.uid)
    fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: files.reverse() } })
    await screen.findByText(/events found/)
    fireEvent.click(importButton())
    fireEvent.click(await screen.findByRole('button', { name: 'Continue' }))
    await screen.findByText('3 already imported events were skipped.')
    expect(account.batchCalls).toHaveLength(1)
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
      const importNow = screen.queryByRole('button', { name: 'Import 1 event' }) ?? screen.queryByRole('button', { name: 'Import 1 event' })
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
    fireEvent.click(await screen.findByRole('button', { name: 'Import 1 event' }))
    await screen.findByText('1 event imported')
    const again = async (file: File) => {
      fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [file] } })
      fireEvent.click(await screen.findByRole('button', { name: 'Import 1 event' }))
    }
    await again(detached('20260602T100000Z'))
    fireEvent.click(await screen.findByRole('button', { name: 'Continue' }))
    await screen.findByText('1 already imported event was skipped.')
    await again(master)
    await screen.findByText('1 event imported')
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

    function exportCopies(stamp: string, extraCopy = false) {
      const series = (label: string, hour: string, edit = label) => deserializeCalendarEvent(buildCalendarIcs([
        'BEGIN:VEVENT', 'UID:series', 'DTSTAMP:' + stamp, 'SUMMARY:' + label, 'DTSTART:20260601T' + hour + '0000Z',
        'CREATED:20260401T000000Z', 'LAST-MODIFIED:20260401T000000Z', 'RRULE:FREQ=DAILY;COUNT=3', 'END:VEVENT',
        'BEGIN:VEVENT', 'UID:series', 'DTSTAMP:' + stamp, 'RECURRENCE-ID:20260602T' + hour + '0000Z',
        'SUMMARY:Moved ' + edit, 'DTSTART:20260602T120000Z',
        'BEGIN:VALARM', 'UID:alarm-' + label, 'ACTION:DISPLAY', 'TRIGGER:-PT15M', 'END:VALARM', 'END:VEVENT',
      ]))
      const events = [series('A', '09'), series('B', '14')]
      // The third copy differs from the second only in the changed occurrence.
      if (extraCopy) events.push(series('B', '14', 'C'))
      const { vcomponents, skipped } = serializeEvents(events)
      expect(skipped).toBe(0)
      return buildCalendarIcs(vcomponents)
    }

    it('reports both copies in preview when a writer puts their changes together at the end', async () => {
      const account = installCalendarAccount({ existing: [{ uid: 'cal-work', name: 'Work' }] })
      const blocks = exportCopies('20260501T000000Z').match(/BEGIN:VEVENT[^]*?END:VEVENT/g)!
      const text = buildCalendarIcs([blocks[0]!, blocks[2]!, blocks[1]!, blocks[3]!])
      await dropFiles([new File([text], 'copies.ics')])
      expect(await screen.findAllByText(/invalid calendar data/)).toHaveLength(2)
      expect(account.batchCalls).toHaveLength(0)
    })

    it.each([false, true])('reloads each moved date with its own series and alarm (guided %s)', async guided => {
      const account = guided ? setupFree() : installCalendarAccount({ existing: [{ uid: 'cal-work', name: 'Work' }] })
      const three = exportCopies('20260501T000000Z', true)
      await dropFiles([new File([three], 'copies.ics')], guided)
      fireEvent.click(await screen.findByRole('button', { name: 'Import 3 events' }))
      await screen.findByText('3 events imported')
      const copies = account.stored.get(guided ? 'home' : 'cal-work')!.map(item => deserializeCalendarEvent(item.content))
      expect(copies.map(copy => copy.uid)).toEqual(['series', expect.stringMatching(/^import-/), expect.stringMatching(/^import-/)])
      expect(copies[1]!.uid).not.toBe(copies[2]!.uid)
      for (const [index, label] of ['A', 'B', 'C'].entries()) {
        const copy = copies[index]!
        expect(copy.overrides).toHaveLength(1)
        expect(copy.overrides![0]).toEqual(expect.arrayContaining([
          'UID:' + copy.uid, 'SUMMARY:Moved ' + label, 'UID:alarm-' + (index ? 'B' : 'A'), 'DTSTAMP:20260501T000000Z',
        ]))
      }
    })

    it.each(['RDATE:20260605T090000Z', 'SUMMARY:Single'])('skips timestamp-only changes for repeated UIDs with %s', async property => {
      const account = installCalendarAccount({ existing: [{ uid: 'cal-work', name: 'Work' }] })
      const file = (stamp: string) => new File([buildCalendarIcs(['09', '14'].flatMap(hour => [
        'BEGIN:VEVENT', 'UID:same', 'DTSTAMP:' + stamp, 'DTSTART:20260601T' + hour + '0000Z', property, 'END:VEVENT',
      ]))], 'copies.ics')
      const { container } = await dropFiles([file('20260501T000000Z')])
      fireEvent.click(await screen.findByRole('button', { name: 'Import 2 events' }))
      await screen.findByText('2 events imported')
      fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [file('20260502T000000Z')] } })
      fireEvent.click(await screen.findByRole('button', { name: 'Import 2 events' }))
      fireEvent.click(await screen.findByText('Continue'))
      await screen.findByText('2 already imported events were skipped.')
      expect(account.batchCalls).toHaveLength(1)
    })

    it.each([false, true])('skips repeated copies when only export timestamps change (guided %s)', async guided => {
      const account = guided ? setupFree() : installCalendarAccount({ existing: [{ uid: 'cal-work', name: 'Work' }] })
      const first = exportCopies('20260501T000000Z')
      expect(exportCopies('20260501T000000Z')).toBe(first)
      const next = exportCopies('20260502T000000Z')
      expect(first.match(/^DTSTAMP:/gm)).toHaveLength(4)
      expect(next).toBe(first.replaceAll('20260501T000000Z', '20260502T000000Z'))
      const { container } = await dropFiles([new File([first], 'copies.ics')], guided)
      fireEvent.click(await screen.findByRole('button', { name: 'Import 2 events' }))
      await screen.findByText('2 events imported')
      fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [new File([next], 'copies.ics')] } })
      fireEvent.click(await screen.findByRole('button', { name: 'Import 2 events' }))
      fireEvent.click(await screen.findByText('Continue'))
      await screen.findByText('2 already imported events were skipped.')
      expect(account.batchCalls).toHaveLength(1)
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
      await screen.findByText('1 event imported')
      expect(screen.getByText('4 already imported events were skipped.')).toBeInTheDocument()
      expect(account.batchCalls.map(({ summaries }) => summaries.length)).toEqual([4, 1])

      fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [ics('New', ['New event'])] } })
      fireEvent.click(await screen.findByRole('button', { name: 'Import 1 event' }))
      fireEvent.click(await screen.findByRole('button', { name: 'Continue' }))
      await screen.findByText('1 already imported event was skipped.')
      expect(account.batchCalls).toHaveLength(2)
      expect(useCalendarStore.getState().events).toHaveLength(5)
    })

    it('cancels without writing, defaults to Skip again and can add an independent copy', async () => {
      const account = installCalendarAccount({ existing: [{ uid: 'cal-work', name: 'Work' }] })
      const { container } = await dropFiles([ics('Work', ['Original'])])
      fireEvent.click(await screen.findByRole('button', { name: 'Import 1 event' }))
      await screen.findByText('1 event imported')
      fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [ics('Work', ['Copy'])] } })
      fireEvent.click(await screen.findByRole('button', { name: 'Import 1 event' }))
      fireEvent.click(await screen.findByText('Update'))
      fireEvent.keyDown(document, { key: 'Escape' })
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(account.batchCalls).toHaveLength(1)
      fireEvent.click(importButton())
      expect(await screen.findByRole('radio', { name: /^Skip/ })).toBeChecked()
      fireEvent.click(screen.getByText('Add copies'))
      fireEvent.click(screen.getByText('Continue'))
      await screen.findByText('1 event imported')
      const events = useCalendarStore.getState().events
      expect(events.map(event => event.title)).toEqual(['Original', 'Copy'])
      expect(events[1]!.uid).not.toBe(events[0]!.uid)
    })

    it.each(['unchanged', 'newer', 'pending'])('checks the displayed revision after a calendar refresh (%s)', async refresh => {
      useCalendarListStore.setState({ calendars: [{ id: 'cal-work', name: 'Work', color: '#123456', visible: true, accessLevel: 1 }] })
      const account = installCalendarAccount({ existing: [{ uid: 'cal-work', name: 'Work' }] })
      const { container } = await dropFiles([ics('Work', ['Original'])])
      fireEvent.click(await screen.findByRole('button', { name: 'Import 1 event' }))
      await screen.findByText('1 event imported')
      const original = useCalendarStore.getState().events[0]!
      const link = 'X-SILENTSUITE-IMPORT-SOURCE:google/account/work/event'
      useCalendarStore.setState({ events: [{ ...original, unknownProperties: [link] }] })
      const updateItem = vi.fn().mockResolvedValue('remote')
      useEtebaseStore.setState({ updateItem })
      fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [ics('Work', ['Edited'])] } })
      fireEvent.click(await screen.findByRole('button', { name: 'Import 1 event' }))
      fireEvent.click(await screen.findByText('Update'))
      const revision = refresh === 'unchanged' ? original.revision : refresh === 'newer' ? 'v2' : undefined
      act(() => useCalendarStore.setState(({ events }) => ({ events: events.map(event => ({ ...event, revision })) })))
      fireEvent.click(screen.getByText('Update and import'))
      if (refresh !== 'unchanged') {
        await screen.findByText(/Imported 0 of 1 events/)
        expect(updateItem).not.toHaveBeenCalled()
        expect(account.batchCalls).toHaveLength(1)
        return
      }
      await screen.findByText('1 event imported')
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
      fireEvent.click(await screen.findByRole('button', { name: 'Import 1 event' }))
      await screen.findByText('1 event imported')
      fireEvent.change(container.querySelector('input[type="file"]')!, {
        target: { files: [ics('Work', ['Already here']), ics('Home', ['New'])] },
      })
      fireEvent.click(await screen.findByRole('button', { name: 'Import into 2 calendars' }))
      await screen.findByText('1 event already exists')
      expect(account.created).toHaveLength(0)
      fireEvent.click(screen.getByText('Continue'))
      await screen.findByText('1 event imported')
      expect(account.created.map(item => item.name)).toEqual(['Home'])
      expect(account.batchCalls.map(batch => batch.summaries)).toEqual([['Original'], ['New']])
    })

    it('writes nothing when the calendar cannot be read first, and keeps the events for a retry', async () => {
      const account = installCalendarAccount({ existing: [{ uid: 'cal-work', name: 'Work' }] })
      vi.spyOn(console, 'error').mockImplementation(() => {})
      account.server.readable = false
      await dropFiles([ics('Alpha', ['Alpha one'])])
      fireEvent.click(await screen.findByRole('button', { name: 'Import 1 event' }))
      await screen.findByText(/Couldn't check what is already saved/)
      expect(account.batchCalls).toEqual([])
      account.server.readable = true
      fireEvent.click(importButton())
      await screen.findByText('1 event imported')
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
    fireEvent.click(screen.getByRole('button', { name: 'Import 1 event' }))

    await waitFor(() => expect(onImportComplete).toHaveBeenCalledWith(1))
    expect(screen.getByText('other.ics')).toBeInTheDocument()
    expect(account.batchCalls.map(({ summaries, outcome }) => [summaries, outcome])).toEqual([
      [['Event one', 'Event two'], 'offline-before-apply'],
      [['Other event'], 'ok'],
    ])
  })

  it.each(['Alpha', 'Beta'])('retries only the second calendar after creation fails (UID prefix %s)', async uidPrefix => {
    const account = installCalendarAccount({ existing: [{ uid: 'cal-work', name: 'Work' }], uploads: ['ok', 'fail'] })
    await dropFiles([ics('Alpha', ['Alpha one', 'Alpha two']), ics('Beta', ['Beta one'], uidPrefix)])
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
    expect(screen.getByText('1 event imported')).toBeInTheDocument()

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

describe('CalendarImport file size limit', () => {
  async function choose(megabytes: number) {
    const { container } = renderWithIntl(<CalendarImport onImportComplete={vi.fn()} />)
    const file = new File(['BEGIN:VCALENDAR\nBEGIN:VEVENT\nUID:a\nDTSTART:20260601T090000Z\nSUMMARY:One\nEND:VEVENT\nEND:VCALENDAR'], 'calendar.ics')
    Object.defineProperty(file, 'size', { value: megabytes * 1024 * 1024 })
    fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [file] } })
  }

  it('takes back a large exported file', async () => {
    await choose(50)
    expect(await screen.findByRole('button', { name: /Import 1 event/ })).toBeEnabled()
  })

  it('refuses a file over 50 MB', async () => {
    await choose(51)
    expect(await screen.findByText('File is too large. Maximum size is 50 MB.')).toBeVisible()
  })
})
