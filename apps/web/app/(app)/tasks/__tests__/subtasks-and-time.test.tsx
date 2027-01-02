import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Task } from '@silentsuite/core'
import TasksPage from '../page'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useExperimentalStore } from '@/app/stores/use-experimental-store'

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('@/app/stores/connected-calendars', () => ({ useConnectedCalendars: () => ({ calendars: [], events: [] }) }))
const mock = vi.hoisted(() => ({
  tasks: {
    tasks: [] as Task[], createTask: vi.fn(), updateTask: vi.fn(), moveTask: vi.fn(), deleteTask: vi.fn(), toggleComplete: vi.fn(), changeTimer: vi.fn(),
  },
  lists: { activeListId: 'all', lists: [] as unknown[] },
}))
const store = vi.hoisted(() => <T,>(state: T) => Object.assign((select: (state: T) => unknown) => select(state), { getState: () => state }))
vi.mock('@/app/stores/use-task-store', () => ({ useTaskStore: store(mock.tasks) }))
vi.mock('@/app/stores/use-task-list-store', () => ({ useTaskListStore: store(mock.lists) }))
vi.mock('@/app/stores/use-sync-store', () => ({ useSyncStore: store({ isOnline: true }) }))
vi.mock('@/app/stores/use-auth-store', () => ({ useAuthStore: store({ canWrite: () => true }) }))
vi.mock('@/app/stores/use-preferences-sync-store', () => ({ usePreferencesSyncStore: { getState: () => ({ pushNow: vi.fn(async () => true) }) } }))
vi.mock('@/app/components/PullToRefresh', () => ({ PullToRefresh: ({ children }: { children: ReactNode }) => <div>{children}</div> }))

const ACCOUNT = 'account-a'
function task(id: string, parent?: string, change: Partial<Task> = {}): Task {
  const at = new Date('2027-01-01T08:00:00Z')
  return {
    id, uid: id, title: id, description: '', due_date: null, priority: 'none', completed: false, status: 'needs-action', location: '', url: '',
    categories: [], listId: 'work', created_at: at, updated_at: at, ...(parent ? { unknownProperties: [`RELATED-TO:${parent}`] } : {}), ...change,
  } as Task
}
function page(tasks: Task[], on: { subtasks?: boolean; timeTracking?: boolean }) {
  mock.tasks.tasks = tasks
  act(() => {
    useEtebaseStore.setState({ accountFingerprint: ACCOUNT, isInitialized: true })
    useExperimentalStore.setState({ hydrated: true, subtasksAccounts: on.subtasks ? [ACCOUNT] : [], timeTrackingAccounts: on.timeTracking ? [ACCOUNT] : [] })
  })
  return renderWithIntl(<TasksPage />)
}
const family = () => [task('Trip'), task('Pack', 'Trip'), task('Tickets', 'Trip', { completed: true, status: 'completed' })]
const editor = (title: string) => {
  fireEvent.click(screen.getByText(title))
  fireEvent.click(screen.getAllByRole('button', { name: /^Edit task/ })[0]!)
  return within(screen.getByRole('dialog'))
}

beforeEach(() => {
  localStorage.clear()
  for (const value of Object.values(mock.tasks)) if (vi.isMockFunction(value)) value.mockReset()
  mock.tasks.createTask.mockResolvedValue(task('new'))
  mock.tasks.updateTask.mockResolvedValue('remote')
  mock.tasks.changeTimer.mockResolvedValue(true)
  mock.lists.lists = [{ id: 'work', name: 'Work', color: '#3b82f6', visible: true, accessLevel: 2 }, { id: 'home', name: 'Home', color: '#3b82f6', visible: true, accessLevel: 2 }]
})

describe('with both switches off', () => {
  it('shows the flat list and none of the new controls', () => {
    page([...family(), task('Timed', undefined, { unknownProperties: ['X-SILENTSUITE-TIME-SPENT:PT2H'] })], {})
    expect(screen.getByText('No date · 3')).toBeVisible()
    expect(screen.queryByText('Tickets')).toBeNull()
    expect(screen.queryByText('2 hr')).toBeNull()
    const dialog = editor('Pack')
    expect(screen.queryByPlaceholderText('Add subtask')).toBeNull()
    expect(dialog.queryByLabelText('Parent task')).toBeNull()
    expect(dialog.queryByText('Time spent')).toBeNull()
    expect(dialog.getByText("Subtasks and tasks with subtasks can't be moved.")).toBeVisible()
  })
})

