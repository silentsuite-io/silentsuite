import { describe, it, expect, beforeEach, onTestFinished, vi } from 'vitest'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { writeGoogleImportExperiment } from '@/app/lib/google-import/experiment'
import TaskImport from '../TaskImport'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { serializeTask, taskICalDateFromProperty } from '@silentsuite/core'
import type { Task } from '@silentsuite/core'
import { storedItemKey } from '@silentsuite/core/utils/ical-parser'
import type { NewTask } from '@/app/stores/use-task-store'
import { ImportIncompleteError } from '@/app/lib/import-outcome'
import { useExperimentalStore } from '@/app/stores/use-experimental-store'

const mocks = vi.hoisted(() => ({
  loadGoogleTasks: vi.fn(),
  importTasks: vi.fn(),
  createCollection: vi.fn(),
  readCollectionUids: vi.fn(async (
    _type: string, _listId: string, _facts: unknown, _match: (key: string, id: string, etag: string) => void,
  ): Promise<Set<string> | null> => new Set()),
  onImportComplete: vi.fn(),
}))

vi.mock('@/app/stores/use-task-store', () => ({
  useTaskStore: function useTaskStore<T>(selector: (state: {
    importTasks: typeof mocks.importTasks
  }) => T): T {
    return selector({ importTasks: mocks.importTasks })
  },
}))

vi.mock('@/app/stores/use-task-list-store', () => ({
  useTaskListStore: function useTaskListStore<T>(selector: (state: {
    lists: { id: string; name: string; color: string; visible: boolean }[]
    activeListId: string
  }) => T): T {
    return selector({
      lists: [{ id: 'default', name: 'Default', color: '#10b981', visible: true }],
      activeListId: 'default',
    })
  },
}))

vi.mock('@/app/stores/use-etebase-store', () => {
  const state = {
    createCollection: mocks.createCollection,
    resolveCollectionUid: (_type: string, uid: string) => uid,
    readCollectionUids: mocks.readCollectionUids,
  }
  return {
    useEtebaseStore: Object.assign(function useEtebaseStore<T>(selector: (current: typeof state) => T): T {
      return selector(state)
    }, { getState: vi.fn(() => state) }),
  }
})
vi.mock('@/app/stores/use-auth-store', () => ({ useAuthStore: { getState: () => ({ canWrite: () => true }) } }))

vi.mock('@/app/lib/config', async original => ({ ...await original<object>(), GOOGLE_IMPORT_CLIENT_ID: 'test' }))
vi.mock('@/app/lib/google-import/importer', () => ({
  loadGoogleTasks: mocks.loadGoogleTasks, loadGoogleCalendars: vi.fn(), loadGoogleContacts: vi.fn(), cancelGoogleImport: vi.fn(),
}))

describe('Google Tasks', () => {
  beforeEach(() => {
    localStorage.clear()
    mocks.importTasks.mockReset().mockResolvedValue(1)
    vi.stubEnv('NEXT_PUBLIC_GOOGLE_TASKS_IMPORT', 'true')
    mocks.loadGoogleTasks.mockReset()
    const open = vi.spyOn(window, 'open').mockReturnValue({ sessionStorage: { clear: vi.fn() }, close: vi.fn() } as unknown as Window)
    onTestFinished(() => { open.mockRestore(); vi.unstubAllEnvs(); localStorage.clear() })
    writeGoogleImportExperiment(true)
  })

  it('requires a separate opt-in and explicit source choice and confirmation', async () => {
    renderWithIntl(<TaskImport onImportComplete={mocks.onImportComplete} />)
    expect(screen.queryByText('Import from Google')).toBeNull()
    act(() => writeGoogleImportExperiment(true, 'tasks'))
    mocks.loadGoogleTasks.mockResolvedValue([
      { name: 'Family', tasks: [{ uid: 'a', title: 'Apples' }] },
      { name: 'Work', tasks: [{ uid: 'b', title: 'Review', completed: true, due_ical: { value: '20261230' } }] },
    ])
    fireEvent.click(screen.getByText('Import from Google'))
    const list = await screen.findByLabelText('Google task list')
    expect(screen.queryByText('Review')).toBeNull()
    fireEvent.change(list, { target: { value: 'all' } })
    expect(screen.getByText('Import 2 tasks')).toBeVisible()
    fireEvent.change(list, { target: { value: '1' } })
    expect(screen.getByText('Completed · Due 2026-12-30')).toBeVisible()
    expect(screen.queryByText('Apples')).toBeNull()
    expect(mocks.importTasks).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText('Import 1 task'))
    await waitFor(() => expect(mocks.importTasks).toHaveBeenCalledOnce())
    expect(mocks.importTasks.mock.calls[0]![0]).toMatchObject([{ uid: 'b', title: 'Review' }])
  })

  it('cancels a pending account read when a file replaces it', async () => {
    writeGoogleImportExperiment(true, 'tasks')
    mocks.loadGoogleTasks.mockReturnValue(new Promise(() => {}))
    const { container } = renderWithIntl(<TaskImport onImportComplete={mocks.onImportComplete} />)
    fireEvent.click(screen.getByText('Import from Google'))
    await waitFor(() => expect(mocks.loadGoogleTasks).toHaveBeenCalledOnce())
    const file = new File(['BEGIN:VTODO\nUID:file\nSUMMARY:File task\nEND:VTODO'], 'tasks.ics')
    fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [file] } })
    expect(mocks.loadGoogleTasks.mock.calls[0]![0].signal.aborted).toBe(true)
    expect(await screen.findByText('File task')).toBeVisible()
  })
})

describe('TaskImport categories normalization', () => {
  beforeEach(() => {
    mocks.importTasks.mockReset().mockResolvedValue(1)
    mocks.createCollection.mockReset()
    mocks.onImportComplete.mockReset()
  })

  it('normalizes categories in the built import payload', async () => {
    const { container } = renderWithIntl(<TaskImport onImportComplete={mocks.onImportComplete} />)

    const input = container.querySelector('input[type="file"]') as HTMLInputElement
    const file = new File(
      ['BEGIN:VTODO\nUID:vt-1\nSUMMARY:Review PR\nCATEGORIES: Work ,work,Home\nEND:VTODO'],
      'tasks.ics',
      { type: 'text/calendar' },
    )
    fireEvent.change(input, { target: { files: [file] } })

    const importButton = await screen.findByRole('button', { name: /Import 1 task/ })
    fireEvent.click(importButton)

    await waitFor(() => {
      expect(mocks.importTasks).toHaveBeenCalledTimes(1)
    })

    const payload = mocks.importTasks.mock.calls[0]![0] as Array<{ categories: string[] }>
    expect(payload[0]!.categories).toEqual(['Work', 'Home'])
  })
})

