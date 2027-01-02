import { act, createEvent, fireEvent, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { useItemMenu, type ItemAction } from '../item-menu'

const haptic = vi.hoisted(() => vi.fn())
vi.mock('@/app/lib/haptics', () => ({ haptic }))

const back = vi.hoisted(() => ({ close: undefined as (() => unknown) | undefined }))
vi.mock('@/app/lib/use-android-overlay-back', () => ({
  useAndroidOverlayBack: (open: boolean, onClose: () => unknown) => { back.close = open ? onClose : undefined },
}))

const spies = { open: vi.fn(), edit: vi.fn(), remove: vi.fn(), move: vi.fn() }

function Row({ actions }: { actions: () => ItemAction[] }) {
  const { rowProps, menu } = useItemMenu('Milk', actions)
  return (
    <div>
      <div data-testid="row" {...rowProps}>
        <button type="button" onClick={spies.open}>Milk</button>
        <input aria-label="Title" />
      </div>
      {menu}
      <button type="button">After</button>
    </div>
  )
}

const ACTIONS = (): ItemAction[] => [
  { id: 'edit', onSelect: spies.edit },
  { id: 'move', choices: [{ id: 'b', name: 'Work', color: '#00f' }, { id: 'c', name: 'Family', color: '#0f0' }], onChoose: spies.move },
  { id: 'delete', onSelect: spies.remove },
]

const row = () => screen.getByTestId('row')
const opener = () => screen.getByRole('button', { name: 'Milk' })
const at = (x: number, y: number) => ({ touches: [{ clientX: x, clientY: y }] })
const names = () => screen.getAllByRole('menuitem').map((item) => item.textContent)
const noMenu = () => expect(screen.queryByRole('menu')).toBeNull()

/** A finger held on the row until the menu is up. */
function hold(x = 40, y = 60) {
  fireEvent.pointerDown(opener())
  fireEvent.touchStart(opener(), at(x, y))
  act(() => { vi.advanceTimersByTime(500) })
}

describe('the menu of a list row', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.clearAllMocks()
  })
  afterEach(() => vi.useRealTimers())

  const show = (actions = ACTIONS) => renderWithIntl(<Row actions={actions} />)

  it('opens on a long press with one vibration, in the order given', () => {
    show()
    fireEvent.touchStart(opener(), at(40, 60))
    act(() => { vi.advanceTimersByTime(499) })
    noMenu()
    act(() => { vi.advanceTimersByTime(1) })
    expect(screen.getByRole('menu', { name: 'Milk' })).toBeInTheDocument()
    expect(names()).toEqual(['Edit', 'Move', 'Delete'])
    expect(haptic.mock.calls).toEqual([['longPress']])
  })

  it('does not open the item when the finger lifts after a long press, and does on the next tap', () => {
    show()
    hold()
    fireEvent.touchEnd(opener())
    fireEvent.click(opener(), { detail: 1 })
    expect(spies.open).not.toHaveBeenCalled()
    expect(screen.getByRole('menu')).toBeInTheDocument()
    act(() => { back.close?.() })
    fireEvent.pointerDown(opener())
    fireEvent.click(opener(), { detail: 1 })
    expect(spies.open).toHaveBeenCalledTimes(1)
  })

  it('takes no choice from the finger that opened it, wherever it lifts', () => {
    show()
    hold()
    const edit = screen.getByRole('menuitem', { name: 'Edit' })
    fireEvent.click(edit, { detail: 1 })
    fireEvent.click(screen.getByTestId('item-menu-backdrop'), { detail: 1 })
    expect(spies.edit).not.toHaveBeenCalled()
    fireEvent.pointerDown(edit)
    fireEvent.click(edit, { detail: 1 })
    expect(spies.edit).toHaveBeenCalledTimes(1)
    noMenu()
  })

  it.each([
    ['the finger moves, as when scrolling', () => fireEvent.touchMove(opener(), at(40, 75))],
    ['the browser takes the touch for a scroll', () => fireEvent.touchCancel(opener())],
    ['the finger lifts early', () => fireEvent.touchEnd(opener())],
    ['a second finger lands', () => fireEvent.touchStart(opener(), { touches: [{ clientX: 1, clientY: 1 }, { clientX: 2, clientY: 2 }] })],
  ])('stays closed when %s', (_name, interrupt) => {
    show()
    fireEvent.touchStart(opener(), at(40, 60))
    act(() => { vi.advanceTimersByTime(200) })
    interrupt()
    act(() => { vi.advanceTimersByTime(1000) })
    noMenu()
    expect(haptic).not.toHaveBeenCalled()
  })

  it('holds still under a small movement', () => {
    show()
    fireEvent.touchStart(opener(), at(40, 60))
    fireEvent.touchMove(opener(), at(44, 64))
    act(() => { vi.advanceTimersByTime(500) })
    expect(screen.getByRole('menu')).toBeInTheDocument()
  })

  it('keeps the list from scrolling or pulling under the held finger', () => {
    show()
    hold()
    const pulled = vi.fn()
    row().addEventListener('touchmove', pulled)
    const move = createEvent.touchMove(opener(), at(40, 160))
    fireEvent(opener(), move)
    expect(move.defaultPrevented).toBe(true)
    expect(pulled).not.toHaveBeenCalled()
    fireEvent.touchEnd(opener())
    fireEvent.touchMove(opener(), at(40, 160))
    expect(pulled).toHaveBeenCalledTimes(1)
  })

  it('opens on a right click instead of the browser menu, without a vibration', () => {
    show()
    const event = createEvent.contextMenu(opener(), { clientX: 30, clientY: 50 })
    fireEvent(opener(), event)
    expect(event.defaultPrevented).toBe(true)
    expect(names()).toEqual(['Edit', 'Move', 'Delete'])
    expect(haptic).not.toHaveBeenCalled()
  })

  it('opens once when Android sends its context menu event for the same long press', () => {
    show()
    fireEvent.touchStart(opener(), at(40, 60))
    act(() => { vi.advanceTimersByTime(450) })
    fireEvent.contextMenu(opener())
    act(() => { vi.advanceTimersByTime(500) })
    expect(screen.getAllByRole('menu')).toHaveLength(1)
    expect(haptic).toHaveBeenCalledTimes(1)
  })

  it.each([{ key: 'ContextMenu' }, { key: 'F10', shiftKey: true }])('opens with $key and gives focus back on Escape', (key) => {
    show()
    opener().focus()
    fireEvent.keyDown(opener(), key)
    expect(screen.getByRole('menuitem', { name: 'Edit' })).toHaveFocus()
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    noMenu()
    expect(opener()).toHaveFocus()
  })

  it('moves with the arrow, Home and End keys and closes on Tab', () => {
    show()
    opener().focus()
    fireEvent.keyDown(opener(), { key: 'ContextMenu' })
    const press = (key: string) => fireEvent.keyDown(document.activeElement!, { key })
    press('ArrowDown')
    expect(document.activeElement).toHaveTextContent('Move')
    press('End')
    expect(document.activeElement).toHaveTextContent('Delete')
    press('ArrowDown')
    expect(document.activeElement).toHaveTextContent('Edit')
    press('ArrowUp')
    expect(document.activeElement).toHaveTextContent('Delete')
    press('Home')
    expect(document.activeElement).toHaveTextContent('Edit')
    press('Tab')
    noMenu()
  })

  it('leaves the browser its own menu in a text field, and where nothing is allowed', () => {
    const view = show()
    const field = createEvent.contextMenu(screen.getByLabelText('Title'))
    fireEvent(screen.getByLabelText('Title'), field)
    expect(field.defaultPrevented).toBe(false)
    noMenu()
    view.unmount()
    show(() => [])
    const event = createEvent.contextMenu(opener())
    fireEvent(opener(), event)
    expect(event.defaultPrevented).toBe(false)
    hold()
    noMenu()
    expect(haptic).not.toHaveBeenCalled()
    fireEvent.click(opener(), { detail: 1 })
    expect(spies.open).toHaveBeenCalledTimes(1)
  })

  it('shows the places to move to in the same menu and moves to the chosen one', () => {
    show()
    hold()
    const move = screen.getByRole('menuitem', { name: 'Move' })
    expect(move).toHaveAttribute('aria-haspopup', 'menu')
    fireEvent.click(move)
    expect(screen.getByRole('menu', { name: 'Move' })).toBeInTheDocument()
    expect(names()).toEqual(['Work', 'Family'])
    expect(screen.getByRole('menuitem', { name: 'Work' })).toHaveFocus()
    // Names are the user's own text: a browser's page translation must not send them.
    expect(screen.getByRole('menuitem', { name: 'Work' })).toHaveAttribute('translate', 'no')
    fireEvent.click(screen.getByRole('menuitem', { name: 'Family' }))
    expect(spies.move).toHaveBeenCalledWith('c')
    noMenu()
  })

  it('leaves Move out when there is nowhere to go', () => {
    show(() => ACTIONS().map((action) => (action.id === 'move' ? { ...action, choices: [] } : action)))
    hold()
    expect(names()).toEqual(['Edit', 'Delete'])
  })

  it('closes on Android Back, on a press outside and on a right click outside', () => {
    show()
    hold()
    act(() => { back.close?.() })
    noMenu()
    hold()
    const backdrop = screen.getByTestId('item-menu-backdrop')
    fireEvent.pointerDown(backdrop)
    fireEvent.click(backdrop, { detail: 1 })
    noMenu()
    hold()
    // Android can send its own event for the long press that opened the menu: that one closes nothing.
    fireEvent.contextMenu(screen.getByTestId('item-menu-backdrop'))
    expect(screen.getByRole('menu')).toBeInTheDocument()
    fireEvent.pointerDown(screen.getByTestId('item-menu-backdrop'))
    const event = createEvent.contextMenu(screen.getByTestId('item-menu-backdrop'))
    fireEvent(screen.getByTestId('item-menu-backdrop'), event)
    expect(event.defaultPrevented).toBe(true)
    noMenu()
  })

  it.each([
    ['below the row', 100, 144],
    ['above the row when there is no room below', 700, 496],
  ])('opens %s after a long press, so the name stays in view', (_name, top, expected) => {
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(200)
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(224)
    show()
    vi.spyOn(row(), 'getBoundingClientRect').mockReturnValue(new DOMRect(0, top, 390, 40))
    hold(1020, top + 20)
    expect(screen.getByRole('menu')).toHaveStyle({ top: `${expected}px`, left: `${window.innerWidth - 224 - 12}px` })
    vi.restoreAllMocks()
  })

  it('marks a favorite as checked, so its state is read out', () => {
    show(() => [{ id: 'favorite', checked: true, onSelect: spies.edit }, ...ACTIONS()])
    hold()
    expect(screen.getByRole('menuitemcheckbox', { name: 'Favorites', checked: true })).toBeInTheDocument()
  })

  it('ends a long press when the row goes away', () => {
    const view = show()
    fireEvent.touchStart(opener(), at(40, 60))
    view.unmount()
    act(() => { vi.advanceTimersByTime(1000) })
    noMenu()
    expect(haptic).not.toHaveBeenCalled()
  })
})
