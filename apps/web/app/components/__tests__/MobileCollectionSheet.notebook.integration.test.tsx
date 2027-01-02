import { useState } from 'react'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useNoteStore } from '@/app/stores/use-note-store'
import { useNotebookStore } from '@/app/stores/use-notebook-store'
import { NotebookSheetCloseContext } from '../NotebookListPanel'
import { MobileCollectionSheet } from '../MobileCollectionSheet'

// Real notebook panel, row, and confirmation. deleteCollection is a spy on the
// real store action, not a synthetic sync result.

vi.mock('../CalendarListPanel', () => ({ CalendarListPanel: () => null }))
vi.mock('../TaskListPanel', () => ({ TaskListPanel: () => null }))
vi.mock('../ContactListPanel', () => ({ ContactListPanel: () => null }))

const build = vi.hoisted(() => ({ android: false }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('@/app/lib/android-bundle', () => ({ get isAndroidBundle() { return build.android } }))

const deleteCollection = vi.fn()

function SheetHarness() {
  const [open, setOpen] = useState(true)
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>Open collections</button>
      <NotebookSheetCloseContext.Provider value={() => setOpen(false)}>
        <MobileCollectionSheet type="notes" open={open} onClose={() => setOpen(false)} />
      </NotebookSheetCloseContext.Provider>
    </>
  )
}

describe('MobileCollectionSheet notebook confirmation', () => {
  beforeEach(async () => {
    deleteCollection.mockReset()
    localStorage.removeItem('silentsuite-notebooks')
    const persisted = useNotebookStore as typeof useNotebookStore & {
      persist?: { clearStorage: () => void; rehydrate: () => Promise<void> | void }
    }
    persisted.persist?.clearStorage()
    await persisted.persist?.rehydrate()
    useNotebookStore.setState({
      lists: [
        { id: 'nb-1', name: 'Personal', color: '#f59e0b', visible: true, accessLevel: 1 },
        { id: 'nb-2', name: 'Work', color: '#3b82f6', visible: true, accessLevel: 2 },
      ],
      activeListId: 'nb-1',
    })
    useNoteStore.setState({
      notes: [
        { id: 'n1', notebookId: 'nb-1' },
        { id: 'n2', notebookId: 'nb-1' },
      ] as never,
    })
    useEtebaseStore.setState({ deleteCollection })
  })

  async function openDelete() {
    renderWithIntl(<SheetHarness />)
    fireEvent.click(screen.getByRole('button', { name: 'Open Personal actions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete notebook' }))
    const confirmation = await screen.findByRole('dialog', { name: 'Delete notebook?' })
    const sheet = screen.getByRole('dialog', { name: 'Notebooks' })
    expect(sheet.contains(confirmation)).toBe(true)
    expect(sheet).toHaveClass('has-[[role=dialog]]:z-[70]')
    return { confirmation, sheet }
  }

  it('uses Android Back to cancel deletion before closing the notebook popup', async () => {
    build.android = true
    try {
      window.history.replaceState({ page: 'notes' }, '', '/notes/')
      const { confirmation, sheet } = await openDelete()
      await waitFor(() => expect(window.history.state.silentsuiteAndroidOverlays).toHaveLength(2))
      window.history.back()
      await waitFor(() => expect(confirmation).not.toBeInTheDocument())
      expect(sheet).toBeInTheDocument()
      expect(deleteCollection).not.toHaveBeenCalled()
      window.history.back()
      await waitFor(() => expect(sheet).not.toBeInTheDocument())
      expect(window.history.state).toEqual({ page: 'notes' })
    } finally {
      build.android = false
    }
  })

  it('cancels only the confirmation on Escape and restores the row actions button', async () => {
    const { confirmation } = await openDelete()
    fireEvent.keyDown(document, { key: 'Escape' })

    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Delete notebook?' })).not.toBeInTheDocument())
    expect(screen.getByRole('dialog', { name: 'Notebooks' })).toBeInTheDocument()
    expect(deleteCollection).not.toHaveBeenCalled()
    expect(confirmation).not.toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open Personal actions' })).toHaveFocus())
  })

  it('keeps Tab inside the confirmation by wrapping at the boundary', async () => {
    const { confirmation, sheet } = await openDelete()
    const cancel = within(confirmation).getByRole('button', { name: 'Cancel' })
    const remove = within(confirmation).getByRole('button', { name: 'Delete notebook' })
    expect(sheet.contains(confirmation)).toBe(true)

    remove.focus()
    fireEvent.keyDown(document, { key: 'Tab' })
    expect(cancel).toHaveFocus()
    expect(screen.getByRole('button', { name: 'Close notebooks' })).not.toHaveFocus()

    cancel.focus()
    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true })
    expect(remove).toHaveFocus()
    expect(screen.getByRole('button', { name: 'Close notebooks' })).not.toHaveFocus()
  })

  it('deletes on confirm, then lets Tab and Escape operate on the sheet', async () => {
    await openDelete()
    fireEvent.click(screen.getByRole('button', { name: 'Delete notebook' }))

    await waitFor(() => expect(deleteCollection).toHaveBeenCalledTimes(1))
    expect(deleteCollection).toHaveBeenCalledWith('notes', 'nb-1', expect.objectContaining({ onRefused: expect.any(Function) }))
    expect(screen.queryByRole('dialog', { name: 'Delete notebook?' })).not.toBeInTheDocument()

    fireEvent.keyDown(document, { key: 'Tab' })
    await waitFor(() => expect(screen.getByRole('dialog', { name: 'Notebooks' }).contains(document.activeElement)).toBe(true))

    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Notebooks' })).not.toBeInTheDocument())
  })

  it('leaves the notebook list where it is while focus moves inside the confirmation', async () => {
    const { confirmation, sheet } = await openDelete()
    const scrolled = vi.fn()
    const buttons = [...within(confirmation).getAllByRole('button'), within(sheet).getByRole('button', { name: 'Open Work actions' })]
    for (const button of buttons) {
      button.scrollIntoView = scrolled
      vi.spyOn(button, 'matches').mockReturnValue(true)
    }
    for (const button of buttons.slice(0, -1)) fireEvent.focusIn(button)
    expect(scrolled).not.toHaveBeenCalled()
    // A row of the list is still brought into view.
    fireEvent.focusIn(buttons.at(-1)!)
    expect(scrolled).toHaveBeenCalledTimes(1)
  })

  it('moves focus to New notebook once a confirmed delete takes the row away', async () => {
    deleteCollection.mockImplementation(async (_type: string, id: string) => {
      useNotebookStore.getState().replaceListsFromRemote(useNotebookStore.getState().lists.filter((list) => list.id !== id))
    })
    await openDelete()
    fireEvent.click(screen.getByRole('button', { name: 'Delete notebook' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Open Personal actions' })).not.toBeInTheDocument())
    expect(screen.getByRole('button', { name: 'New notebook' })).toHaveFocus()
  })

  it('leaves focus the user has moved while the delete ran', async () => {
    let finish = () => {}
    deleteCollection.mockImplementation((_type: string, id: string) => new Promise<void>((resolve) => {
      finish = () => {
        useNotebookStore.getState().replaceListsFromRemote(useNotebookStore.getState().lists.filter((list) => list.id !== id))
        resolve()
      }
    }))
    await openDelete()
    fireEvent.click(screen.getByRole('button', { name: 'Delete notebook' }))
    const other = screen.getByRole('button', { name: 'Open Work actions' })
    other.focus()
    await act(async () => finish())
    expect(screen.queryByRole('button', { name: 'Open Personal actions' })).not.toBeInTheDocument()
    expect(other).toHaveFocus()
  })

  it('keeps the popup still until a tap on Close completes', () => {
    renderWithIntl(<SheetHarness />)
    fireEvent.click(screen.getByRole('button', { name: 'Open Personal actions' }))
    const close = screen.getByRole('button', { name: 'Close notebooks' })
    screen.getByRole('menuitem', { name: 'Rename' }).focus()
    fireEvent.mouseDown(close.querySelector('svg')!)
    act(() => close.focus())
    expect(screen.getByRole('menu')).toBeInTheDocument()
    fireEvent.click(close)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('wraps Tab from Sharing and skips the hidden color input when Delete is disabled', () => {
    // The only notebook cannot be deleted, so Change color is the last item a user can reach.
    useNotebookStore.setState({ lists: [{ id: 'nb-1', name: 'Personal', color: '#f59e0b', visible: true, accessLevel: 1 }] })
    renderWithIntl(<SheetHarness />)
    fireEvent.click(screen.getByRole('button', { name: 'Open Personal actions' }))
    expect(screen.getByRole('menuitem', { name: 'Delete notebook' })).toBeDisabled()
    const changeColor = screen.getByRole('menuitem', { name: 'Change color' })
    const close = screen.getByRole('button', { name: 'Close notebooks' })

    changeColor.focus()
    // The browser can tab from the last menu item to Sharing before the sheet wraps.
    expect(fireEvent.keyDown(document, { key: 'Tab' })).toBe(true)
    const sharing = screen.getByRole('link', { name: 'Sharing' })
    act(() => sharing.focus())
    fireEvent.keyDown(document, { key: 'Tab' })
    expect(close).toHaveFocus()
    // Focus left the row, so its menu closed.
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  it('ends a rename with Escape without closing the sheet, and puts focus on that row\'s actions button', async () => {
    renderWithIntl(<SheetHarness />)
    fireEvent.click(screen.getByRole('button', { name: 'Open Work actions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }))
    const field = screen.getByRole('textbox', { name: 'Rename Work' })
    await waitFor(() => expect(field).toHaveFocus())

    fireEvent.keyDown(field, { key: 'Escape' })

    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    expect(screen.getByRole('dialog', { name: 'Notebooks' })).toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open Work actions' })).toHaveFocus())
  })

  it('ends a rename with Enter inside the sheet with focus on that row\'s actions button', async () => {
    renderWithIntl(<SheetHarness />)
    fireEvent.click(screen.getByRole('button', { name: 'Open Work actions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }))
    const field = screen.getByRole('textbox', { name: 'Rename Work' })
    await waitFor(() => expect(field).toHaveFocus())

    fireEvent.keyDown(field, { key: 'Enter' })

    expect(screen.getByRole('dialog', { name: 'Notebooks' })).toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open Work actions' })).toHaveFocus())
  })
})