describe('TaskImport keeps source DTSTART and DUE identity (#66)', () => {
  beforeEach(() => {
    mocks.importTasks.mockReset().mockResolvedValue(1)
    mocks.onImportComplete.mockReset()
  })

  async function importParsed(...lines: string[]) {
    const { container } = renderWithIntl(<TaskImport onImportComplete={mocks.onImportComplete} />)
    const file = new File([['BEGIN:VTODO', 'SUMMARY:Zoned', ...lines, 'END:VTODO'].join('\n')], 'tasks.ics', { type: 'text/calendar' })
    fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [file] } })
    fireEvent.click(await screen.findByRole('button', { name: /Import 1 task/ }))
    await waitFor(() => expect(mocks.importTasks).toHaveBeenCalledTimes(1))
    return (mocks.importTasks.mock.calls[0]![0] as NewTask[])[0]!
  }

  it('maps independently zoned DTSTART and DUE through the shared classifier', async () => {
    const payload = await importParsed('UID:zoned', 'DTSTART;TZID=Europe/Berlin:20260530T080000', 'DUE;TZID=America/New_York:20260601T090000')

    const start = taskICalDateFromProperty('20260530T080000', { TZID: 'Europe/Berlin' })
    const due = taskICalDateFromProperty('20260601T090000', { TZID: 'America/New_York' })
    expect(payload).toMatchObject({ start_date: start.date, start_ical: start.source, due_date: due.date, due_ical: due.source })
    expect(payload.due_date!.toISOString()).toBe('2026-06-01T13:00:00.000Z')
    expect(payload.start_ical).toEqual({ kind: 'tzid', value: '20260530T080000', tzid: 'Europe/Berlin' })
  })

  it('keeps a date-only DUE as the same local day', async () => {
    const payload = await importParsed('UID:dated', 'DUE;VALUE=DATE:20260601')

    expect(payload.due_date).toEqual(new Date(2026, 5, 1))
    expect(payload.due_ical).toEqual({ kind: 'date', value: '20260601' })
    expect(payload.start_date).toBeNull()
  })
})

describe('TaskImport keeps what the file says about a task', () => {
  beforeEach(() => {
    mocks.importTasks.mockReset().mockResolvedValue(2)
    mocks.onImportComplete.mockReset()
  })

  it('keeps the repeat rule, changed dates, reminder, parent, progress, place, link, privacy, unknown fields, UID and dates', async () => {
    const zone = (id: string) => ['BEGIN:VTIMEZONE', `TZID:${id}`, 'BEGIN:STANDARD', 'DTSTART:19701025T030000', 'TZOFFSETFROM:+0200', 'TZOFFSETTO:+0100', 'END:STANDARD', 'END:VTIMEZONE']
    const series = [
      'DTSTART;TZID=Europe/Berlin:20270324T090000', 'DUE;TZID=Europe/Berlin:20270324T100000', 'RRULE:FREQ=WEEKLY', 'RELATED-TO:parent-1',
      'STATUS:IN-PROCESS', 'PERCENT-COMPLETE:40', 'LOCATION:Office', 'URL:https://example.org/t', 'CLASS:PRIVATE', 'X-OTHER-APP:kept',
      'BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER:-PT15M', 'END:VALARM',
    ]
    const moved = ['UID:series-1', 'RECURRENCE-ID;TZID=Europe/Berlin:20270331T090000', 'DTSTART;TZID=Europe/Berlin:20270401T090000', 'SUMMARY:Moved']
    const file = new File([[
      'BEGIN:VCALENDAR', 'VERSION:2.0', ...zone('Europe/Berlin'), ...zone('Asia/Tokyo'),
      'BEGIN:VTODO', ...moved, 'END:VTODO',
      'BEGIN:VTODO', 'UID:series-1', 'SUMMARY:Series', ...series, 'END:VTODO',
      'BEGIN:VTODO', 'UID:done-1', 'SUMMARY:Done', 'STATUS:COMPLETED', 'COMPLETED:20260105T101010Z', 'CREATED:20260101T000000Z', 'DUE:unreadable', 'END:VTODO',
      'END:VCALENDAR', '',
    ].join('\r\n')], 'tasks.ics', { type: 'text/calendar' })
    const { container } = renderWithIntl(<TaskImport onImportComplete={mocks.onImportComplete} />)
    fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [file] } })
    fireEvent.click(await screen.findByRole('button', { name: 'Import 2 tasks' }))
    await waitFor(() => expect(mocks.importTasks).toHaveBeenCalledTimes(1))

    const createItemsBatch = vi.fn(async (_type: string, items: { content: string }[]) => items.map((_, index) => `saved-${index}`))
    const { useTaskStore } = await vi.importActual<typeof import('@/app/stores/use-task-store')>('@/app/stores/use-task-store')
    const { useEtebaseStore } = await import('@/app/stores/use-etebase-store')
    vi.mocked(useEtebaseStore.getState).mockReturnValueOnce({ account: {}, createItemsBatch } as never)
    await useTaskStore.getState().importTasks(mocks.importTasks.mock.calls[0]![0])

    const [first, second] = createItemsBatch.mock.calls[0]![1].map(({ content }) => content)
    for (const line of ['UID:series-1', ...series, ...moved]) expect(first!.split('\r\n')).toContain(line)
    expect(first).toContain('TZID:Europe/Berlin')
    expect(first).not.toContain('Asia/Tokyo')
    expect(second!.split('\r\n')).toEqual(expect.arrayContaining(['UID:done-1', 'STATUS:COMPLETED', 'COMPLETED:20260105T101010Z', 'CREATED:20260101T000000Z']))
    expect(second).not.toMatch(/VTIMEZONE|DUE|NaN|PRIORITY/)
  })
})