describe('subtasks', () => {
  it('nests them, counts the finished ones and remembers folding on this device', () => {
    const view = page(family(), { subtasks: true })
    expect(screen.getByText('No date · 1')).toBeVisible()
    expect(screen.getByText('Tickets')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Hide subtasks, 1 of 2 subtasks done' }))
    expect(screen.queryByText('Pack')).toBeNull()
    expect(mock.tasks.updateTask).not.toHaveBeenCalled()
    view.unmount()
    page(family(), { subtasks: true })
    expect(screen.queryByText('Pack')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Show subtasks, 1 of 2 subtasks done' }))
    expect(screen.getByText('Pack')).toBeVisible()
  })

  it('adds one below its parent and keeps the text when it was not saved', async () => {
    page(family(), { subtasks: true })
    fireEvent.click(screen.getByText('Trip'))
    const input = screen.getByPlaceholderText('Add subtask')
    fireEvent.change(input, { target: { value: 'Visa' } })
    mock.tasks.createTask.mockRejectedValueOnce(new Error('no'))
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(await screen.findByRole('alert')).toBeVisible()
    expect(input).toHaveValue('Visa')
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(input).toHaveValue(''))
    expect(mock.tasks.createTask).toHaveBeenLastCalledWith({ title: 'Visa', listId: 'work', parentUid: 'Trip' })
  })

  it("adds one with the phone keyboard's check mark while the last word is still being composed", async () => {
    page(family(), { subtasks: true })
    fireEvent.click(screen.getByText('Trip'))
    const input = screen.getByPlaceholderText<HTMLInputElement>('Add subtask')
    fireEvent.change(input, { target: { value: 'Visa' } })
    // Both keys look alike to the page. Only after the check mark does the browser submit.
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
    expect(mock.tasks.createTask).not.toHaveBeenCalled()
    fireEvent.submit(input.form!)
    await waitFor(() => expect(mock.tasks.createTask).toHaveBeenCalledWith({ title: 'Visa', listId: 'work', parentUid: 'Trip' }))
  })

  it('sets and removes the parent in the editor, never below itself', async () => {
    page([...family(), task('Work trip')], { subtasks: true })
    const dialog = editor('Trip')
    const select = dialog.getByLabelText('Parent task')
    expect(within(select).getAllByRole('option').map((option) => option.textContent)).toEqual(['None', 'Work trip'])
    fireEvent.change(select, { target: { value: 'Work trip' } })
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(mock.tasks.updateTask).toHaveBeenCalledOnce())
    expect(mock.tasks.updateTask.mock.calls[0]!.slice(0, 2)).toEqual(['Trip', { unknownProperties: ['RELATED-TO:Work trip'] }])
  })

  it('says how many tasks a delete removes', () => {
    page([...family(), task('Socks', 'Pack')], { subtasks: true })
    fireEvent.click(screen.getByText('Trip'))
    fireEvent.click(screen.getAllByRole('button', { name: /^Delete task/ })[0]!)
    expect(screen.getByText('"Trip" and 3 subtasks will be permanently deleted. This cannot be undone.')).toBeVisible()
  })
})

it('names the subtasks also when a search leaves them out of the list', () => {
  page(family(), { subtasks: true })
  fireEvent.click(screen.getByRole('button', { name: 'Search tasks' }))
  fireEvent.change(screen.getByRole('textbox', { name: 'Search tasks' }), { target: { value: 'Trip' } })
  expect(screen.queryByText('Pack')).toBeNull()
  fireEvent.click(screen.getAllByRole('button', { name: /^Delete task/ })[0]!)
  expect(screen.getByText('"Trip" and 2 subtasks will be permanently deleted. This cannot be undone.')).toBeVisible()
})

