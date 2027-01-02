import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HoverText } from '../hover-text'

const text = () => screen.queryByTestId('hover-text')?.textContent ?? null
const wait = (ms: number) => act(() => { vi.advanceTimersByTime(ms) })
const over = (element: Element, pointerType = 'mouse') => {
  const event = new MouseEvent('pointerover', { bubbles: true })
  Object.defineProperty(event, 'pointerType', { value: pointerType })
  act(() => { element.dispatchEvent(event) })
}
const tabTo = (element: HTMLElement) => {
  fireEvent.keyDown(document.body, { key: 'Tab' })
  act(() => element.focus())
  wait(0)
}

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

function show(children: React.ReactNode) {
  render(<>
    {/* Tailwind's own rules are not loaded here. */}
    <style>{'.sr-only{position:absolute;width:1px}.gone{display:none}'}</style>
    <HoverText />
    <p>Elsewhere</p>
    {children}
  </>)
  return screen.getByTestId('target')
}

describe('the hover text', () => {
  it('shows the name of a symbol button after a moment, and hides it when the pointer leaves', () => {
    const button = show(<button data-testid="target" aria-label="New notebook"><svg data-testid="symbol" /></button>)
    over(screen.getByTestId('symbol'))
    expect(text()).toBeNull()
    wait(400)
    expect(text()).toBe('New notebook')
    // The name stays the button's own: a screen reader must not read it twice.
    expect(screen.getByTestId('hover-text')).toHaveAttribute('aria-hidden', 'true')
    expect(button).not.toHaveAttribute('aria-describedby')
    over(screen.getByText('Elsewhere'))
    expect(text()).toBeNull()
  })

  it.each([
    ['visible words', <button key="a" data-testid="target" aria-label="New note">New note</button>],
    ['a title that says why it is off', <button key="a" data-testid="target" aria-label="New note" title="Offline"><svg /></button>],
    ['its own menu open', <button key="a" data-testid="target" aria-label="Actions" aria-haspopup="menu" aria-expanded><svg /></button>],
    ['an empty text of its own', <button key="a" data-testid="target" aria-label="Sync now" data-hover-text=""><svg /></button>],
  ])('stays away with %s', (_, button) => {
    over(show(button))
    wait(1000)
    expect(text()).toBeNull()
  })

  it.each([
    ['words that only a screen reader gets', <button key="a" data-testid="target"><svg /><span className="sr-only">Search</span></button>, 'Search'],
    ['a label with no room', <button key="a" data-testid="target" aria-label="New note"><svg /><span className="gone">New note</span></button>, 'New note'],
    ['a name from another element', <div key="a"><b id="n">Share</b><button data-testid="target" aria-labelledby="n"><svg /></button></div>, 'Share'],
    ['a text of its own beside visible words', <button key="a" data-testid="target" aria-label="Stop, 0:12" data-hover-text="Stop timer">0:12</button>, 'Stop timer'],
    ['a symbol that is not a button', <span key="a" data-testid="target" role="img" aria-label="End-to-end encrypted"><svg /></span>, 'End-to-end encrypted'],
  ])('shows with %s', (_, button, expected) => {
    over(show(button))
    wait(400)
    expect(text()).toBe(expected)
  })

  it('never shows for a touch', () => {
    const button = show(<button data-testid="target" aria-label="Close"><svg /></button>)
    over(button, 'touch')
    fireEvent.pointerDown(button)
    act(() => button.focus())
    wait(1000)
    expect(text()).toBeNull()
  })

  it('shows at once on keyboard focus, and Escape hides it', () => {
    const button = show(<button data-testid="target" aria-label="Close"><svg /></button>)
    tabTo(button)
    expect(text()).toBe('Close')
    fireEvent.keyDown(button, { key: 'Escape' })
    expect(text()).toBeNull()
  })

  it('stays away when a dialog, not the person, moves the focus', () => {
    const button = show(<button data-testid="target" aria-label="Close"><svg /></button>)
    fireEvent.keyDown(document.body, { key: 'Enter' })
    act(() => button.focus())
    wait(1000)
    expect(text()).toBeNull()
  })

  it('hides on a press until the pointer comes back', () => {
    const button = show(<button data-testid="target" aria-label="Actions"><svg data-testid="symbol" /></button>)
    over(button)
    wait(400)
    fireEvent.pointerDown(button)
    expect(text()).toBeNull()
    over(screen.getByTestId('symbol'))
    wait(1000)
    expect(text()).toBeNull()
    over(screen.getByText('Elsewhere'))
    over(button)
    wait(400)
    expect(text()).toBe('Actions')
  })

  it('stays with a focused button that scrolls, and hides while it is out of its list', () => {
    const button = show(<div data-testid="list"><button data-testid="target" aria-label="Close"><svg /></button><button aria-label="Under the mouse"><svg /></button></div>)
    const list = screen.getByTestId('list')
    const at = (top: number) => new DOMRect(0, top, 100, 20)
    vi.spyOn(list, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 100, 120))
    const rect = vi.spyOn(button, 'getBoundingClientRect').mockReturnValue(at(150))
    tabTo(button)
    rect.mockReturnValue(at(90))
    fireEvent.scroll(list)
    expect(text()).toBe('Close')
    expect(screen.getByTestId('hover-text')).toHaveStyle({ top: '116px' })
    expect(screen.getByTestId('hover-text')).not.toHaveStyle({ visibility: 'hidden' })
    // The same scroll brings something else under a resting mouse.
    fireEvent(document.body, new MouseEvent('pointermove', { bubbles: true }))
    over(screen.getByRole('button', { name: 'Under the mouse' }))
    wait(400)
    expect(text()).toBe('Close')
    rect.mockReturnValue(at(150))
    fireEvent.scroll(list)
    expect(screen.getByTestId('hover-text')).toHaveStyle({ visibility: 'hidden' })
    // That can happen before the text is there.
    rect.mockReturnValue(at(90))
    act(() => button.blur())
    fireEvent.keyDown(document.body, { key: 'Tab' })
    act(() => button.focus())
    over(screen.getByRole('button', { name: 'Under the mouse' }))
    wait(400)
    expect(text()).toBe('Close')
    // Under a mouse the list moves away below the pointer.
    fireEvent.keyDown(button, { key: 'Escape' })
    over(button)
    wait(400)
    fireEvent.scroll(list)
    expect(text()).toBeNull()
  })

  it('follows a changed name and goes with its button', () => {
    const page = (name?: string) => <><HoverText />{name && <button aria-label={name}><svg /></button>}</>
    const view = render(page('Hide Work'))
    over(screen.getByRole('button'))
    wait(400)
    view.rerender(page('Show Work'))
    wait(250)
    expect(text()).toBe('Show Work')
    view.rerender(page())
    wait(250)
    expect(text()).toBeNull()
  })
})