describe('TaskImport says what it cannot keep', () => {
  it.each([1, 2])('counts each changed date and incomplete task once across %i copies', async copies => {
    mocks.importTasks.mockReset().mockResolvedValue(2)
    const { container } = renderWithIntl(<TaskImport onImportComplete={mocks.onImportComplete} />)
    const file = new File([[
      'BEGIN:VTODO', 'UID:s', 'SUMMARY:Series', 'RRULE:FREQ=WEEKLY', 'END:VTODO',
      'BEGIN:VTODO', 'UID:s', 'RECURRENCE-ID:20260608T090000Z', 'SUMMARY:Moved', 'DUE:20260609T090000Z', 'END:VTODO',
    ].join('\n')], 'tasks.ics')
    fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: Array(copies).fill(file) } })
    const notice = "1 changed date of a repeating task becomes a separate task. 1 task has a repeat rule, reminder or other detail that can't be kept."
    expect(await screen.findByText(notice)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Import 2 tasks' }))
    await waitFor(() => expect(mocks.importTasks).toHaveBeenCalledTimes(1))
    const uids = (mocks.importTasks.mock.calls[0]![0] as { uid: string }[]).map(({ uid }) => uid)
    expect(uids).toEqual(['s', expect.stringMatching(/^import-/)])
    expect(screen.getByText(notice)).toBeInTheDocument()
  })
})

describe('TaskImport says what a Todoist file loses', () => {
  const HEADER = 'TYPE,CONTENT,DESCRIPTION,PRIORITY,INDENT,AUTHOR,RESPONSIBLE,DATE,DATE_LANG,TIMEZONE,DURATION,DURATION_UNIT,DEADLINE,DEADLINE_LANG'
  const NOTICE = "1 task has a repeat rule, reminder or other detail that can't be kept."

  async function preview(date: string, duration = '', deadline = '') {
    const { container } = renderWithIntl(<TaskImport onImportComplete={mocks.onImportComplete} />)
    const csv = [HEADER, `task,Water plants,,4,1,me,,"${date}",en,,${duration},,${deadline},`, 'task,Plain task,,4,1,me,,,,,None,None,,'].join('\n')
    fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [new File([csv], 'todoist.csv', { type: 'text/csv' })] } })
    await screen.findByRole('button', { name: 'Import 2 tasks' })
  }

  it.each([
    ['a repeating date', 'every monday'],
    ['a repeating date that names a year', 'every January 31 2027'],
    ['a repeating date in another language', 'jeden Montag'],
    ['a daily repeat with a numeric date', 'daily 2027-01-05'],
    ['a weekly repeat with a numeric date', 'weekly 2027-01-05'],
    ['several weekdays with a numeric date', 'Mon, Fri 2027-01-05'],
    ['a repeat naming a weekday and date', 'each Monday 2027-01-05'],
    ['a weekday date that loses its time', 'Thu Oct 15 2026 14:30'],
    ['a repeating date with a first day', 'daily from Jan 5 2027'],
    ['a date it cannot read', 'Dec 5'],
    ['a duration', '2026-12-05 14:30', '45'],
    ['a deadline', '2026-12-05', '', '2026-12-24'],
  ])('warns about %s', async (_label, date, duration, deadline) => {
    await preview(date, duration, deadline)
    expect(screen.getByText(NOTICE)).toBeInTheDocument()
  })

  it('shows a due time as a readable date', async () => {
    await preview('2027-01-12 09:30')
    expect(screen.getByText('Due: 2027-01-12 09:30')).toBeInTheDocument()
  })

  it.each(['', '2026-12-05', '2026-12-05 14:30', 'Oct 15 2026', '15 Oct 2026', 'October 15, 2026', 'Thursday, October 15, 2026', 'Thu Oct 15 2026'])('stays quiet when the date "%s" is kept', async date => {
    await preview(date)
    expect(screen.queryByText(/can't be kept/)).not.toBeInTheDocument()
  })
})

describe('TaskImport CSV quoted fields across line breaks', () => {
  const HEADER = 'TYPE,CONTENT,DESCRIPTION,PRIORITY,INDENT,AUTHOR,RESPONSIBLE,DATE,DATE_LANG,TIMEZONE,DURATION,DURATION_UNIT'
  const SECTION = 'section,Section name,,,,,,,,,,'
  const LATER = 'completed,Later task,"After, with comma",1,2,me,,Oct 16 2025,,,,'
  const cases = (['\n', '\r\n'] as const).flatMap((eol) => {
    const label = eol === '\n' ? 'LF' : 'CRLF'
    return [
      {
        name: `${label}: quoted-comma control`,
        eol,
        record: 'task,"Buy eggs, milk","Note, with comma",2,1,me,,Oct 15 2025,,,,',
        title: 'Buy eggs, milk',
        description: 'Note, with comma',
      },
      {
        name: `${label}: multiline summary`,
        eol,
        record: `task,"Line one${eol}Line two",,2,1,me,,Oct 15 2025,,,,`,
        title: `Line one${eol}Line two`,
        description: '',
      },
      {
        name: `${label}: multiline description with escaped quotes`,
        eol,
        record: `task,Plain task,"Desc one${eol}Desc ""two""${eol}Desc three",2,1,me,,Oct 15 2025,,,,`,
        title: 'Plain task',
        description: `Desc one${eol}Desc "two"${eol}Desc three`,
      },
    ]
  })

  beforeEach(() => {
    mocks.importTasks.mockReset().mockResolvedValue(2)
    mocks.createCollection.mockReset()
    mocks.onImportComplete.mockReset()
  })

  it('imports a task without a priority without giving it one', async () => {
    const { container } = renderWithIntl(<TaskImport onImportComplete={mocks.onImportComplete} />)
    const file = new File([[HEADER, 'task,Plain task,,4,1,me,,,,,,', LATER].join('\n')], 'todoist.csv', { type: 'text/csv' })
    fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [file] } })
    fireEvent.click(await screen.findByRole('button', { name: /^Import \d+ tasks$/ }))
    await waitFor(() => expect(mocks.importTasks).toHaveBeenCalledTimes(1))
    expect(mocks.importTasks.mock.calls[0]![0].map((task: { priority?: string }) => task.priority)).toEqual([undefined, 'urgent'])
  })

  it.each(cases)('$name', async ({ eol, record, title, description }) => {
    const { container } = renderWithIntl(<TaskImport onImportComplete={mocks.onImportComplete} />)

    const input = container.querySelector('input[type="file"]') as HTMLInputElement
    const csv = [HEADER, record, SECTION, LATER].join(eol) + eol
    const file = new File([csv], 'todoist.csv', { type: 'text/csv' })
    fireEvent.change(input, { target: { files: [file] } })

    const found = await screen.findByText(/^\d+ tasks found$/)
    const preview = {
      count: found.textContent,
      titles: Array.from(found.nextElementSibling!.children, (row) => row.firstElementChild?.textContent),
    }

    fireEvent.click(screen.getByRole('button', { name: /^Import \d+ tasks$/ }))
    await waitFor(() => {
      expect(mocks.importTasks).toHaveBeenCalledTimes(1)
    })

    const payload = (mocks.importTasks.mock.calls[0]![0] as Array<{
      title: string
      description: string
      due_date: Date | null
      priority: string
      completed: boolean
    }>).map(({ title, description, due_date, priority, completed }) => ({
      title, description, due_date, priority, completed,
    }))

    expect({ preview, payload }).toEqual({
      preview: { count: '2 tasks found', titles: [title, 'Later task'] },
      payload: [
        { title, description, due_date: new Date(2025, 9, 15), priority: 'medium', completed: false },
        { title: 'Later task', description: 'After, with comma', due_date: new Date(2025, 9, 16), priority: 'urgent', completed: true },
      ],
    })
  })
})