describe('time tracking', () => {
  const spent = (...lines: string[]) => task('Report', undefined, { unknownProperties: lines })
  const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString().slice(0, 19).replace(/[-:]/g, '') + 'Z'

  it('shows the time in a closed row and starts from the opened one', () => {
    page([spent('X-SILENTSUITE-TIME-SPENT:PT1H25M')], { timeTracking: true })
    // Under the title on phones, beside it on wider screens; the styles show one of them.
    expect(screen.getAllByText('1 hr 25 min').map((time) => time.parentElement!.className.includes('md:hidden') || time.className.includes('max-md:hidden'))).toEqual([true, true])
    expect(screen.queryByRole('button', { name: /^Start timer/ })).toBeNull()
    fireEvent.click(screen.getByText('Report'))
    fireEvent.click(screen.getByRole('button', { name: 'Start timer, 1 hr 25 min' }))
    expect(mock.tasks.changeTimer).toHaveBeenCalledExactlyOnceWith('Report', 'start', false)
  })

  it('stops a running timer from the closed row', () => {
    page([spent(`X-SILENTSUITE-TIMER-START:${ago(65)}`)], { timeTracking: true })
    fireEvent.click(screen.getByRole('button', { name: 'Stop timer, 1 hr 5 min' }))
    expect(mock.tasks.changeTimer).toHaveBeenCalledExactlyOnceWith('Report', 'stop', false)
  })

  it('asks before it adds a timer that ran for more than a day', () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    page([spent(`X-SILENTSUITE-TIMER-START:${ago(50 * 60)}`)], { timeTracking: true })
    fireEvent.click(screen.getByRole('button', { name: /^Stop timer/ }))
    expect(confirm).toHaveBeenCalledExactlyOnceWith('The timer ran for 50 hr. Add this time?')
    expect(mock.tasks.changeTimer).toHaveBeenCalledExactlyOnceWith('Report', 'stop', true)
    confirm.mockRestore()
  })

  it('asks the same when the task is ticked', () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    page([spent(`X-SILENTSUITE-TIMER-START:${ago(50 * 60)}`)], { timeTracking: true })
    fireEvent.click(screen.getByRole('button', { name: /complete/i }))
    expect(confirm).toHaveBeenCalledOnce()
    expect(mock.tasks.toggleComplete).toHaveBeenCalledExactlyOnceWith('Report', { addLongStretch: true })
    confirm.mockRestore()
  })

  it('corrects the time and sets the parent in one save', async () => {
    page([spent('X-SILENTSUITE-TIME-SPENT:PT1H25M', 'X-OTHER:1'), task('Trip')], { subtasks: true, timeTracking: true })
    const dialog = editor('Report')
    fireEvent.change(dialog.getByLabelText('hr'), { target: { value: '2' } })
    fireEvent.change(dialog.getByLabelText('min'), { target: { value: '5' } })
    fireEvent.change(dialog.getByLabelText('Parent task'), { target: { value: 'Trip' } })
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(mock.tasks.updateTask).toHaveBeenCalledOnce())
    expect(mock.tasks.updateTask.mock.calls[0]![1]).toEqual({ unknownProperties: ['X-SILENTSUITE-TIME-SPENT:PT2H5M', 'X-OTHER:1', 'RELATED-TO:Trip'] })
  })

  it('leaves the time alone when something else is edited', async () => {
    page([spent('X-SILENTSUITE-TIME-SPENT:PT1H25M10S')], { timeTracking: true })
    const dialog = editor('Report')
    fireEvent.change(dialog.getByDisplayValue('Report'), { target: { value: 'Report 2' } })
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(mock.tasks.updateTask).toHaveBeenCalledOnce())
    expect(mock.tasks.updateTask.mock.calls[0]![1]).toEqual({ title: 'Report 2' })
  })

  it.each([true, false])('does not block the save of a task with more hours than the field takes (time tracking on: %s)', async (timeTracking) => {
    page([spent('X-SILENTSUITE-TIME-SPENT:PT12000H')], { timeTracking })
    const dialog = editor('Report')
    fireEvent.change(dialog.getByDisplayValue('Report'), { target: { value: 'Report 2' } })
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(mock.tasks.updateTask).toHaveBeenCalledOnce())
    expect(mock.tasks.updateTask.mock.calls[0]![1]).toEqual({ title: 'Report 2' })
  })
})

it('changes nothing in a list shared read-only, but still shows the tree and the time', () => {
  mock.lists.lists = [{ id: 'work', name: 'Work', color: '#3b82f6', visible: true, accessLevel: 0 }]
  const at = new Date(Date.now() - 600_000).toISOString().slice(0, 19).replace(/[-:]/g, '') + 'Z'
  page([...family(), task('Report', undefined, { unknownProperties: [`X-SILENTSUITE-TIMER-START:${at}`] })], { subtasks: true, timeTracking: true })
  expect(screen.getByRole('button', { name: 'Hide subtasks, 1 of 2 subtasks done' })).toBeEnabled()
  expect(screen.getByRole('button', { name: 'Stop timer, 10 min' })).toBeDisabled()
  fireEvent.click(screen.getByText('Trip'))
  expect(screen.queryByPlaceholderText('Add subtask')).toBeNull()
  expect(screen.queryByRole('button', { name: /^Start timer/ })).toBeNull()
})

describe('the row menu', () => {
  const entries = (title: string) => {
    fireEvent.contextMenu(screen.getByText(title))
    return within(screen.getByRole('menu')).getAllByRole('menuitem').map((entry) => entry.textContent)
  }

  it.each([[true, true], [false, false]])('offers a subtask the move the editor offers it (subtasks on: %s)', (subtasks, moves) => {
    page(family(), { subtasks })
    expect(entries('Pack').includes('Move')).toBe(moves)
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
    expect(entries('Trip')).not.toContain('Move')
  })

  it('asks about a forgotten timer before it finishes the task, as the round button does', () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    const at = new Date(Date.now() - 50 * 3_600_000).toISOString().slice(0, 19).replace(/[-:]/g, '') + 'Z'
    page([task('Report', undefined, { unknownProperties: [`X-SILENTSUITE-TIMER-START:${at}`] })], { timeTracking: true })
    fireEvent.contextMenu(screen.getByText('Report'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Mark complete' }))
    expect(confirm).toHaveBeenCalledOnce()
    expect(mock.tasks.toggleComplete).toHaveBeenCalledExactlyOnceWith('Report', { addLongStretch: true })
    confirm.mockRestore()
  })
})
