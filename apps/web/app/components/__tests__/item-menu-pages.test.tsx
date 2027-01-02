import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Contact, Task } from '@silentsuite/core'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import messages from '@/messages/en.json'
import NotesPage from '@/app/(app)/notes/page'
import TasksPage from '@/app/(app)/tasks/page'
import ContactsPage from '@/app/(app)/contacts/page'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useContactListStore } from '@/app/stores/use-contact-list-store'
import { useContactStore } from '@/app/stores/use-contact-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useNoteStore } from '@/app/stores/use-note-store'
import { useNotebookStore } from '@/app/stores/use-notebook-store'
import { useSyncStore } from '@/app/stores/use-sync-store'
import { useTaskListStore } from '@/app/stores/use-task-list-store'
import { useTaskStore } from '@/app/stores/use-task-store'
import { clearToasts, useToastStore } from '@/app/stores/use-toast-store'

/** The row menu of the three lists, on the real pages and stores; only what would reach a server is replaced. */

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }), usePathname: () => '/', useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/app/components/PullToRefresh', () => ({ PullToRefresh: ({ children }: { children: ReactNode }) => <div>{children}</div> }))
vi.mock('@/app/components/MobileCollectionSheet', () => ({ MobileCollectionSheet: () => null }))

const AT = new Date('2026-01-01T00:00:00Z')
const collection = (id: string, name: string, accessLevel = 2) => ({ id, name, color: '#3b82f6', visible: true, accessLevel })
const COLLECTIONS = [collection('home', 'Home'), collection('work', 'Work'), collection('shared', 'Shared', 0)]

const task = (patch: Partial<Task> = {}): Task => ({
  id: 'milk', uid: 'milk', title: 'Buy milk', description: '', completed: false, status: 'needs-action', listId: 'home', created_at: AT, updated_at: AT, ...patch,
} as Task)
const contact = (patch: Partial<Contact> = {}) => ({
  id: 'ada', uid: 'ada', displayName: 'Ada Example', name: { prefix: '', given: 'Ada', family: 'Example', suffix: '' },
  phones: [], emails: [], addresses: [], organization: '', title: '', notes: '', birthday: null, photoUrl: null, categories: [],
  favorite: false, listId: 'home', created_at: AT, updated_at: AT, revision: 'r1', ...patch,
})
const note = (patch: object = {}) => ({
  id: 'list', uid: 'list', title: 'Packing list', content: 'Tent', notebookId: 'home', created_at: AT, updated_at: AT, revision: 'r1', ...patch,
})

const moves = { task: vi.fn(), contact: vi.fn(), note: vi.fn() }
const removals = { task: vi.fn(), contact: vi.fn(), note: vi.fn() }
const toggleComplete = vi.fn()
const setContactFavorite = vi.fn()

beforeEach(() => {
  vi.resetAllMocks()
  clearToasts()
  useAuthStore.setState({ canWrite: () => true, hostedPlan: 'premium' } as never)
  useSyncStore.setState({ isOnline: true })
  useEtebaseStore.setState({
    isInitialized: true, accountFingerprint: 'menu-test',
    domainLoadState: { calendar: 'loaded', tasks: 'loaded', contacts: 'loaded', notes: 'loaded', preferences: 'loaded' },
  })
  useTaskListStore.setState({ lists: COLLECTIONS, activeListId: 'all' } as never)
  useContactListStore.setState({ lists: COLLECTIONS, activeListId: 'all' } as never)
  useNotebookStore.setState({ lists: COLLECTIONS, activeListId: 'home', narrowedListIds: [] } as never)
  useTaskStore.setState({ tasks: [task()], moveTask: moves.task, deleteTask: removals.task, toggleComplete } as never)
  useContactStore.setState({ contacts: [contact()], moveContact: moves.contact, deleteContact: removals.contact, setContactFavorite } as never)
  useNoteStore.setState({ notes: [note()], moveNote: moves.note, deleteNote: removals.note } as never)
})

const openMenu = (title: string) => {
  fireEvent.contextMenu(screen.getByText(title))
  return screen.queryByRole('menu')
}
const choose = (name: string) => fireEvent.click(screen.getByRole('menuitem', { name }))
const toasts = () => useToastStore.getState().toasts.map((toast) => toast.message)
const items = () => Array.from(screen.getByRole('menu').querySelectorAll('button')).map((item) => item.textContent)