// C3a-R5 (PLAN U1, U2, U4). The store outcome is controlled here to isolate the recovery UI;
// the store contract itself is proven against the pinned SDK in use-task-store.test.ts.
describe('C3a-R5 TaskImport reports only acknowledged tasks and keeps the rest for retry', () => {
  // The real Todoist CSV path (this file mocks the iCal parser), so each task keeps its own title.
  const csv = (titles: string[]) => new File([['TYPE,CONTENT', ...titles.map((title) => `task,${title}`)].join('\n')], 'todoist.csv', { type: 'text/csv' })
  const caveat = /may already be saved/i
  const payloadTitles = (call: number) => (mocks.importTasks.mock.calls[call]![0] as { title: string }[]).map(({ title }) => title)

  beforeEach(() => {
    mocks.importTasks.mockReset()
    mocks.onImportComplete.mockReset()
  })

  async function previewTasks(titles: string[]) {
    const { container } = renderWithIntl(<TaskImport onImportComplete={mocks.onImportComplete} />)
    fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [csv(titles)] } })
    return screen.findByRole('button', { name: `Import ${titles.length} task${titles.length === 1 ? '' : 's'}` })
  }

  it('C3a-R5 tasks: a partial unconfirmed import reports the acknowledged count, warns before retry, and retries only the rest', async () => {
    mocks.importTasks
      .mockRejectedValueOnce(new ImportIncompleteError(1, [1], true))
      .mockResolvedValueOnce(1)
    fireEvent.click(await previewTasks(['First task', 'Second task']))

    const message = await screen.findByText(/Imported 1 of 2 tasks/)
    expect(message.textContent).toMatch(/(weren't|were not) confirmed as saved/i)
    expect(message.textContent).toMatch(caveat)
    expect(screen.queryByText(/tasks imported/)).toBeNull()
    expect(mocks.onImportComplete).not.toHaveBeenCalled()

    // Only the unacknowledged original record stays previewed and importable.
    const retry = screen.getByRole('button', { name: 'Import 1 task' })
    expect(screen.queryByText('First task')).toBeNull()
    expect(screen.getByText('Second task')).toBeInTheDocument()

    fireEvent.click(retry)
    await waitFor(() => expect(mocks.onImportComplete).toHaveBeenCalledWith(1))
    expect(payloadTitles(1)).toEqual(['Second task'])
    expect(screen.getByText('1 task imported')).toBeInTheDocument()
    expect(screen.queryByText(/Imported 1 of 2 tasks/)).toBeNull()
  })

  it('C3a-R5 tasks: an unconfirmed import with nothing acknowledged keeps every task and warns they may already be saved', async () => {
    mocks.importTasks.mockRejectedValueOnce(new ImportIncompleteError(0, [0, 1], true))
    fireEvent.click(await previewTasks(['First task', 'Second task']))

    const message = await screen.findByText(/Imported 0 of 2 tasks/)
    expect(message.textContent).toMatch(caveat)
    expect(screen.getByRole('button', { name: 'Import 2 tasks' })).toBeInTheDocument()
    expect(screen.getByText('First task')).toBeInTheDocument()
    expect(screen.getByText('Second task')).toBeInTheDocument()
    expect(mocks.onImportComplete).not.toHaveBeenCalled()
  })

  it('C3a-R5 tasks: an import that sent nothing says none were saved, without the may-already-be-saved caveat', async () => {
    mocks.importTasks.mockRejectedValueOnce(new ImportIncompleteError(0, [0, 1], false))
    fireEvent.click(await previewTasks(['First task', 'Second task']))

    const message = await screen.findByText(/None of the 2 tasks were saved/i)
    expect(message.textContent).not.toMatch(caveat)
    expect(screen.getByRole('button', { name: 'Import 2 tasks' })).toBeInTheDocument()
    expect(screen.getByText('First task')).toBeInTheDocument()
    expect(screen.getByText('Second task')).toBeInTheDocument()
    expect(mocks.onImportComplete).not.toHaveBeenCalled()
  })

  it('C3a-R5 tasks: a file chosen while an import is pending is refused, so the failed import keeps its own file, preview and retry', async () => {
    let rejectPending!: (reason: unknown) => void
    mocks.importTasks
      .mockImplementationOnce(() => new Promise<number>((_, reject) => { rejectPending = reject }))
      .mockResolvedValueOnce(1)
    // Never leave the deferred import pending, even when an assertion fails first.
    onTestFinished(() => rejectPending?.(new Error('settled at test end')))
    const { container } = renderWithIntl(<TaskImport onImportComplete={mocks.onImportComplete} />)
    const input = container.querySelector('input[type="file"]')!
    fireEvent.change(input, { target: { files: [csv(['First task', 'Second task'])] } })
    fireEvent.click(await screen.findByRole('button', { name: 'Import 2 tasks' }))
    await waitFor(() => expect(mocks.importTasks).toHaveBeenCalledTimes(1))

    // Another file while the first import is still pending, given time to be read if it were accepted.
    const replacement = new File(['TYPE,CONTENT\ntask,Replacement task'], 'replacement.csv', { type: 'text/csv' })
    fireEvent.change(input, { target: { files: [replacement] } })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)) })
    expect(screen.queryByText('replacement.csv')).toBeNull()
    expect(screen.getByText('todoist.csv')).toBeInTheDocument()
    expect(screen.queryByText('Replacement task')).toBeNull()
    expect(screen.getByText('First task')).toBeInTheDocument()

    await act(async () => { rejectPending(new ImportIncompleteError(1, [1], true)) })
    await screen.findByText(/Imported 1 of 2 tasks/)
    expect(screen.getByText('todoist.csv')).toBeInTheDocument()
    expect(screen.queryByText('Replacement task')).toBeNull()
    expect(screen.getByText('Second task')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Import 1 task' }))
    await waitFor(() => expect(mocks.onImportComplete).toHaveBeenCalledWith(1))
    expect(payloadTitles(1)).toEqual(['Second task'])
    expect(mocks.importTasks).toHaveBeenCalledTimes(2)
  })

  it('C3a-R5 tasks control: after an import settles, choosing another file still replaces the file, preview and retry', async () => {
    mocks.importTasks
      .mockRejectedValueOnce(new ImportIncompleteError(1, [1], true))
      .mockResolvedValueOnce(1)
    const { container } = renderWithIntl(<TaskImport onImportComplete={mocks.onImportComplete} />)
    const input = container.querySelector('input[type="file"]')!
    fireEvent.change(input, { target: { files: [csv(['First task', 'Second task'])] } })
    fireEvent.click(await screen.findByRole('button', { name: 'Import 2 tasks' }))
    await screen.findByText(/Imported 1 of 2 tasks/)

    const replacement = new File(['TYPE,CONTENT\ntask,Replacement task'], 'replacement.csv', { type: 'text/csv' })
    fireEvent.change(input, { target: { files: [replacement] } })
    await screen.findByText('Replacement task')
    expect(screen.queryByText('Second task')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Import 1 task' }))

    await waitFor(() => expect(mocks.onImportComplete).toHaveBeenCalledWith(1))
    expect(payloadTitles(1)).toEqual(['Replacement task'])
    expect(screen.getByText('replacement.csv')).toBeInTheDocument()
    expect(screen.queryByText(/Imported 1 of 2 tasks/)).toBeNull()
  })

  it('C3a-R5 tasks: a fully acknowledged import still reports its true count', async () => {
    mocks.importTasks.mockResolvedValueOnce(2)
    fireEvent.click(await previewTasks(['First task', 'Second task']))

    await waitFor(() => expect(mocks.onImportComplete).toHaveBeenCalledWith(2))
    expect(screen.getByText('2 tasks imported')).toBeInTheDocument()
    expect(payloadTitles(0)).toEqual(['First task', 'Second task'])
  })
})

