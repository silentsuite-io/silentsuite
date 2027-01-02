import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { deserializeTask, type Task } from '@silentsuite/core'
import TasksPage from '../page'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { useTaskStore } from '@/app/stores/use-task-store'
import { useTaskListStore } from '@/app/stores/use-task-list-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useLabelSuggestionsStore } from '@/app/stores/use-label-suggestions-store'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'

// #295: saving a task from the mobile editor must not rewrite dates the user did not touch.
// This renders the real Tasks page and editor on the real task store (updateTask and its date
// source handling) and checks the iCalendar text the store hands to the account layer, produced
// by the real core serializer. Only the account layer's updateItem, the label-usage index, the
// toast and sync stores and two layout-only components are replaced. No account, network or
// persistence is involved.

vi.mock('@/app/stores/use-toast-store', () => ({ showErrorToast: vi.fn() }))

vi.mock('@/app/stores/use-sync-store', () => ({
  useSyncStore: (selector: (state: { isOnline: boolean }) => unknown) => selector({ isOnline: true }),
}))

vi.mock('@/app/components/PullToRefresh', () => ({
  PullToRefresh: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}))

vi.mock('@/app/components/MobileCollectionSheet', () => ({
  MobileCollectionSheet: () => null,
}))

const START_LINE = 'DTSTART;TZID=Europe/Berlin:20260530T080000'
const DUE_LINE = 'DUE;TZID=America/New_York:20260601T090000'

function vcalendar(lines: string[]): string {
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//SilentSuite//EN',
    'BEGIN:VTODO',
    'UID:timed-task',
    'SUMMARY:Timed task',
    'DESCRIPTION:Original notes',
    ...lines,
    'END:VTODO',
    'END:VCALENDAR',
  ].join('\r\n')
}

/** A stored task as the real core parser reads it from iCalendar text. */
function seedTask(dateLines: string[]): Task {
  const task = { ...deserializeTask(vcalendar(dateLines)), listId: 'tasks-a' }
  useTaskStore.setState({ tasks: [task], syncStatus: 'synced' })
  return task
}

/** The account layer, reached with the task already known remotely: records what the store sends. */
function acknowledgedAccount() {
  const updateItem = vi.fn(async () => 'remote')
  useEtebaseStore.setState({ account: {}, itemCache: new Map([['timed-task', {}]]), updateItem } as never)
  return updateItem
}

/** Content lines of the iCalendar text, with folded continuation lines joined. */
function contentLines(content: string): string[] {
  return content.replace(/\r\n[ \t]/g, '').split('\r\n')
}

function openEditor() {
  fireEvent.click(screen.getByRole('button', { name: 'Edit task' }))
  return screen.getByRole('dialog', { name: 'Edit Task' })
}

async function saveAndReadContent(dialog: HTMLElement, updateItem: ReturnType<typeof acknowledgedAccount>) {
  fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(updateItem).toHaveBeenCalledTimes(1))
  const [type, id, content] = updateItem.mock.calls[0] as unknown as [string, string, string]
  expect([type, id]).toEqual(['tasks', 'timed-task'])
  return { content, lines: contentLines(content), saved: deserializeTask(content) }
}

