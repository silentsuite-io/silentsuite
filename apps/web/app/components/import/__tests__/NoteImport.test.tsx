import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { noteFrontmatter } from '@/app/lib/outbound-caldav/note-frontmatter'
import NoteImport from '../NoteImport'

const mocks = vi.hoisted(() => {
  function store<T>(state: T) {
    return Object.assign(<R,>(selector: (value: T) => R) => selector(state), { getState: () => state })
  }
  const row = { id: 'existing', title: 'A "title"', content: '# Body\n', revision: 'original', notebookId: 'target' }
  const book = { id: 'target', name: 'Shared', visible: true, accessLevel: 2 }
  const createNote = vi.fn()
  const updateNote = vi.fn()
  return {
    store, row, book, createNote, updateNote,
    noteStore: store({ notes: [row], closingNoteIds: [], canWriteNote: () => true, createNote, updateNote }),
    getCollection: vi.fn(),
    listItems: vi.fn(),
  }
})

vi.mock('@silentsuite/core', async importOriginal => ({
  ...await importOriginal<typeof import('@silentsuite/core')>(),
  getCollection: mocks.getCollection,
  listItems: mocks.listItems,
}))
vi.mock('@/app/stores/use-auth-store', () => ({ useAuthStore: mocks.store({ canWrite: () => true }) }))
vi.mock('@/app/stores/use-sync-store', () => ({ useSyncStore: mocks.store({ isOnline: true }) }))
vi.mock('@/app/stores/use-etebase-store', () => ({
  useEtebaseStore: mocks.store({ account: {}, domainLoadState: { notes: 'loaded' } }),
}))
vi.mock('@/app/stores/use-note-store', () => ({ useNoteStore: mocks.noteStore, getHeldNoteDraft: () => undefined }))
vi.mock('@/app/stores/use-notebook-store', async importOriginal => ({
  ...await importOriginal<typeof import('@/app/stores/use-notebook-store')>(),
  useNotebookStore: mocks.store({
    activeListId: 'other',
    lists: [
      mocks.book,
      { ...mocks.book, id: 'other', name: 'Personal', accessLevel: 1 },
      { ...mocks.book, id: 'hidden', name: 'Hidden', visible: false },
      { ...mocks.book, id: 'readonly', name: 'Read only', accessLevel: 0 },
    ],
  }),
}))

const draft = { title: mocks.row.title, content: mocks.row.content }
function exported() {
  const header = noteFrontmatter({ title: draft.title, mtime: 123 })
  return new File([header, draft.content], 'sanitized (2).md')
}

async function start(files = [exported()]) {
  const { container } = render(<NoteImport />)
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'target' } })
  fireEvent.change(container.querySelector('input[type=file]')!, { target: { files } })
  fireEvent.click(await screen.findByRole('button', { name: /^Import \d+ notes?$/ }))
}

beforeEach(() => {
  mocks.book.accessLevel = 2
  mocks.row.revision = 'original'
  mocks.createNote.mockReset().mockResolvedValue({})
  mocks.updateNote.mockReset().mockResolvedValue(true)
  mocks.getCollection.mockReset().mockResolvedValue({ uid: 'target', accessLevel: 2 })
  mocks.listItems.mockReset().mockResolvedValue({
    done: true, stoken: null,
    items: [{
      uid: 'existing', etag: 'original', encryptedItem: { lastEtag: 'original' },
      getMeta: () => ({ name: draft.title }), getContent: async () => draft.content,
    }],
  })
})

describe('Markdown note import', () => {
  it('uses the chosen writable notebook and preserves unrelated frontmatter and same-title edits', async () => {
    const content = '---\ntags: [personal]\n---\nDifferent\r\n'
    await start([new File([content], draft.title + '.md')])
    await screen.findByText(/Imported 1 of 1/)
    expect(screen.queryByText('Hidden')).toBeNull()
    expect(screen.queryByText('Read only')).toBeNull()
    expect(mocks.getCollection).toHaveBeenCalledWith({}, 'target')
    expect(mocks.createNote).toHaveBeenCalledWith({ title: draft.title, content, notebookId: 'target' })
    expect(mocks.updateNote).not.toHaveBeenCalled()
  })

  it('cancels the whole batch, then prompts again and skips matches by default', async () => {
    await start([exported(), new File(['Body'], 'New.md')])
    const dialog = within(await screen.findByRole('dialog'))
    fireEvent.click(dialog.getByText('Add copies'))
    fireEvent.click(dialog.getByText('Cancel'))
    expect(mocks.createNote).not.toHaveBeenCalled()
    fireEvent.click(await screen.findByRole('button', { name: 'Import 2 notes' }))
    fireEvent.click(await screen.findByText('Continue'))
    await screen.findByText(/Skipped 1/)
    expect(mocks.createNote).toHaveBeenCalledTimes(1)
    expect(mocks.createNote).toHaveBeenCalledWith({ notebookId: 'target', title: 'New', content: 'Body' })
    expect(mocks.updateNote).not.toHaveBeenCalled()
  })

  it('adds an independent copy using the original escaped title and exact body', async () => {
    await start()
    fireEvent.click(await screen.findByText('Add copies'))
    fireEvent.click(screen.getByText('Continue'))
    await screen.findByText(/Imported 1 of 1/)
    expect(mocks.createNote).toHaveBeenCalledWith({ ...draft, notebookId: 'target' })
    expect(mocks.updateNote).not.toHaveBeenCalled()
  })

  it('passes the captured base to the guarded save and reports a remote refusal', async () => {
    mocks.updateNote.mockResolvedValue(false)
    await start()
    fireEvent.click(await screen.findByText('Update'))
    fireEvent.click(screen.getByText('Update and import'))
    await screen.findByText(/Import stopped. Saved 0/)
    expect(mocks.updateNote).toHaveBeenCalledWith('existing', draft, expect.objectContaining({
      base: { ...draft, revision: 'original' },
    }))
    expect(mocks.createNote).not.toHaveBeenCalled()
  })

  it.each(['revision', 'access'])('stops if %s changes during the prompt', async change => {
    await start()
    fireEvent.click(await screen.findByText('Update'))
    if (change === 'revision') mocks.row.revision = 'newer'
    else mocks.book.accessLevel = 0
    fireEvent.click(screen.getByText('Update and import'))
    await screen.findByText(/Import stopped. Saved 0/)
    expect(mocks.updateNote).not.toHaveBeenCalled()
    expect(mocks.createNote).not.toHaveBeenCalled()
  })
})