describe('TaskImport Todoist due time of day', () => {
  const HEADER = 'TYPE,CONTENT,DESCRIPTION,PRIORITY,INDENT,AUTHOR,RESPONSIBLE,DATE,DATE_LANG,TIMEZONE,DURATION,DURATION_UNIT'

  beforeEach(() => {
    mocks.importTasks.mockReset().mockResolvedValue(1)
    mocks.onImportComplete.mockReset()
  })

  async function importRow(date: string, timezone: string) {
    const { container } = renderWithIntl(<TaskImport onImportComplete={mocks.onImportComplete} />)
    const csv = [HEADER, `task,Timed task,,4,1,me,,${date},en,${timezone},,`].join('\n')
    fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [new File([csv], 'todoist.csv', { type: 'text/csv' })] } })
    fireEvent.click(await screen.findByRole('button', { name: 'Import 1 task' }))
    await waitFor(() => expect(mocks.importTasks).toHaveBeenCalledTimes(1))
    return (mocks.importTasks.mock.calls[0]![0] as NewTask[])[0]!
  }

  it('keeps the time and anchors it in the TIMEZONE column', async () => {
    const task = await importRow('2026-12-05 14:30', 'Europe/Berlin')

    expect(task.due_ical).toEqual({ kind: 'tzid', value: '20261205T143000', tzid: 'Europe/Berlin' })
    expect(task.due_date).toEqual(new Date('2026-12-05T13:30:00Z'))
  })

  it('keeps the time of a month-name date as a floating time when TIMEZONE is unknown', async () => {
    const task = await importRow('Dec 5 2026 14:30', 'Not/AZone')

    expect(task.due_ical).toEqual({ kind: 'floating', value: '20261205T143000' })
    expect(task.due_date).toEqual(new Date(2026, 11, 5, 14, 30))
  })

  it.each(['every january 31', 'every other 5', 'Dec 5'])('gives "%s", which names no year, no due date', async (date) => {
    const task = await importRow(date, '')

    expect(task.due_ical).toBeUndefined()
    expect(task.due_date).toBeNull()
  })

  it.each(['October 15 2026', '15 Oct 2026', '10/15/2026', '10/15/26'])('still reads the day of "%s"', async (date) => {
    const task = await importRow(date, '')

    expect(task.due_ical).toEqual({ kind: 'date', value: '20261015' })
  })

  it('control: a date without a time stays a date', async () => {
    const task = await importRow('2026-12-05', 'Europe/Berlin')

    expect(task.due_ical).toEqual({ kind: 'date', value: '20261205' })
    expect(task.due_date).toEqual(new Date(2026, 11, 5))
  })
})

describe('TaskImport Todoist rows that are not tasks', () => {
  const HEADER = 'TYPE,CONTENT,DESCRIPTION,PRIORITY,INDENT,AUTHOR,RESPONSIBLE,DATE,DATE_LANG,TIMEZONE,DURATION,DURATION_UNIT'

  beforeEach(() => {
    mocks.importTasks.mockReset().mockResolvedValue(2)
    mocks.onImportComplete.mockReset()
  })

  it('adds comments to the task above them and leaves out layout rows', async () => {
    const { container } = renderWithIntl(<TaskImport onImportComplete={mocks.onImportComplete} />)
    const csv = [
      HEADER,
      'meta,view_style=board,,,,,,,,,,',
      'note,Comment without a task,,,,me,,,,,,',
      'task,Order valves,Two of them,4,1,me,,,,,,',
      'note,"Call the vendor, then order",,,,me,,,,,,',
      'note,Vendor is closed on Monday,,,,me,,,,,,',
      'task,Check the flange,,4,1,me,,,,,,',
      'note,Use the new gauge,,,,me,,,,,,',
      'section,,,,,,,,,,,',
      'note,Comment on an unnamed section,,,,me,,,,,,',
      'section,Later,,,,,,,,,,',
      'note,Comment on a section,,,,me,,,,,,',
    ].join('\n')
    fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [new File([csv], 'todoist.csv', { type: 'text/csv' })] } })
    fireEvent.click(await screen.findByRole('button', { name: /^Import \d+ tasks$/ }))
    await waitFor(() => expect(mocks.importTasks).toHaveBeenCalledTimes(1))

    expect((mocks.importTasks.mock.calls[0]![0] as NewTask[]).map(({ title, description }) => ({ title, description }))).toEqual([
      { title: 'Order valves', description: 'Two of them\n\nCall the vendor, then order\n\nVendor is closed on Monday' },
      { title: 'Check the flange', description: 'Use the new gauge' },
    ])
  })
})