describe('Mobile task editor keeps untouched dates (#295)', () => {
  let updateItem: ReturnType<typeof acknowledgedAccount>
  let patches: Array<Partial<Task>>

  beforeEach(() => {
    useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
    useEtebaseStore.setState((state) => ({ domainLoadState: { ...state.domainLoadState, tasks: 'loaded' } }))
    useAuthStore.setState({ canWrite: () => true } as never)
    useTaskListStore.setState({
      lists: [{ id: 'tasks-a', name: 'Work', color: '#3b82f6', visible: true, accessLevel: 2 }],
      activeListId: 'tasks-a',
    })
    useTaskStore.setState(useTaskStore.getInitialState(), true)
    // The real updateTask, wrapped only to see which fields the editor sends.
    patches = []
    const realUpdateTask = useTaskStore.getState().updateTask
    useTaskStore.setState({
      updateTask: (id: string, patch: Partial<Task>) => {
        patches.push(patch)
        return realUpdateTask(id, patch)
      },
    })
    updateItem = acknowledgedAccount()
    // Label usage is recorded after a remote update; it is not part of the saved task text.
    useLabelSuggestionsStore.setState({ recordUsage: vi.fn(async () => {}) } as never)
  })

  it('keeps both timed, zoned dates exactly when only the title changes', async () => {
    const original = seedTask([START_LINE, DUE_LINE])
    renderWithIntl(<TasksPage />)
    const dialog = openEditor()

    fireEvent.change(within(dialog).getByPlaceholderText('Task title'), { target: { value: 'Renamed task' } })
    const { lines, saved } = await saveAndReadContent(dialog, updateItem)

    expect(lines).toContain('SUMMARY:Renamed task')
    expect(lines).toContain(START_LINE)
    expect(lines).toContain(DUE_LINE)
    expect(saved.start_ical).toEqual(original.start_ical)
    expect(saved.due_ical).toEqual(original.due_ical)
    expect(patches[0]).not.toHaveProperty('listId')
  })

  it('keeps both timed, zoned dates exactly when only the notes change', async () => {
    const original = seedTask([START_LINE, DUE_LINE])
    renderWithIntl(<TasksPage />)
    const dialog = openEditor()

    fireEvent.change(within(dialog).getByPlaceholderText('Add notes...'), { target: { value: 'New notes' } })
    const { lines, saved } = await saveAndReadContent(dialog, updateItem)

    expect(lines).toContain('DESCRIPTION:New notes')
    expect(lines).toContain(START_LINE)
    expect(lines).toContain(DUE_LINE)
    expect(saved.start_ical).toEqual(original.start_ical)
    expect(saved.due_ical).toEqual(original.due_ical)
  })

  it('moves only the due date to the picked day and keeps its time and zone', async () => {
    const original = seedTask([START_LINE, DUE_LINE])
    renderWithIntl(<TasksPage />)
    const dialog = openEditor()

    fireEvent.change(within(dialog).getByLabelText('Due date'), { target: { value: '2026-06-05' } })
    const { lines, saved } = await saveAndReadContent(dialog, updateItem)

    expect(lines).toContain(START_LINE)
    expect(saved.start_ical).toEqual(original.start_ical)
    expect(lines).not.toContain(DUE_LINE)
    expect(saved.due_ical).toEqual({ kind: 'tzid', value: '20260605T090000', tzid: 'America/New_York' })
  })

  it('clears only the due date and keeps the start time and zone', async () => {
    const original = seedTask([START_LINE, DUE_LINE])
    renderWithIntl(<TasksPage />)
    const dialog = openEditor()

    fireEvent.change(within(dialog).getByLabelText('Due date'), { target: { value: '' } })
    const { lines, saved } = await saveAndReadContent(dialog, updateItem)

    expect(lines).toContain(START_LINE)
    expect(saved.start_ical).toEqual(original.start_ical)
    expect(lines.some((line) => line.startsWith('DUE'))).toBe(false)
    expect(saved.due_date).toBeNull()
  })

  it('names a start after the due date and saves once it is corrected', async () => {
    const updateItem = acknowledgedAccount()
    seedTask(['DTSTART;VALUE=DATE:20260530', 'DUE;VALUE=DATE:20260601'])
    renderWithIntl(<TasksPage />)
    const dialog = openEditor()
    const save = within(dialog).getByRole('button', { name: 'Save' })
    fireEvent.change(within(dialog).getByLabelText('Start date'), { target: { value: '2026-06-02' } })
    expect(within(dialog).getByRole('alert')).toHaveTextContent('The start is after the due date.')
    expect(save).toBeDisabled()

    fireEvent.change(within(dialog).getByLabelText('Start date'), { target: { value: '2026-06-01' } })
    expect(within(dialog).queryByRole('alert')).toBeNull()
    fireEvent.click(save)
    await waitFor(() => expect(updateItem).toHaveBeenCalledTimes(1))
  })

  it('can still rename a task that already starts after its due date', async () => {
    const updateItem = acknowledgedAccount()
    seedTask(['DTSTART;VALUE=DATE:20260605', 'DUE;VALUE=DATE:20260601'])
    renderWithIntl(<TasksPage />)
    const dialog = openEditor()
    expect(within(dialog).queryByRole('alert')).toBeNull()
    fireEvent.change(within(dialog).getByPlaceholderText('Task title'), { target: { value: 'Renamed' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(updateItem).toHaveBeenCalledTimes(1))
  })

  it('names the date-only due button and preserves it when editing a timed start', async () => {
    const due = 'DUE;VALUE=DATE:20260601'
    const original = seedTask([START_LINE, due])
    renderWithIntl(<TasksPage />)
    fireEvent.click(screen.getByText('Timed task'))
    fireEvent.click(screen.getByRole('button', { name: /Task due date.*2026/ }))
    const dialog = screen.getByRole('dialog', { name: 'Edit Task' })
    fireEvent.change(within(dialog).getByLabelText('Start date'), { target: { value: '2026-05-25' } })
    const { lines, saved } = await saveAndReadContent(dialog, updateItem)
    expect(lines).toContain(due)
    expect(saved.due_ical).toEqual(original.due_ical)
    expect(saved.start_ical).toEqual({ kind: 'tzid', value: '20260525T080000', tzid: 'Europe/Berlin' })
  })

  it('moves only the start date to the picked day and keeps its time and zone', async () => {
    const original = seedTask([START_LINE, DUE_LINE])
    renderWithIntl(<TasksPage />)
    const dialog = openEditor()

    fireEvent.change(within(dialog).getByLabelText('Start date'), { target: { value: '2026-05-25' } })
    const { lines, saved } = await saveAndReadContent(dialog, updateItem)

    expect(lines).toContain(DUE_LINE)
    expect(saved.due_ical).toEqual(original.due_ical)
    expect(lines).not.toContain(START_LINE)
    expect(saved.start_ical).toEqual({ kind: 'tzid', value: '20260525T080000', tzid: 'Europe/Berlin' })
  })

  it('clears only the start date and keeps the due time and zone', async () => {
    const original = seedTask([START_LINE, DUE_LINE])
    renderWithIntl(<TasksPage />)
    const dialog = openEditor()

    fireEvent.change(within(dialog).getByLabelText('Start date'), { target: { value: '' } })
    const { lines, saved } = await saveAndReadContent(dialog, updateItem)

    expect(lines).toContain(DUE_LINE)
    expect(saved.due_ical).toEqual(original.due_ical)
    expect(lines.some((line) => line.startsWith('DTSTART'))).toBe(false)
    expect(saved.start_date ?? null).toBeNull()
  })

  it('keeps a date that was changed and then set back to its original day', async () => {
    const original = seedTask([START_LINE, DUE_LINE])
    renderWithIntl(<TasksPage />)
    const dialog = openEditor()

    const due = within(dialog).getByLabelText<HTMLInputElement>('Due date')
    const shownDay = due.value
    fireEvent.change(due, { target: { value: '2026-06-05' } })
    fireEvent.change(due, { target: { value: shownDay } })
    fireEvent.change(within(dialog).getByPlaceholderText('Task title'), { target: { value: 'Renamed task' } })
    const { lines, saved } = await saveAndReadContent(dialog, updateItem)

    expect(lines).toContain(START_LINE)
    expect(lines).toContain(DUE_LINE)
    expect(saved.start_ical).toEqual(original.start_ical)
    expect(saved.due_ical).toEqual(original.due_ical)
  })

  it('leaves a date-only start and a missing due date as they were on a title-only save', async () => {
    seedTask(['DTSTART;VALUE=DATE:20260530'])
    renderWithIntl(<TasksPage />)
    const dialog = openEditor()

    fireEvent.change(within(dialog).getByPlaceholderText('Task title'), { target: { value: 'Renamed task' } })
    const { lines, saved } = await saveAndReadContent(dialog, updateItem)

    expect(saved.start_ical).toEqual({ kind: 'date', value: '20260530' })
    expect(lines.some((line) => line.startsWith('DUE'))).toBe(false)
    expect(saved.due_date).toBeNull()
  })

  // The editor reads the task once, when it opens. Changes synced from another device while it is
  // open must survive a save that did not touch those fields.
  describe('keeps changes synced while the editor is open', () => {
    const REMOTE = {
      description: 'Remote notes',
      status: 'completed' as const,
      completed: true,
      percent_complete: 100,
      priority: 'urgent' as const,
      location: 'Remote place',
      url: 'https://example.invalid/remote',
      categories: ['remote-label'],
    }

    /** Another device's newer version of the task arrives through the normal sync path. */
    function syncRemote(changes: Partial<Task>) {
      const current = useTaskStore.getState().tasks[0]!
      act(() => {
        useTaskStore.getState().syncFromRemote([{ ...current, ...changes }])
      })
    }

    function stored(): Task {
      return useTaskStore.getState().tasks[0]!
    }

    it('keeps every remote field on a title-only save and sends only the title', async () => {
      seedTask([START_LINE, DUE_LINE])
      renderWithIntl(<TasksPage />)
      const dialog = openEditor()

      syncRemote(REMOTE)
      fireEvent.change(within(dialog).getByPlaceholderText('Task title'), { target: { value: 'Renamed task' } })
      const { lines, saved } = await saveAndReadContent(dialog, updateItem)

      expect(Object.keys(patches[0]!).sort()).toEqual(['title'])
      for (const task of [stored(), saved]) {
        expect(task.title).toBe('Renamed task')
        expect(task).toMatchObject({
          description: REMOTE.description,
          status: 'completed',
          completed: true,
          percent_complete: 100,
          priority: 'urgent',
          location: REMOTE.location,
          url: REMOTE.url,
          categories: REMOTE.categories,
        })
      }
      expect(lines).toContain(START_LINE)
      expect(lines).toContain(DUE_LINE)
    })

    it('omits fields that were changed and then set back, so their remote values survive', async () => {
      seedTask([START_LINE, DUE_LINE])
      renderWithIntl(<TasksPage />)
      const dialog = openEditor()

      const notes = within(dialog).getByPlaceholderText('Add notes...')
      fireEvent.change(notes, { target: { value: 'Draft notes' } })
      fireEvent.change(notes, { target: { value: 'Original notes' } })
      const status = within(dialog).getByLabelText('Task status')
      fireEvent.change(status, { target: { value: 'in-process' } })
      fireEvent.change(status, { target: { value: 'needs-action' } })
      const place = within(dialog).getByLabelText('Location')
      fireEvent.change(place, { target: { value: 'Draft place' } })
      fireEvent.change(place, { target: { value: '' } })

      syncRemote({ description: REMOTE.description, status: 'completed', completed: true, percent_complete: 100, location: REMOTE.location })
      fireEvent.change(within(dialog).getByPlaceholderText('Task title'), { target: { value: 'Renamed task' } })
      const { saved } = await saveAndReadContent(dialog, updateItem)

      expect(Object.keys(patches[0]!).sort()).toEqual(['title'])
      for (const task of [stored(), saved]) {
        expect(task).toMatchObject({
          title: 'Renamed task',
          description: REMOTE.description,
          status: 'completed',
          completed: true,
          percent_complete: 100,
          location: REMOTE.location,
        })
      }
    })

    it('sends a status change as one coherent status, completion and progress group', async () => {
      seedTask([START_LINE, DUE_LINE])
      renderWithIntl(<TasksPage />)
      const dialog = openEditor()

      syncRemote({ description: REMOTE.description, location: REMOTE.location })
      fireEvent.change(within(dialog).getByLabelText('Task status'), { target: { value: 'completed' } })
      const { saved } = await saveAndReadContent(dialog, updateItem)

      expect(patches[0]).toEqual({ status: 'completed', completed: true, percent_complete: 100 })
      for (const task of [stored(), saved]) {
        expect(task).toMatchObject({
          title: 'Timed task',
          description: REMOTE.description,
          location: REMOTE.location,
          status: 'completed',
          completed: true,
          percent_complete: 100,
        })
      }
    })

    it('sends a progress change with its matching status and completion', async () => {
      seedTask([START_LINE, DUE_LINE])
      renderWithIntl(<TasksPage />)
      const dialog = openEditor()

      syncRemote({ description: REMOTE.description })
      fireEvent.change(within(dialog).getByLabelText('Percent complete'), { target: { value: '40' } })
      const { saved } = await saveAndReadContent(dialog, updateItem)

      expect(patches[0]).toEqual({ status: 'needs-action', completed: false, percent_complete: 40 })
      for (const task of [stored(), saved]) {
        expect(task).toMatchObject({ description: REMOTE.description, status: 'needs-action', completed: false, percent_complete: 40 })
      }
    })

    it('closes without saving anything when nothing was changed', async () => {
      seedTask([START_LINE, DUE_LINE])
      renderWithIntl(<TasksPage />)
      const dialog = openEditor()

      syncRemote(REMOTE)
      fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Edit Task' })).not.toBeInTheDocument())
      await act(async () => { await Promise.resolve() })

      expect(patches).toHaveLength(0)
      expect(updateItem).not.toHaveBeenCalled()
      expect(stored()).toMatchObject({ title: 'Timed task', description: REMOTE.description, status: 'completed', percent_complete: 100 })
    })

    it('treats a title that differs only by surrounding spaces as unchanged', async () => {
      seedTask([START_LINE, DUE_LINE])
      renderWithIntl(<TasksPage />)
      const dialog = openEditor()

      syncRemote(REMOTE)
      fireEvent.change(within(dialog).getByPlaceholderText('Task title'), { target: { value: '  Timed task  ' } })
      fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Edit Task' })).not.toBeInTheDocument())
      await act(async () => { await Promise.resolve() })

      expect(patches).toHaveLength(0)
      expect(updateItem).not.toHaveBeenCalled()
      expect(stored()).toMatchObject({ title: 'Timed task', description: REMOTE.description, status: 'completed' })
    })
  })
})

describe('Task due time and reminder', () => {
  let updateItem: ReturnType<typeof acknowledgedAccount>

  beforeEach(() => {
    useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
    useEtebaseStore.setState((state) => ({ domainLoadState: { ...state.domainLoadState, tasks: 'loaded' } }))
    useAuthStore.setState({ canWrite: () => true } as never)
    useTaskListStore.setState({
      lists: [{ id: 'tasks-a', name: 'Work', color: '#3b82f6', visible: true, accessLevel: 2 }],
      activeListId: 'tasks-a',
    })
    useTaskStore.setState(useTaskStore.getInitialState(), true)
    updateItem = acknowledgedAccount()
    useLabelSuggestionsStore.setState({ recordUsage: vi.fn(async () => {}) } as never)
    usePreferencesStore.setState({ timeFormat: '24h' })
  })

  const utc = (y: number, m: number, d: number, h = 0, min = 0) =>
    new Date(y, m - 1, d, h, min).toISOString().slice(0, 19).replace(/[-:]/g, '') + 'Z'
  const alarm = (...lines: string[]) => ['BEGIN:VALARM', 'ACTION:DISPLAY', ...lines, 'END:VALARM']
  const type = (dialog: HTMLElement, value: string) =>
    fireEvent.change(within(dialog).getByLabelText('Due time'), { target: { value } })
  it.each([false, true])('saves a title without requiring edits to untouched dates (sync: %s)', async (sync) => {
    const due = 'DUE;VALUE=DATE:20260601'
    const task = seedTask([sync ? 'DTSTART;VALUE=DATE:20260530' : START_LINE, due])
    renderWithIntl(<TasksPage />)
    const dialog = openEditor()
    if (sync) {
      const current = deserializeTask(vcalendar([START_LINE, DUE_LINE]))
      act(() => useTaskStore.getState().syncFromRemote([{ ...current, listId: task.listId }]))
    }
    fireEvent.change(within(dialog).getByPlaceholderText('Task title'), { target: { value: 'New title' } })
    expect(within(dialog).getByRole('button', { name: 'Save' })).toBeEnabled()
    const { lines } = await saveAndReadContent(dialog, updateItem)
    expect(lines).toContain('SUMMARY:New title')
    expect(lines).toContain(START_LINE)
    expect(lines).toContain(sync ? DUE_LINE : due)
  })

  it('does not claim a reminder still exists after another device removes it', () => {
    const task = seedTask([DUE_LINE, ...alarm('TRIGGER;RELATED=END:-PT15M')])
    renderWithIntl(<TasksPage />)
    const dialog = openEditor()
    act(() => useTaskStore.getState().syncFromRemote([{ ...task, unknownComponents: [] }]))
    expect(within(dialog).queryByText('Reminder set in another app')).toBeNull()
  })

  it('keeps a synced alarm even if only its description changed', async () => {
    const trigger = 'TRIGGER;RELATED=END:-PT15M'
    const task = seedTask([DUE_LINE, ...alarm(trigger, 'DESCRIPTION:Old')])
    renderWithIntl(<TasksPage />)
    const dialog = openEditor()
    const changed = alarm(trigger, 'DESCRIPTION:New')
    act(() => useTaskStore.getState().syncFromRemote([{ ...task, unknownComponents: [changed] }]))
    type(dialog, '')
    const { saved } = await saveAndReadContent(dialog, updateItem)
    expect(saved.unknownComponents).toEqual([changed])
  })

  it('changes only the trigger of a simple imported reminder', async () => {
    const extra = ['DESCRIPTION:Call the office', 'X-KEEP:yes']
    seedTask([DUE_LINE, ...alarm('TRIGGER;RELATED=END:-PT15M', ...extra)])
    renderWithIntl(<TasksPage />)
    const dialog = openEditor()
    fireEvent.change(within(dialog).getByLabelText('Reminder'), { target: { value: '60' } })
    const { saved } = await saveAndReadContent(dialog, updateItem)
    expect(saved.unknownComponents).toEqual([alarm('TRIGGER;RELATED=END:-PT1H', ...extra)])
  })

  it('keeps new alarms synced while a first due time is being entered', async () => {
    const task = seedTask(['DUE;VALUE=DATE:20260601'])
    renderWithIntl(<TasksPage />)
    const dialog = openEditor()
    const absolute = alarm('TRIGGER;VALUE=DATE-TIME:20260601T090000Z')
    const audio = ['BEGIN:VALARM', 'ACTION:AUDIO', 'TRIGGER;RELATED=END:-PT15M', 'END:VALARM']
    act(() => useTaskStore.getState().syncFromRemote([{ ...task, unknownComponents: [absolute, audio] }]))
    type(dialog, '18:00')
    const { saved } = await saveAndReadContent(dialog, updateItem)
    expect(saved.unknownComponents).toEqual([absolute, audio])
  })

  it('does not restore a start removed on another device when adding a due time', async () => {
    const task = seedTask(['DTSTART;VALUE=DATE:20260530', 'DUE;VALUE=DATE:20260601'])
    renderWithIntl(<TasksPage />)
    const dialog = openEditor()
    act(() => useTaskStore.getState().syncFromRemote([{ ...task, start_date: null, start_ical: undefined }]))
    type(dialog, '18:00')
    const { content } = await saveAndReadContent(dialog, updateItem)
    expect(content).not.toContain('DTSTART')
  })

  it('keeps a single repeating alarm intact when moving a due time', async () => {
    const repeated = alarm('TRIGGER;RELATED=END:-PT15M', 'DESCRIPTION:Keep this', 'REPEAT:6', 'DURATION:PT5M')
    seedTask([DUE_LINE, ...repeated])
    renderWithIntl(<TasksPage />)
    const dialog = openEditor()
    expect(within(dialog).getByText('Reminder set in another app')).toBeInTheDocument()
    type(dialog, '18:00')
    const { saved } = await saveAndReadContent(dialog, updateItem)
    expect(saved.unknownComponents).toEqual([repeated])
  })

  it('waits for a valid due date before offering a time on an undated task', () => {
    seedTask([])
    renderWithIntl(<TasksPage />)
    const editor = within(openEditor())
    const due = editor.getByLabelText('Due date')
    fireEvent.change(due, { target: { value: '2' } })
    expect(editor.queryByLabelText('Due time')).toBeNull()
    fireEvent.change(due, { target: { value: '2026-06-05' } })
    expect(editor.getByLabelText('Due time')).toHaveValue('')
  })

  it('keeps a timed due when the start has a non-midnight time', () => {
    seedTask([`DTSTART:${utc(2026, 5, 30, 8)}`, DUE_LINE])
    renderWithIntl(<TasksPage />)
    const dialog = openEditor()
    const time = within(dialog).getByLabelText('Due time')
    const original = (time as HTMLInputElement).value
    type(dialog, '')
    fireEvent.blur(time)
    expect(time).toHaveValue(original)
  })

  it('requires a timed due when adding a due date to a timed series', async () => {
    seedTask([START_LINE, 'RRULE:FREQ=WEEKLY'])
    renderWithIntl(<TasksPage />)
    const dialog = openEditor()
    fireEvent.change(within(dialog).getByLabelText('Due date'), { target: { value: '2026-06-05' } })
    expect(within(dialog).getByRole('button', { name: 'Save' })).toBeDisabled()
    type(dialog, '18:00')
    const { lines } = await saveAndReadContent(dialog, updateItem)
    expect(lines).toContain(START_LINE)
    expect(lines.some(line => line.startsWith('DUE;TZID=Europe/Berlin:20260605T'))).toBe(true)
  })

  it('adds a time with a reminder, and gives the start date the same form', async () => {
    seedTask(['DTSTART;VALUE=DATE:20260530', 'DUE;VALUE=DATE:20260601'])
    renderWithIntl(<TasksPage />)
    const dialog = openEditor()
    expect(within(dialog).queryByLabelText('Reminder')).toBeNull()

    type(dialog, '18:00')
    expect(within(dialog).getByLabelText('Reminder')).toHaveValue('0')
    const { lines } = await saveAndReadContent(dialog, updateItem)

    expect(lines).toContain(`DUE:${utc(2026, 6, 1, 18)}`)
    expect(lines).toContain(`DTSTART:${utc(2026, 5, 30)}`)
    expect(lines).toContain('TRIGGER;RELATED=END:PT0S')
  })

  it('keeps "No reminder" when the time is typed again', async () => {
    seedTask(['DUE;VALUE=DATE:20260601'])
    renderWithIntl(<TasksPage />)
    const dialog = openEditor()
    type(dialog, '18:00')
    fireEvent.change(within(dialog).getByLabelText('Reminder'), { target: { value: '' } })
    type(dialog, '')
    type(dialog, '19:00')
    const { content } = await saveAndReadContent(dialog, updateItem)
    expect(content).toContain(`DUE:${utc(2026, 6, 1, 19)}`)
    expect(content).not.toContain('VALARM')
  })

  it.each([['0', []], ['60', []], ['60', ['BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER;RELATED=END:PT0S', 'END:VALARM']]])(
    'saves no reminder chosen (%s) for a time that was cleared again, and keeps an earlier one', async (choice, before) => {
      const original = seedTask(['DUE;VALUE=DATE:20260601', ...before])
      renderWithIntl(<TasksPage />)
      const dialog = openEditor()
      type(dialog, '18:00')
      fireEvent.change(within(dialog).getByLabelText('Reminder'), { target: { value: choice } })
      type(dialog, '')
      fireEvent.change(within(dialog).getByLabelText('Due date'), { target: { value: '2026-06-05' } })
      const { lines, saved } = await saveAndReadContent(dialog, updateItem)
      expect(lines).toContain('DUE;VALUE=DATE:20260605')
      expect(saved.unknownComponents).toEqual(original.unknownComponents)
    })

  it('waits with Save while the typed time cannot be read', () => {
    usePreferencesStore.setState({ timeFormat: '12h' })
    seedTask(['DUE;VALUE=DATE:20260601'])
    renderWithIntl(<TasksPage />)
    const dialog = openEditor()
    type(dialog, '6:30')
    fireEvent.blur(within(dialog).getByLabelText('Due time'))
    expect(within(dialog).getByLabelText('Due time')).toHaveValue('6:30')
    expect(within(dialog).getByRole('button', { name: 'Save' })).toBeDisabled()
    expect(within(dialog).getByRole('alert')).toHaveTextContent('AM or PM?')
    type(dialog, '6:30 pm')
    expect(within(dialog).queryByRole('alert')).toBeNull()
    expect(within(dialog).getByRole('button', { name: 'Save' })).toBeEnabled()
  })

  it('keeps the reminder in place while a time or date is half typed, and forgets the time with its date', () => {
    seedTask(['DUE;VALUE=DATE:20260601'])
    renderWithIntl(<TasksPage />)
    const dialog = openEditor()
    const due = within(dialog).getByLabelText('Due date')
    type(dialog, '18')
    expect(within(dialog).queryByLabelText('Reminder')).toBeNull()
    type(dialog, '18:00')
    type(dialog, '18:0')
    expect(within(dialog).getByLabelText('Reminder')).toHaveValue('0')
    fireEvent.change(due, { target: { value: '2026-06-0' } })
    expect(within(dialog).getByLabelText('Due time')).toHaveValue('18:0')
    fireEvent.change(due, { target: { value: '' } })
    expect(within(dialog).queryByLabelText('Due time')).toBeNull()
    fireEvent.change(due, { target: { value: '2026-06-05' } })
    expect(within(dialog).getByRole('button', { name: 'Save' })).toBeEnabled()
  })

  it('keeps a start day synced while the editor is open', async () => {
    const task = seedTask(['DTSTART;VALUE=DATE:20260530', 'DUE;VALUE=DATE:20260601'])
    renderWithIntl(<TasksPage />)
    const dialog = openEditor()
    act(() => useTaskStore.getState().syncFromRemote([{ ...task, start_date: new Date(2026, 4, 28), start_ical: { kind: 'date', value: '20260528' } }]))
    type(dialog, '18:00')
    const { lines } = await saveAndReadContent(dialog, updateItem)
    expect(lines).toContain(`DTSTART:${utc(2026, 5, 28)}`)
  })

  it('warns before replacing a synced start day the user also edited', async () => {
    const task = seedTask(['DTSTART;VALUE=DATE:20260530', 'DUE;VALUE=DATE:20260601'])
    renderWithIntl(<TasksPage />)
    const dialog = openEditor()
    fireEvent.change(within(dialog).getByLabelText('Start date'), { target: { value: '2026-05-27' } })
    act(() => useTaskStore.getState().syncFromRemote([{ ...task, start_date: new Date(2026, 4, 28), start_ical: { kind: 'date', value: '20260528' } }]))
    type(dialog, '18:00')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    expect(await within(dialog).findByText(/changed on another device/i)).toBeInTheDocument()
    expect(updateItem).not.toHaveBeenCalled()
  })

  it('removes the time, its reminder and the midnight start', async () => {
    seedTask([`DTSTART:${utc(2026, 5, 30)}`, `DUE:${utc(2026, 6, 1, 18)}`, ...alarm('TRIGGER;RELATED=END:-PT15M')])
    renderWithIntl(<TasksPage />)
    const dialog = openEditor()
    expect(within(dialog).getByLabelText('Reminder')).toHaveValue('15')
    type(dialog, '')
    const { content, lines } = await saveAndReadContent(dialog, updateItem)
    expect(lines).toContain('DUE;VALUE=DATE:20260601')
    expect(lines).toContain('DTSTART;VALUE=DATE:20260530')
    expect(content).not.toContain('VALARM')
  })

  it('keeps reminders it cannot show', async () => {
    const kept = [...alarm('TRIGGER;RELATED=END:PT0S'), ...alarm('TRIGGER;RELATED=END:P1D', 'REPEAT:6', 'DURATION:P1D')]
    seedTask([DUE_LINE, ...kept])
    renderWithIntl(<TasksPage />)
    const dialog = openEditor()
    expect(within(dialog).getByText('Reminder set in another app')).toBeInTheDocument()
    fireEvent.change(within(dialog).getByLabelText('Due date'), { target: { value: '2026-06-05' } })
    const { content } = await saveAndReadContent(dialog, updateItem)
    expect(content.replace(/\r\n[ \t]/g, '')).toContain(kept.join('\r\n'))
  })

  it('keeps a date-only Monday series on Monday when a Saturday start is entered', () => {
    seedTask(['DUE;VALUE=DATE:20260601', 'RRULE:FREQ=WEEKLY', 'EXDATE;VALUE=DATE:20260608'])
    const updateItem = acknowledgedAccount()
    renderWithIntl(<TasksPage />)
    const dialog = openEditor()
    const start = within(dialog).getByLabelText('Start date')
    fireEvent.change(start, { target: { value: '2026-05-30' } })
    expect(within(dialog).getByRole('alert')).toHaveTextContent('Clear the start date')
    expect(within(dialog).getByRole('button', { name: 'Save' })).toBeDisabled()
    fireEvent.keyDown(within(dialog).getByPlaceholderText('Task title'), { key: 'Enter' })
    expect(updateItem).not.toHaveBeenCalled()
    fireEvent.change(start, { target: { value: '2026-06-01' } })
    expect(within(dialog).queryByRole('alert')).toBeNull()
  })

  it('protects the rule and moved occurrence when adding a start would replace the timed due anchor', async () => {
    const rule = 'RRULE:FREQ=WEEKLY;UNTIL=20261220T090000Z'
    const skip = 'EXDATE:20260615T090000Z'
    const moved = ['BEGIN:VTODO', 'UID:timed-task', 'RECURRENCE-ID:20260608T090000Z',
      'SUMMARY:Moved', 'DUE:20260609T090000Z', 'END:VTODO']
    const original = vcalendar(['DUE:20260601T090000Z', rule, skip])
      .replace('END:VCALENDAR', [...moved, 'END:VCALENDAR'].join('\r\n'))
    const task = { ...deserializeTask(original), listId: 'tasks-a' }
    useTaskStore.setState({ tasks: [task], syncStatus: 'synced' })
    renderWithIntl(<TasksPage />)
    const dialog = openEditor()
    fireEvent.change(within(dialog).getByLabelText('Start date'), { target: { value: '2026-05-30' } })
    fireEvent.change(within(dialog).getByPlaceholderText('Task title'), { target: { value: 'New title' } })
    expect(within(dialog).getByRole('alert')).toHaveTextContent('Clear the start date')
    fireEvent.keyDown(within(dialog).getByPlaceholderText('Task title'), { key: 'Enter' })
    expect(updateItem).not.toHaveBeenCalled()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    expect(updateItem).not.toHaveBeenCalled()
    fireEvent.change(within(dialog).getByLabelText('Start date'), { target: { value: '' } })
    const { lines, saved } = await saveAndReadContent(dialog, updateItem)
    expect(lines).toContain(rule)
    expect(lines).toContain(skip)
    expect(saved.overrides).toHaveLength(1)
    expect(saved.overrides).toEqual(task.overrides)
    expect(saved.title).toBe('New title')
  })

  it('keeps the form of a repeating task', async () => {
    const start = 'DTSTART;TZID=Europe/Berlin:20260601T080000'
    seedTask([start, 'DUE;TZID=Europe/Berlin:20260601T090000', 'RRULE:FREQ=WEEKLY;UNTIL=20270601T000000Z', 'EXDATE;TZID=Europe/Berlin:20260608T080000'])
    renderWithIntl(<TasksPage />)
    const dialog = openEditor()
    const time = within(dialog).getByLabelText('Due time')
    const shown = (time as HTMLInputElement).value
    // It cannot become a plain date, which would drop its exceptions.
    fireEvent.change(time, { target: { value: '' } })
    fireEvent.blur(time)
    expect(time).toHaveValue(shown)
    fireEvent.change(within(dialog).getByLabelText('Due date'), { target: { value: '2026-06-02' } })
    const { lines } = await saveAndReadContent(dialog, updateItem)
    expect(lines).toContain(start)
    expect(lines).toContain('DUE;TZID=Europe/Berlin:20260602T090000')
    expect(lines).toContain('EXDATE;TZID=Europe/Berlin:20260608T080000')
  })

  it('offers no time for a repeating task with plain dates', () => {
    seedTask(['DTSTART;VALUE=DATE:20260601', 'DUE;VALUE=DATE:20260601', 'RRULE:FREQ=WEEKLY'])
    renderWithIntl(<TasksPage />)
    expect(within(openEditor()).queryByLabelText('Due time')).toBeNull()
  })
})

describe('Task editor dates follow the date-format preference (WEB-21)', () => {
  let updateItem: ReturnType<typeof acknowledgedAccount>

  beforeEach(() => {
    useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
    useEtebaseStore.setState((state) => ({ domainLoadState: { ...state.domainLoadState, tasks: 'loaded' } }))
    useAuthStore.setState({ canWrite: () => true } as never)
    useTaskListStore.setState({
      lists: [{ id: 'tasks-a', name: 'Work', color: '#3b82f6', visible: true, accessLevel: 2 }],
      activeListId: 'tasks-a',
    })
    useTaskStore.setState(useTaskStore.getInitialState(), true)
    updateItem = acknowledgedAccount()
    useLabelSuggestionsStore.setState({ recordUsage: vi.fn(async () => {}) } as never)
    usePreferencesStore.setState({ dateFormat: 'DD.MM.YYYY' })
  })

  afterEach(() => {
    usePreferencesStore.setState({ dateFormat: 'system' })
  })

  it('shows date-only dates in the preferred format and saves a typed one', async () => {
    seedTask(['DTSTART;VALUE=DATE:20260530', 'DUE;VALUE=DATE:20260601'])
    renderWithIntl(<TasksPage />)
    const dialog = openEditor()

    expect(within(dialog).getByLabelText('Start date')).toHaveValue('30.05.2026')
    const due = within(dialog).getByLabelText('Due date')
    expect(due).toHaveValue('01.06.2026')

    fireEvent.change(due, { target: { value: '5.6.2026' } })
    const { saved } = await saveAndReadContent(dialog, updateItem)
    expect(saved.due_ical).toEqual({ kind: 'date', value: '20260605' })
    expect(saved.start_ical).toEqual({ kind: 'date', value: '20260530' })
  })

  it('blocks Save while a typed date is not valid', () => {
    seedTask(['DUE;VALUE=DATE:20260601'])
    renderWithIntl(<TasksPage />)
    const dialog = openEditor()

    fireEvent.change(within(dialog).getByLabelText('Due date'), { target: { value: '2026-06-05' } })
    expect(within(dialog).getByRole('alert')).toHaveTextContent('Use 09.06.2026 format')
    expect(within(dialog).getByRole('button', { name: 'Save' })).toBeDisabled()

    fireEvent.change(within(dialog).getByLabelText('Due date'), { target: { value: '05.06.2026' } })
    expect(within(dialog).getByRole('button', { name: 'Save' })).toBeEnabled()
  })
})