const LISTS = [
  { name: 'tasks', page: <TasksPage />, title: 'Buy milk', id: 'milk', move: moves.task, all: ['Mark complete', 'Edit', 'Move', 'Delete'] },
  { name: 'contacts', page: <ContactsPage />, title: 'Ada Example', id: 'ada', move: moves.contact, all: ['Favorites', 'Edit', 'Move', 'Delete'] },
  { name: 'notes', page: <NotesPage />, title: 'Packing list', id: 'list', move: moves.note, all: ['Edit', 'Move', 'Delete'] },
]

describe.each(LISTS)('the row menu in $name', ({ name, page, title, id, move, all }) => {
  const readOnly = (collectionId: string) => {
    const lists = COLLECTIONS.map((entry) => (entry.id === collectionId ? { ...entry, accessLevel: 0 } : entry))
    useTaskListStore.setState({ lists } as never)
    useContactListStore.setState({ lists } as never)
    useNotebookStore.setState({ lists } as never)
  }

  it('offers what the item can do', () => {
    renderWithIntl(page)
    openMenu(title)
    expect(items()).toEqual(all)
  })

  it('moves only to writable collections, without asking where it already is', async () => {
    move.mockResolvedValue(name === 'tasks' ? 'moved' : name === 'contacts' ? { kind: 'moved', id: 'new' } : 'new')
    renderWithIntl(page)
    openMenu(title)
    choose('Move')
    expect(items()).toEqual(['Work'])
    await act(async () => choose('Work'))
    expect(move).toHaveBeenCalledTimes(1)
    expect(move).toHaveBeenCalledWith(id, 'work')
    expect(toasts()).toEqual([])
  })

  it('says so when the move did not happen', async () => {
    move.mockResolvedValue(name === 'tasks' ? 'failed' : name === 'contacts' ? { kind: 'failed' } : null)
    renderWithIntl(page)
    openMenu(title)
    choose('Move')
    await act(async () => choose('Work'))
    await waitFor(() => expect(toasts()).toHaveLength(1))
  })

  it('leaves Move out offline, and without another writable collection', () => {
    useSyncStore.setState({ isOnline: false })
    const view = renderWithIntl(page)
    openMenu(title)
    expect(items()).toEqual(all.filter((entry) => entry !== 'Move'))
    view.unmount()
    useSyncStore.setState({ isOnline: true })
    readOnly('work')
    renderWithIntl(page)
    openMenu(title)
    expect(items()).toEqual(all.filter((entry) => entry !== 'Move'))
  })

  it('has no menu for an item in a collection shared read-only, or when the plan has ended', () => {
    readOnly('home')
    const view = renderWithIntl(page)
    expect(openMenu(title)).toBeNull()
    view.unmount()
    readOnly('none')
    useAuthStore.setState({ canWrite: () => false } as never)
    renderWithIntl(page)
    expect(openMenu(title)).toBeNull()
  })

  it('asks before it deletes, and Cancel keeps the item', async () => {
    const remove = name === 'tasks' ? removals.task : name === 'contacts' ? removals.contact : removals.note
    remove.mockResolvedValue(true)
    renderWithIntl(page)
    openMenu(title)
    choose('Delete')
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }))
    expect(remove).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).toBeNull()

    openMenu(title)
    choose('Delete')
    const confirm = { tasks: messages.TasksPage.deleteTask, contacts: messages.ContactsPage.deleteContact, notes: messages.Notes.deleteNote }[name]!
    await act(async () => fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: confirm })))
    expect(remove).toHaveBeenCalledWith(id)
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})

