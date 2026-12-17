import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { NextIntlClientProvider } from 'next-intl'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { getMessagesForLocale } from '@/i18n/messages'
import { CollectionListItem } from '../CollectionListItem'

// Class checks record the intended mobile hit area. They are not measured geometry.

function expectMobileSquare(element: HTMLElement) {
  expect(element.className).toContain('max-md:min-h-[44px]')
  expect(element.className).toContain('max-md:min-w-[44px]')
  expect(element.className).not.toMatch(/(^|\s)min-h-\[44px\](\s|$)/)
}

function renderItem(onDelete = vi.fn(), isAdmin?: boolean, onColorChange = vi.fn()) {
  renderWithIntl(
    <CollectionListItem
      name="Personal"
      color="#f59e0b"
      visible
      isDefault={false}
      canDelete
      isAdmin={isAdmin}
      itemLabel="notebook"
      defaultLabel="Default notebook"
      deleteLabel="Delete notebook"
      onToggleVisibility={vi.fn()}
      onRename={vi.fn()}
      onSetDefault={vi.fn()}
      onColorChange={onColorChange}
      onDelete={onDelete}
    />,
  )
  return onDelete
}

describe('CollectionListItem mobile targets', () => {
  it('uses mobile-only 44px classes on the toggle, actions button, and menu items', () => {
    renderItem()
    expectMobileSquare(screen.getByRole('button', { name: 'Hide Personal' }))
    const actions = screen.getByRole('button', { name: 'Open Personal actions' })
    expectMobileSquare(actions)
    expect(actions.parentElement?.className).toContain('w-10')
    expect(actions.parentElement?.className).toContain('max-md:w-auto')

    fireEvent.click(actions)
    for (const name of ['Rename', 'Set as default', 'Change color', 'Delete notebook']) {
      const item = screen.getByRole('menuitem', { name })
      expect(item.className).toContain('max-md:min-h-[44px]')
      expect(item.className).not.toMatch(/(^|\s)min-h-\[44px\](\s|$)/)
    }
  })

  it('focuses the actions button before calling onDelete', () => {
    const onDelete = renderItem()
    const actions = screen.getByRole('button', { name: 'Open Personal actions' })
    fireEvent.click(actions)
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete notebook' }))
    expect(onDelete).toHaveBeenCalledTimes(1)
    expect(document.activeElement).toBe(actions)
  })

  it('disables Delete and says why when the user is not an admin of a shared collection', () => {
    const onDelete = renderItem(vi.fn(), false)
    fireEvent.click(screen.getByRole('button', { name: 'Open Personal actions' }))
    const del = screen.getByRole('menuitem', { name: 'Delete notebook' })
    expect(del).toBeDisabled()
    expect(screen.getByText('Only an admin of this shared notebook can delete it.')).toBeInTheDocument()
    fireEvent.click(del)
    expect(onDelete).not.toHaveBeenCalled()
  })

  it('uses the collection kind for the delete hints, so translations can follow its grammar', () => {
    render(
      <CollectionListItem
        name="Einkauf"
        color="#f59e0b"
        visible
        isDefault={false}
        canDelete={false}
        itemLabel="Aufgabenliste"
        kind="tasks"
        defaultLabel="Standard-Aufgabenliste"
        deleteLabel="Aufgabenliste löschen"
        onToggleVisibility={vi.fn()}
        onRename={vi.fn()}
        onSetDefault={vi.fn()}
        onColorChange={vi.fn()}
        onDelete={vi.fn()}
      />,
      {
        wrapper: ({ children }) => (
          <NextIntlClientProvider locale="de" messages={getMessagesForLocale('de')}>{children}</NextIntlClientProvider>
        ),
      },
    )
    fireEvent.click(screen.getByRole('button', { name: 'Aktionen für Einkauf öffnen' }))
    expect(screen.getByText('Erstelle vor dem Löschen eine weitere Aufgabenliste.')).toBeInTheDocument()
  })
})