describe('TaskImport importing the same file again', () => {
  beforeEach(() => {
    mocks.importTasks.mockReset().mockResolvedValue(1)
    mocks.onImportComplete.mockReset()
  })

  async function importFile(file: File, count: number) {
    const { container, unmount } = renderWithIntl(<TaskImport onImportComplete={mocks.onImportComplete} />)
    fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [file] } })
    fireEvent.click(await screen.findByRole('button', { name: `Import ${count} task${count === 1 ? '' : 's'}` }))
    return unmount
  }
  const sent = () => mocks.importTasks.mock.calls.at(-1)![0] as (NewTask & { uid: string })[]

  async function skipMatches(count: number) {
    const dialog = within(await screen.findByRole('dialog', { name: `${count} tasks already exist` }))
    expect(dialog.getByRole('radio', { name: /^Skip/ })).toBeChecked()
    fireEvent.click(dialog.getByRole('button', { name: 'Continue' }))
  }

  const mixed = () => new File(['BEGIN:VTODO\nUID:a\nSUMMARY:One\nEND:VTODO\nBEGIN:VTODO\nUID:b\nSUMMARY:Two\nEND:VTODO'], 'tasks.ics')

  it('cancels the whole import, asks again with Skip selected and gives only copies new UIDs', async () => {
    mocks.readCollectionUids.mockResolvedValueOnce(new Set(['a'])).mockResolvedValueOnce(new Set(['a']))
    await importFile(mixed(), 2)
    const dialog = within(await screen.findByRole('dialog', { name: '1 task already exists' }))
    fireEvent.click(dialog.getByRole('radio', { name: /^Update/ }))
    fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Import 2 tasks' }))
    expect(await screen.findByRole('radio', { name: /^Skip/ })).toBeChecked()
    expect(mocks.importTasks).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('radio', { name: /^Add copies/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    await waitFor(() => expect(mocks.importTasks).toHaveBeenCalledTimes(1))
    expect(sent()[0]!.uid).toBeTruthy()
    expect(sent()[0]!.uid).not.toBe('a')
    expect(sent()[1]!.uid).toBe('b')
  })

  it.each(['a', 'a\\,b'])('keeps the copied parent %s across files and a partial save, even when the child comes first', async uid => {
    mocks.readCollectionUids.mockResolvedValueOnce(new Set([uid, 'b'])).mockResolvedValueOnce(new Set())
    mocks.importTasks.mockRejectedValueOnce(new ImportIncompleteError(1, [0], false))
    const { container } = renderWithIntl(<TaskImport onImportComplete={mocks.onImportComplete} />)
    const files = [
      new File([`BEGIN:VTODO\nUID:b\nSUMMARY:Child\nRELATED-TO;RELTYPE=PARENT:${uid}\nRELATED-TO:external\nEND:VTODO`], 'child.ics'),
      new File([`BEGIN:VTODO\nUID:${uid}\nSUMMARY:Parent\nEND:VTODO`], 'parent.ics'),
    ]
    fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files } })
    fireEvent.click(await screen.findByRole('button', { name: 'Import 2 tasks' }))
    fireEvent.click(await screen.findByRole('radio', { name: /^Add copies/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Import 1 task' }))
    await waitFor(() => expect(mocks.importTasks).toHaveBeenCalledTimes(2))
    const [child, parent] = mocks.importTasks.mock.calls[0]![0]
    expect(parent.uid).not.toBe(uid)
    expect(sent()).toEqual([child])
    expect(child.unknownProperties).toEqual(expect.arrayContaining([`RELATED-TO;RELTYPE=PARENT:${parent.uid}`, 'RELATED-TO:external']))
  })

  it('binds Update to the matched position and server revision, keeping only failed tasks for retry', async () => {
    mocks.readCollectionUids.mockImplementationOnce(async (_, __, ___, match) => {
      match('b', 'server-id', 'rev')
      return new Set(['b'])
    })
    mocks.importTasks.mockRejectedValueOnce(new ImportIncompleteError(1, [1], false))
    await importFile(mixed(), 2)
    fireEvent.click(await screen.findByRole('radio', { name: /^Update/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Update and import' }))
    await screen.findByRole('button', { name: 'Import 1 task' })
    expect(mocks.importTasks.mock.calls[0]![2]).toEqual(new Map([[1, { id: 'server-id', etag: 'rev' }]]))
    expect(screen.getByText('Two')).toBeInTheDocument()
    expect(screen.queryByText('One')).not.toBeInTheDocument()
  })

  it('flags conflicting tasks from two files before attempting the first write', async () => {
    const file = (name: string) => new File([`BEGIN:VTODO\nUID:a\nSUMMARY:${name}\nEND:VTODO`], name + '.ics')
    const { container } = renderWithIntl(<TaskImport onImportComplete={mocks.onImportComplete} />)
    const input = container.querySelector('input[type="file"]')!
    fireEvent.change(input, { target: { files: [file('One'), file('Two')] } })
    expect(await screen.findByText(/different tasks with the same ID/)).toBeVisible()
    expect(screen.queryByText(/already imported/)).toBeNull()
    expect(mocks.importTasks).not.toHaveBeenCalled()

    fireEvent.change(input, { target: { files: [file('One'), file('One')] } })
    fireEvent.click(await screen.findByRole('button', { name: 'Import 1 task' }))
    await waitFor(() => expect(mocks.importTasks).toHaveBeenCalledOnce())
    expect(sent()).toMatchObject([{ uid: 'a', title: 'One' }])
    expect(screen.queryByText(/already imported/)).toBeNull()
  })

  it('refuses ambiguous replacements before writing even the new tasks', async () => {
    mocks.readCollectionUids.mockImplementationOnce(async (_, __, ___, match) => {
      match('b', 'first', 'rev1')
      match('b', 'second', 'rev2')
      return new Set(['b'])
    })
    await importFile(mixed(), 2)
    fireEvent.click(await screen.findByRole('radio', { name: /^Update/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Update and import' }))
    await screen.findByText(/More than one saved task/)
    expect(mocks.importTasks).not.toHaveBeenCalled()
  })

  it('skips tasks whose UID the list has and keeps both of two different tasks sharing one', async () => {
    const file = () => new File(['BEGIN:VTODO\nUID:a\nSUMMARY:One\nEND:VTODO\nBEGIN:VTODO\nUID:a\nSUMMARY:Two\nEND:VTODO\nBEGIN:VTODO\nSUMMARY:No UID\nEND:VTODO'], 'tasks.ics')
    const unmount = await importFile(file(), 3)
    await waitFor(() => expect(mocks.importTasks).toHaveBeenCalledTimes(1))
    const uids = sent().map((task) => task.uid)
    expect(uids[0]).toBe('a')
    expect(new Set(uids).size).toBe(3)
    unmount()

    mocks.readCollectionUids.mockResolvedValueOnce(new Set(uids.slice(0, 2)))
    const unmountSecond = await importFile(file(), 3)
    await skipMatches(2)
    await screen.findByText('2 already imported tasks were skipped.')
    await waitFor(() => expect(mocks.importTasks).toHaveBeenCalledTimes(2))
    expect(sent().map((task) => task.title)).toEqual(['No UID'])
    unmountSecond()

    mocks.readCollectionUids.mockResolvedValueOnce(new Set(uids))
    await importFile(file(), 3)
    await skipMatches(3)
    await screen.findByText('3 already imported tasks were skipped.')
    expect(mocks.importTasks).toHaveBeenCalledTimes(2)
  })

  it('never doubles lone changed dates, and never takes one for its whole series', async () => {
    const change = (day: string, ...lines: string[]) => ['BEGIN:VTODO', 'UID:s', `RECURRENCE-ID:202606${day}T090000Z`, `SUMMARY:Changed ${day}`, ...lines, 'END:VTODO']
    const changes = () => new File([[...change('08', 'DUE:20260609T090000Z'), ...change('15', 'DUE:20260616T090000Z'), ...change('22'), ...change('29')].join('\n')], 'changes.ics')
    const unmount = await importFile(changes(), 4)
    await waitFor(() => expect(mocks.importTasks).toHaveBeenCalledTimes(1))
    const stored = () => new Set(sent().map((task) => storedItemKey(serializeTask({ created_at: new Date(0), updated_at: new Date(0), ...task } as Task), 'VTODO')!))
    const keys = stored()
    expect(keys.size).toBe(4)
    unmount()

    mocks.readCollectionUids.mockResolvedValueOnce(keys)
    const unmountSecond = await importFile(changes(), 4)
    await skipMatches(4)
    await screen.findByText('4 already imported tasks were skipped.')
    expect(mocks.importTasks).toHaveBeenCalledTimes(1)
    unmountSecond()

    mocks.readCollectionUids.mockResolvedValueOnce(keys)
    await importFile(new File(['BEGIN:VTODO\nUID:s\nSUMMARY:Series\nDUE:20260601T090000Z\nRRULE:FREQ=WEEKLY\nEND:VTODO'], 'series.ics'), 1)
    await waitFor(() => expect(mocks.importTasks).toHaveBeenCalledTimes(2))
    expect(sent().map((task) => task.title)).toEqual(['Series'])
  })

  it('gives the rows of a Todoist file the same UIDs every time', async () => {
    const csv = () => new File(['TYPE,CONTENT\ntask,Milk\ntask,Milk\ntask,Bread'], 'todoist.csv')
    const unmount = await importFile(csv(), 3)
    await waitFor(() => expect(mocks.importTasks).toHaveBeenCalledTimes(1))
    const uids = sent().map((task) => task.uid)
    expect(new Set(uids).size).toBe(3)
    unmount()
    mocks.readCollectionUids.mockResolvedValueOnce(new Set(uids))
    await importFile(csv(), 3)
    await skipMatches(3)
    await screen.findByText('3 already imported tasks were skipped.')
  })

  it('keeps tasks that look the same in several Todoist projects, but counts a file picked twice once', async () => {
    const project = (name: string, last: string) => new File([['TYPE,CONTENT', 'task,Book venue', 'task,Order food', `task,${last}`].join('\n')], name)
    const files = () => [project('Wedding.csv', 'Wedding only'), project('Birthday.csv', 'Birthday only'), project('Wedding (1).csv', 'Wedding only')]
    const choose = async () => {
      const { container, unmount } = renderWithIntl(<TaskImport onImportComplete={mocks.onImportComplete} />)
      fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: files() } })
      fireEvent.click(await screen.findByRole('button', { name: 'Import 6 tasks' }))
      return unmount
    }
    const unmount = await choose()
    await waitFor(() => expect(mocks.importTasks).toHaveBeenCalledTimes(1))
    expect(sent().map((task) => task.title)).toEqual(['Book venue', 'Order food', 'Wedding only', 'Book venue', 'Order food', 'Birthday only'])
    const uids = sent().map((task) => task.uid)
    expect(new Set(uids).size).toBe(6)
    unmount()

    // The same selection is recognized when it is imported again.
    mocks.readCollectionUids.mockResolvedValueOnce(new Set(uids))
    await choose()
    await skipMatches(6)
    await screen.findByText('6 already imported tasks were skipped.')
  })

  it('takes a task with its own ID from overlapping files once', async () => {
    const todo = (uid: string, title: string) => `BEGIN:VTODO\nUID:${uid}\nSUMMARY:${title}\nEND:VTODO`
    const files = [new File([[todo('a', 'One'), todo('a', 'Two')].join('\n')], 'old.ics'),
      new File([[todo('a', 'One'), todo('a', 'Two'), todo('b', 'Three')].join('\n')], 'new.ics')]
    const { container } = renderWithIntl(<TaskImport onImportComplete={mocks.onImportComplete} />)
    fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files } })
    fireEvent.click(await screen.findByRole('button', { name: 'Import 3 tasks' }))
    await waitFor(() => expect(mocks.importTasks).toHaveBeenCalledTimes(1))
    expect(sent().map((task) => task.title)).toEqual(['One', 'Two', 'Three'])
  })

  it('writes nothing when the list cannot be read first', async () => {
    mocks.readCollectionUids.mockResolvedValueOnce(null)
    await importFile(new File(['TYPE,CONTENT\ntask,Milk'], 'todoist.csv'), 1)
    await screen.findByText(/Couldn't check what is already saved/)
    expect(mocks.importTasks).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Import 1 task' })).toBeInTheDocument()
  })
})

describe('TaskImport platform instructions', () => {
  it('says Google Tasks file import is not supported instead of pointing to Takeout', () => {
    renderWithIntl(<TaskImport onImportComplete={mocks.onImportComplete} />)
    fireEvent.click(screen.getByRole('button', { name: 'Google Tasks' }))

    expect(screen.getByText(/Importing a Google Tasks file isn't supported yet/)).toBeTruthy()
    expect(screen.queryByText(/select Tasks/)).toBeNull()
  })
})

describe('TaskImport file size limit', () => {
  async function choose(megabytes: number) {
    const { container } = renderWithIntl(<TaskImport onImportComplete={vi.fn()} />)
    const file = new File(['BEGIN:VTODO\nUID:a\nSUMMARY:One\nEND:VTODO'], 'tasks.ics')
    Object.defineProperty(file, 'size', { value: megabytes * 1024 * 1024 })
    fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [file] } })
  }

  it('takes back a large exported file', async () => {
    await choose(50)
    expect(await screen.findByRole('button', { name: /Import 1 task/ })).toBeEnabled()
  })

  it('refuses a file over 50 MB', async () => {
    await choose(51)
    expect(await screen.findByText('File is too large. Maximum size is 50 MB.')).toBeVisible()
  })
})