describe('what only one list has', () => {
  it('marks a task done, and open again, by the round button\'s own rules', () => {
    const view = renderWithIntl(<TasksPage />)
    openMenu('Buy milk')
    choose('Mark complete')
    expect(toggleComplete).toHaveBeenCalledWith('milk')
    view.unmount()
    // A repeating task asks about the end of its series, as the button does.
    useTaskStore.setState({ tasks: [task({ rrule: 'FREQ=DAILY', due_date: AT, recurrence_rule: 'FREQ=DAILY', unknownProperties: ['RRULE:FREQ=DAILY'] } as never)] })
    renderWithIntl(<TasksPage />)
    openMenu('Buy milk')
    choose('Mark complete')
    expect(toggleComplete).toHaveBeenCalledTimes(2)
  })

  it('opens the task editor', () => {
    renderWithIntl(<TasksPage />)
    openMenu('Buy milk')
    choose('Edit')
    expect(screen.getByRole('dialog', { name: messages.TasksPage.editTaskTitle })).toBeInTheDocument()
  })

  it('offers no move for a task with a subtask', () => {
    useTaskStore.setState({ tasks: [task(), task({ id: 'kid', uid: 'kid', title: 'Oat milk', unknownProperties: ['RELATED-TO:milk'] })] })
    renderWithIntl(<TasksPage />)
    openMenu('Buy milk')
    expect(items()).toEqual(['Mark complete', 'Edit', 'Delete'])
  })

  it('leaves the fields of an opened task to the browser', () => {
    renderWithIntl(<TasksPage />)
    fireEvent.click(screen.getByText('Buy milk'))
    fireEvent.contextMenu(screen.getByPlaceholderText(messages.TasksPage.addDescription))
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('stars a contact', () => {
    renderWithIntl(<ContactsPage />)
    openMenu('Ada Example')
    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Favorites' }))
    expect(setContactFavorite).toHaveBeenCalledWith('ada', true)
  })

  it('opens a contact in its edit view once, not again on the next tap', () => {
    renderWithIntl(<ContactsPage />)
    openMenu('Ada Example')
    choose('Edit')
    expect(screen.getByDisplayValue('Ada')).toBeInTheDocument()
    act(() => useContactStore.setState({ contacts: [contact(), contact({ id: 'bob', uid: 'bob', displayName: 'Bob Example' })] as never }))
    fireEvent.click(screen.getByText('Bob Example'))
    expect(screen.queryByDisplayValue('Ada')).toBeNull()
    fireEvent.click(screen.getAllByText('Ada Example')[0]!)
    expect(screen.queryByDisplayValue('Ada')).toBeNull()
  })

  it('keeps an open contact open under its new id after a move', async () => {
    moves.contact.mockImplementation(async () => {
      useContactStore.setState({ contacts: [contact({ id: 'new', listId: 'work' })] as never })
      return { kind: 'moved', id: 'new' }
    })
    renderWithIntl(<ContactsPage />)
    fireEvent.click(screen.getByText('Ada Example'))
    fireEvent.contextMenu(screen.getAllByText('Ada Example')[0]!)
    choose('Move')
    await act(async () => choose('Work'))
    expect(screen.getByRole('button', { name: messages.ContactsPage.editContact })).toBeInTheDocument()
  })

  it.each(['copy-unknown', 'kept-both'])('warns that a contact may be in both address books (%s)', async (kind) => {
    moves.contact.mockResolvedValue({ kind })
    renderWithIntl(<ContactsPage />)
    openMenu('Ada Example')
    choose('Move')
    await act(async () => choose('Work'))
    expect(useToastStore.getState().toasts).toMatchObject([{ message: messages.ContactsPage.moveUnconfirmed, stay: true }])
  })

  it('opens the note that Edit was chosen for', () => {
    renderWithIntl(<NotesPage />)
    openMenu('Packing list')
    choose('Edit')
    expect(screen.getByDisplayValue('Packing list')).toBeInTheDocument()
  })

  it('deletes one note from its row while another is open', async () => {
    removals.note.mockResolvedValue(true)
    useNoteStore.setState({ notes: [note(), note({ id: 'ideas', uid: 'ideas', title: 'Ideas' })] as never })
    renderWithIntl(<NotesPage />)
    fireEvent.click(screen.getByText('Ideas'))
    openMenu('Packing list')
    choose('Delete')
    expect(screen.getByRole('dialog')).toHaveTextContent('Packing list')
    await act(async () => fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: messages.Notes.deleteNote })))
    expect(removals.note.mock.calls).toEqual([['list']])
    expect(screen.getByDisplayValue('Ideas')).toBeInTheDocument()
  })

  it('says once why a note was not moved when the store already said it', async () => {
    moves.note.mockImplementation(async () => {
      useToastStore.getState().addToast('Note not moved. Move it again after the next sync.', 'error')
      return null
    })
    renderWithIntl(<NotesPage />)
    openMenu('Packing list')
    choose('Move')
    await act(async () => choose('Work'))
    expect(toasts()).toEqual(['Note not moved. Move it again after the next sync.'])
  })
})