describe('CollectionListItem keyboard focus', () => {
  const FOCUS_OUTLINE = 'focus-visible:outline-[rgb(var(--focus-ring))]'

  it('is one Tab stop per action: the swatch toggles, so the name button is out of the Tab order', () => {
    renderItem()
    expect(screen.getByRole('button', { name: 'Hide Personal' })).not.toHaveAttribute('tabindex')
    // The name button repeats the swatch's action; a pointer click on it still toggles.
    const name = screen.getByText('Personal').closest('button')!
    expect(name).toHaveAttribute('tabindex', '-1')

    fireEvent.click(screen.getByRole('button', { name: 'Open Personal actions' }))
    expect(screen.getByLabelText('Change Personal color')).toHaveAttribute('tabindex', '-1')
  })

  it('closes the menu when focus moves to an element outside the row', () => {
    renderWithIntl(
      <>
        <CollectionListItem
          name="Personal"
          color="#f59e0b"
          visible
          isDefault={false}
          canDelete
          itemLabel="notebook"
          defaultLabel="Default notebook"
          deleteLabel="Delete notebook"
          onToggleVisibility={vi.fn()}
          onRename={vi.fn()}
          onSetDefault={vi.fn()}
          onColorChange={vi.fn()}
          onDelete={vi.fn()}
        />
        <button type="button">Outside</button>
      </>,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Open Personal actions' }))
    const rename = screen.getByRole('menuitem', { name: 'Rename' })
    // Moving within the row keeps the menu open.
    fireEvent.blur(rename, { relatedTarget: screen.getByRole('menuitem', { name: 'Set as default' }) })
    expect(screen.getByRole('menu')).toBeInTheDocument()

    fireEvent.blur(rename, { relatedTarget: screen.getByRole('button', { name: 'Outside' }) })
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  it('keeps the menu open when the window loses focus, so a color choice still arrives', () => {
    const onColorChange = vi.fn()
    renderItem(vi.fn(), undefined, onColorChange)
    fireEvent.click(screen.getByRole('button', { name: 'Open Personal actions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Change color' }))
    // The native color dialog takes focus away from the page: a blur with no new focus.
    fireEvent.blur(screen.getByRole('menuitem', { name: 'Change color' }), { relatedTarget: null })
    expect(screen.getByRole('menu')).toBeInTheDocument()

    fireEvent.change(screen.getByLabelText('Change Personal color'), { target: { value: '#ff0000' } })
    expect(onColorChange).toHaveBeenCalledWith('#ff0000')
  })

  it('scrolls the whole menu into view when it opens, for lists that scroll', async () => {
    const scrolled: Array<[Element, unknown]> = []
    // jsdom has no scrollIntoView; define it for this test only.
    Element.prototype.scrollIntoView = function (this: Element, options?: unknown) { scrolled.push([this, options]) }
    onTestFinished(() => { delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView })
    renderItem()
    fireEvent.click(screen.getByRole('button', { name: 'Open Personal actions' }))
    await waitFor(() => expect(screen.getByRole('menuitem', { name: 'Rename' })).toHaveFocus())
    expect(scrolled).toEqual([[screen.getByRole('menu'), { block: 'nearest' }]])
  })

  it('adds no extra classes to the rename field unless the caller passes some', () => {
    renderItem()
    fireEvent.click(screen.getByRole('button', { name: 'Open Personal actions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }))
    const input = screen.getByLabelText('Rename Personal')
    expect(input.className).toContain('text-xs')
    expect(input.className).not.toContain('text-base')
    expect(input.className).not.toContain('undefined')
    expect(input.className).not.toMatch(/\s$/)
  })

  it('draws focus in the focus-ring color on the row controls and every menu item', () => {
    renderItem()
    expect(screen.getByRole('button', { name: 'Hide Personal' }).className).toContain('focus:ring-[rgb(var(--focus-ring))]')
    const actions = screen.getByRole('button', { name: 'Open Personal actions' })
    expect(actions.className).toContain('focus:ring-[rgb(var(--focus-ring))]')

    fireEvent.click(actions)
    for (const name of ['Rename', 'Set as default', 'Change color', 'Delete notebook']) {
      const item = screen.getByRole('menuitem', { name })
      expect(item.className).toContain(FOCUS_OUTLINE)
      expect(item.className).toContain('focus-visible:-outline-offset-2')
      expect(item.className).not.toMatch(/(^|\s)focus:outline-none(\s|$)/)
    }

    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }))
    const input = screen.getByLabelText('Rename Personal')
    expect(input.className).toContain('focus:ring-[rgb(var(--focus-ring))]')
  })
})

describe('CollectionListItem new item button', () => {
  function renderWith(newItem?: { label: string; disabled: boolean; onClick: () => void } | null) {
    return renderWithIntl(
      <CollectionListItem
        name="Personal"
        color="#f59e0b"
        visible
        isDefault={false}
        canDelete
        itemLabel="notebook"
        defaultLabel="Default notebook"
        deleteLabel="Delete notebook"
        newItem={newItem}
        onToggleVisibility={vi.fn()}
        onRename={vi.fn()}
        onSetDefault={vi.fn()}
        onColorChange={vi.fn()}
        onDelete={vi.fn()}
      />,
    )
  }
  const actions = () => screen.getByRole('button', { name: 'Open Personal actions' })

  // Calendar, Contacts and Tasks pass nothing: their rows must stay as they were.
  it('leaves a row without it as it was', () => {
    renderWith()
    expect(screen.getAllByRole('button')).toHaveLength(3)
    expect(actions().parentElement).toHaveClass('w-10')
    expect(actions().parentElement).not.toHaveClass('w-14')
    expect(actions().previousElementSibling).toBeNull()
  })

  it('keeps the room, and adds no button, on a row that cannot take a new item', () => {
    renderWith(null)
    expect(screen.getAllByRole('button')).toHaveLength(3)
    expect(actions().parentElement).toHaveClass('w-14')
  })

  it('sits before the actions button with a 44px phone target and a token-colored focus ring', () => {
    const onClick = vi.fn()
    renderWith({ label: 'New note in Personal', disabled: false, onClick })
    const add = screen.getByRole('button', { name: 'New note in Personal' })

    expect(actions().previousElementSibling).toBe(add)
    expectMobileSquare(add)
    expect(add.className).toContain('focus:ring-[rgb(var(--focus-ring))]')
    fireEvent.click(add)
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('closes an open actions menu', () => {
    renderWith({ label: 'New note in Personal', disabled: false, onClick: vi.fn() })
    fireEvent.click(actions())
    expect(screen.getByRole('menu')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'New note in Personal' }))
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  it('does nothing while turned off', () => {
    const onClick = vi.fn()
    renderWith({ label: 'New note in Personal', disabled: true, onClick })
    const add = screen.getByRole('button', { name: 'New note in Personal' })
    expect(add).toBeDisabled()
    fireEvent.click(add)
    expect(onClick).not.toHaveBeenCalled()
  })
})

describe('CollectionListItem with a selection', () => {
  function renderRow({ selected = false, visible = true, isDefault = false } = {}) {
    const onSelect = vi.fn()
    const onToggleVisibility = vi.fn()
    renderWithIntl(
      <CollectionListItem
        name="Personal"
        color="#f59e0b"
        visible={visible}
        isDefault={isDefault}
        canDelete
        itemLabel="notebook"
        defaultLabel="Default notebook"
        deleteLabel="Delete notebook"
        selection={{
          selected,
          onSelect,
          addLabel: 'Add to selection',
          removeLabel: 'Remove from selection',
          hideLabel: 'Hide notebook',
          showLabel: 'Show notebook',
        }}
        onToggleVisibility={onToggleVisibility}
        onRename={vi.fn()}
        onSetDefault={vi.fn()}
        onColorChange={vi.fn()}
        onDelete={vi.fn()}
      />,
    )
    const name = screen.getByRole('button', { name: 'Personal' })
    return { name, onSelect, onToggleVisibility }
  }

  it('selects on a click of the name, adding with Ctrl or Cmd, and never hides', () => {
    const { name, onSelect, onToggleVisibility } = renderRow()
    fireEvent.click(name)
    expect(onSelect).toHaveBeenLastCalledWith(false)
    fireEvent.click(name, { ctrlKey: true })
    expect(onSelect).toHaveBeenLastCalledWith(true)
    fireEvent.click(name, { metaKey: true })
    expect(onSelect).toHaveBeenLastCalledWith(true)
    expect(onSelect).toHaveBeenCalledTimes(3)
    expect(onToggleVisibility).not.toHaveBeenCalled()
  })

  // A double-click on a name would otherwise select it and clear it again.
  it('ignores the second click of a double-click on a plain choice, and takes a keyboard press', () => {
    const { name, onSelect } = renderRow()
    fireEvent.click(name, { detail: 1 })
    fireEvent.click(name, { detail: 2 })
    expect(onSelect.mock.calls).toEqual([[false]])
    fireEvent.click(name, { detail: 0 })
    expect(onSelect.mock.calls).toEqual([[false], [false]])
  })

  it('does not take a tap that follows a tap on another row for a double-click', () => {
    // Touch screens count taps close together, whichever row they land on.
    const { name, onSelect } = renderRow()
    fireEvent.click(name, { detail: 2 })
    expect(onSelect.mock.calls).toEqual([[false]])
  })

  it('does not repeat a plain Enter while the key is held', () => {
    const { name, onSelect } = renderRow()
    // The first press is left to the button, which clicks; the repeats are canceled.
    expect(fireEvent.keyDown(name, { key: 'Enter' })).toBe(true)
    expect(fireEvent.keyDown(name, { key: 'Enter', repeat: true })).toBe(false)
    expect(onSelect).not.toHaveBeenCalled()
  })

  // main's contrast test no longer allows amber-500 on the selection tint, so every row's star darkens.
  it('draws the default star dark enough on the selection tint, with or without a selection', () => {
    renderRow({ selected: true, isDefault: true })
    expect(screen.getByLabelText('Default notebook')).toHaveClass('text-amber-800', 'dark:text-amber-400')
    cleanup()
    renderWithIntl(
      <CollectionListItem
        name="Personal"
        color="#f59e0b"
        visible
        isDefault
        canDelete
        itemLabel="calendar"
        defaultLabel="Default calendar"
        deleteLabel="Delete calendar"
        onToggleVisibility={vi.fn()}
        onRename={vi.fn()}
        onSetDefault={vi.fn()}
        onColorChange={vi.fn()}
        onDelete={vi.fn()}
      />,
    )
    expect(screen.getByLabelText('Default calendar')).toHaveClass('text-amber-800', 'dark:text-amber-400')
  })

  it('adds with Ctrl or Cmd and Enter, once, and leaves a plain Enter to the button', () => {
    const { name, onSelect } = renderRow()
    // false: the default action, the click a browser makes of Enter, is canceled.
    expect(fireEvent.keyDown(name, { key: 'Enter', ctrlKey: true })).toBe(false)
    expect(fireEvent.keyDown(name, { key: 'Enter', metaKey: true })).toBe(false)
    expect(onSelect.mock.calls).toEqual([[true], [true]])
    expect(fireEvent.keyDown(name, { key: 'Enter' })).toBe(true)
    // A held key must not add and remove over and over.
    fireEvent.keyDown(name, { key: 'Enter', ctrlKey: true, repeat: true })
    expect(onSelect).toHaveBeenCalledTimes(2)
  })

  it('makes the name the Tab stop, with its pressed state, and takes the square out of it', () => {
    const { name, onToggleVisibility } = renderRow()
    expect(name).not.toHaveAttribute('tabindex')
    expect(name).toHaveAttribute('aria-pressed', 'false')
    const square = screen.getByRole('button', { name: 'Hide Personal' })
    expect(square).toHaveAttribute('tabindex', '-1')
    fireEvent.click(square)
    expect(onToggleVisibility).toHaveBeenCalledTimes(1)
  })

  it('marks the selected row by more than color, with a 44px name on phones', () => {
    const { name } = renderRow({ selected: true })
    expect(name).toHaveAttribute('aria-pressed', 'true')
    const row = name.closest('.relative') as HTMLElement
    expect(row.className).toContain('bg-[rgb(var(--primary))]/10')
    expect(row.className).toContain('border-l-[3px]')
    // --primary is under 3:1 on a light page. The text color of the accent is not.
    expect(row.className).toContain('border-[rgb(var(--primary-text))]')
    const text = screen.getByText('Personal')
    expect(text.className).toContain('text-[rgb(var(--primary-text))]')
    expect(text.className).toContain('font-medium')
    expect(name.className).toContain('max-md:min-h-[44px]')
  })

  it('offers adding or removing, and hiding or showing, in the menu', () => {
    const { onSelect, onToggleVisibility } = renderRow()
    const actions = screen.getByRole('button', { name: 'Open Personal actions' })
    fireEvent.click(actions)
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
      'Rename', 'Add to selection', 'Hide notebook', 'Set as default', 'Change color', 'Delete notebook',
    ])
    fireEvent.click(screen.getByRole('menuitem', { name: 'Add to selection' }))
    expect(onSelect).toHaveBeenCalledWith(true)
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(actions).toHaveFocus()

    fireEvent.click(actions)
    fireEvent.click(screen.getByRole('menuitem', { name: 'Hide notebook' }))
    expect(onToggleVisibility).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(actions).toHaveFocus()
  })

  it('says on the name, the Tab stop, that a hidden collection is hidden', () => {
    const shown = renderRow()
    expect(shown.name).not.toHaveAccessibleDescription()
    cleanup()
    const hidden = renderRow({ visible: false })
    expect(hidden.name).toHaveAccessibleDescription('Show Personal')
  })

  it('names the menu items for a selected and a hidden notebook', () => {
    renderRow({ selected: true, visible: false })
    fireEvent.click(screen.getByRole('button', { name: 'Open Personal actions' }))
    expect(screen.getByRole('menuitem', { name: 'Remove from selection' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'Show notebook' })).toBeInTheDocument()
  })

  it('leaves a row without it exactly as it was', () => {
    const onToggleVisibility = vi.fn()
    renderWithIntl(
      <CollectionListItem
        name="Personal"
        color="#f59e0b"
        visible
        isDefault={false}
        canDelete
        itemLabel="calendar"
        defaultLabel="Default calendar"
        deleteLabel="Delete calendar"
        onToggleVisibility={onToggleVisibility}
        onRename={vi.fn()}
        onSetDefault={vi.fn()}
        onColorChange={vi.fn()}
        onDelete={vi.fn()}
      />,
    )
    const name = screen.getByRole('button', { name: 'Personal' })
    expect(name).toHaveAttribute('tabindex', '-1')
    expect(name).not.toHaveAttribute('aria-pressed')
    expect(name.className).not.toContain('max-md:min-h-[44px]')
    fireEvent.click(name, { ctrlKey: true })
    expect(onToggleVisibility).toHaveBeenCalledTimes(1)
    expect(fireEvent.keyDown(name, { key: 'Enter', ctrlKey: true })).toBe(true)
    expect(screen.getByRole('button', { name: 'Hide Personal' })).not.toHaveAttribute('tabindex')
    expect(screen.getByRole('button', { name: 'Hide Personal' })).not.toHaveAttribute('id')
    expect(name).not.toHaveAttribute('aria-describedby')
    const row = name.closest('.relative') as HTMLElement
    expect(row.className).not.toContain('border-l')
    fireEvent.click(screen.getByRole('button', { name: 'Open Personal actions' }))
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
      'Rename', 'Set as default', 'Change color', 'Delete calendar',
    ])
  })
})