describe('TaskImport Todoist subtasks', () => {
  const csv = ['TYPE,CONTENT,INDENT', 'task,Trip,1', 'task,Pack,2', 'note,Warm things,', 'task,Socks,3', 'task,Tickets,2', 'section,Later,', 'task,Alone,2', 'task,Call,1'].join('\n')
  type Imported = { title: string; uid: string; unknownProperties?: string[] }
  async function run(subtasks: boolean, copy = false): Promise<Imported[]> {
    mocks.importTasks.mockReset().mockResolvedValue(6)
    useExperimentalStore.setState({ hydrated: true, subtasksAccounts: subtasks ? ['account-a'] : [] })
    const view = renderWithIntl(<TaskImport onImportComplete={mocks.onImportComplete} />)
    fireEvent.change(view.container.querySelector('input[type="file"]')!, { target: { files: [new File([csv], 'todoist.csv', { type: 'text/csv' })] } })
    fireEvent.click(await screen.findByRole('button', { name: 'Import 6 tasks' }))
    if (copy) {
      fireEvent.click(await screen.findByRole('radio', { name: /^Add copies/ }))
      fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    }
    await waitFor(() => expect(mocks.importTasks).toHaveBeenCalledOnce())
    view.unmount()
    return mocks.importTasks.mock.calls[0]![0] as Imported[]
  }
  const parents = (tasks: Imported[]) => Object.fromEntries(tasks.map((task) => {
    const link = task.unknownProperties?.find((line) => line.startsWith('RELATED-TO:'))?.slice('RELATED-TO:'.length)
    return [task.title, link && (tasks.find(({ uid }) => uid === link)?.title ?? 'missing')]
  }))

  beforeEach(async () => {
    const { useEtebaseStore } = await import('@/app/stores/use-etebase-store')
    Object.assign(useEtebaseStore.getState(), { accountFingerprint: 'account-a' })
    onTestFinished(() => { useExperimentalStore.setState({ hydrated: false, subtasksAccounts: [] }) })
  })

  it('links them by indent only while subtasks are on, under the same UIDs', async () => {
    const off = await run(false)
    expect(Object.values(parents(off)).filter(Boolean)).toEqual([])
    const on = await run(true)
    expect(parents(on)).toEqual({ Trip: undefined, Pack: 'Trip', Socks: 'Pack', Tickets: 'Trip', Alone: undefined, Call: undefined })
    expect(on.map(({ uid }) => uid)).toEqual(off.map(({ uid }) => uid))
  })

  it('links equal tasks of two projects each to the parent of their own file', async () => {
    mocks.importTasks.mockReset().mockResolvedValue(5)
    useExperimentalStore.setState({ hydrated: true, subtasksAccounts: ['account-a'] })
    const { container } = renderWithIntl(<TaskImport onImportComplete={mocks.onImportComplete} />)
    const files = [['task,Trip,1', 'task,Pack,2'], ['task,Call,1', 'task,Trip,1', 'task,Pack,2']]
      .map((rows, index) => new File([['TYPE,CONTENT,INDENT', ...rows].join('\n')], `project-${index}.csv`, { type: 'text/csv' }))
    fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files } })
    fireEvent.click(await screen.findByRole('button', { name: 'Import 5 tasks' }))
    await waitFor(() => expect(mocks.importTasks).toHaveBeenCalledOnce())
    const [trip, pack, call, otherTrip, otherPack] = mocks.importTasks.mock.calls[0]![0] as Imported[]
    expect(otherTrip!.uid).not.toBe(trip!.uid)
    expect(pack!.unknownProperties).toContain('RELATED-TO:' + trip!.uid)
    expect(otherPack!.unknownProperties).toContain('RELATED-TO:' + otherTrip!.uid)
    for (const task of [trip, call, otherTrip]) expect(task!.unknownProperties ?? []).toEqual([])
  })

  it('links copies to the copied parent', async () => {
    const first = await run(true)
    mocks.readCollectionUids.mockImplementationOnce(async (_type, _listId, _facts, match) => {
      for (const { uid } of first) match(uid, 'item-' + uid, 'etag')
      return new Set(first.map(({ uid }) => uid))
    })
    const copies = await run(true, true)
    expect(copies.some(({ uid }) => first.some((task) => task.uid === uid))).toBe(false)
    expect(parents(copies)).toEqual(parents(first))
  })
})
