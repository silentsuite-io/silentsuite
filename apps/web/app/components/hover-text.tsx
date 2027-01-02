'use client'

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

// One hover text for the whole app. A button that shows only a symbol gets its accessible name here,
// so a name is all it needs. It listens on the document: nothing has to be wrapped, and long lists
// do no extra work.
//
// `data-hover-text` on an element replaces the name, and shows even beside visible words.
// `data-tap-text` beside it shows that text to a tap as well: for a status a phone has no other place for.
// `data-hover-side="right"` on an ancestor puts the text beside the button (the narrow sidebar).
// A `title` stays the browser's own: it says why a button is off, where no pointer events arrive.
const HOVERED = 'button, a[href], summary, [role="button"], [role="img"][aria-label], svg[aria-label], label[data-hover-text], [data-hover-text]'
const DELAY_MS = 400
/** Going on to the next button shows its text at once. */
const WARM_MS = 300
const GAP = 6
const EDGE = 8
const MOVES_FOCUS = new Set(['Tab', 'ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Home', 'End'])

const changingTexts = new WeakMap<Element, () => string>()

/** A ref for an element with `data-hover-text` whose text changes while it shows, such as a time. */
export function useHoverText(text: () => string) {
  const latest = useRef(text)
  useLayoutEffect(() => { latest.current = text })
  return useCallback((element: Element | null) => {
    if (element) changingTexts.set(element, () => latest.current())
  }, [])
}

function isHidden(node: Element) {
  const { display, position, width } = getComputedStyle(node)
  return display === 'none' || (position === 'absolute' && width === '1px')
}

/** Whether the element shows words of its own. Some labels only show when there is room. */
function showsWords(element: Element) {
  const texts = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
  while (texts.nextNode()) {
    if (!/[\p{L}\p{N}]/u.test(texts.currentNode.nodeValue ?? '')) continue
    let node = texts.currentNode.parentElement
    while (node && node !== element && !isHidden(node)) node = node.parentElement
    if (!node || node === element) return true
  }
  return false
}

function hoverText(element: Element) {
  if (element.hasAttribute('title')) return ''
  const own = changingTexts.get(element)?.() ?? element.getAttribute('data-hover-text')
  if (own !== null) return own
  // Its own open menu says more, and sits where the text would.
  if (element.getAttribute('aria-haspopup') && element.getAttribute('aria-expanded') === 'true') return ''
  if (showsWords(element)) return ''
  const labelledBy = element.getAttribute('aria-labelledby')?.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? '').join(' ')
  return (labelledBy || element.getAttribute('aria-label') || element.textContent || '').trim()
}

/** `focused`: shown for the keyboard, so it stays as long as the focus. `away`: scrolled out of its list. */
type Shown = { element: Element; text: string; focused: boolean; away?: boolean }

export function HoverText() {
  const [shown, setShown] = useState<Shown | null>(null)
  const bubble = useRef<HTMLDivElement>(null)
  const last = useRef({ visible: false, focused: false, hiddenAt: -Infinity })
  const [place, setPlace] = useState<{ left: number; top: number } | null>(null)

  useEffect(() => {
    let over: Element | null = null
    let timer: ReturnType<typeof setTimeout> | undefined
    let forFocus = false
    let focusMoves = false
    let mouse = ''

    const hide = () => {
      clearTimeout(timer)
      setShown(null)
    }
    const show = (element: Element, delay: number, focused = false) => {
      hide()
      forFocus = focused
      timer = setTimeout(() => {
        const text = element.isConnected ? hoverText(element) : ''
        if (!text) return
        setShown({ element, text, focused })
      }, delay)
    }
    const closest = (target: EventTarget | null) => target instanceof Element ? target.closest(HOVERED) : null

    const position = (event: PointerEvent) => `${event.screenX} ${event.screenY}`
    const onMove = (event: PointerEvent) => { mouse = position(event) }
    const onOver = (event: PointerEvent) => {
      if (event.pointerType === 'touch' || event.buttons) return
      // The list scrolled under a resting mouse: the keyboard's text stays.
      if (last.current.focused && position(event) === mouse) return
      const element = closest(event.target)
      if (element === over) return
      over = element
      if (!element) return hide()
      show(element, last.current.visible || Date.now() - last.current.hiddenAt < WARM_MS ? 0 : DELAY_MS)
    }
    const onOut = (event: PointerEvent) => {
      if (event.pointerType === 'touch' || event.relatedTarget) return
      over = null
      hide()
    }
    // A press has its own answer on the screen. The text comes back once the pointer left the button.
    const onDown = (event: PointerEvent) => {
      focusMoves = false
      hide()
      const status = event.pointerType === 'touch' && event.target instanceof Element && event.target.closest('[data-tap-text]')
      if (status) show(status, 0)
    }
    const onKey = (event: KeyboardEvent) => {
      focusMoves = MOVES_FOCUS.has(event.key)
      if (!['Shift', 'Control', 'Alt', 'Meta'].includes(event.key)) hide()
    }
    const onFocus = (event: FocusEvent) => {
      const element = closest(event.target)
      // Only for focus the person moved with the keyboard, not for a dialog that focuses its first button.
      if (focusMoves && element && (element === event.target || element.matches('label'))) show(element, 0, true)
    }
    const onBlur = () => setShown((now) => now?.focused ? null : now)
    // Moving the focus can itself scroll its button into view.
    const onScroll = (event: Event) => {
      if (!forFocus) return hide()
      setShown((now) => {
        const list = event.target
        if (!now || !(list instanceof Node) || !list.contains(now.element)) return now
        const at = now.element.getBoundingClientRect()
        const { top, bottom, left, right } = list instanceof Element ? list.getBoundingClientRect() : new DOMRect(0, 0, innerWidth, innerHeight)
        return { ...now, away: at.bottom <= top || at.top >= bottom || at.right <= left || at.left >= right }
      })
    }
    const listen = { capture: true, passive: true }
    document.addEventListener('pointermove', onMove, listen)
    document.addEventListener('pointerover', onOver, listen)
    document.addEventListener('pointerout', onOut, listen)
    document.addEventListener('pointerdown', onDown, listen)
    document.addEventListener('keydown', onKey, listen)
    document.addEventListener('focusin', onFocus, listen)
    document.addEventListener('focusout', onBlur, listen)
    document.addEventListener('scroll', onScroll, listen)
    window.addEventListener('blur', hide)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('pointermove', onMove, listen)
      document.removeEventListener('pointerover', onOver, listen)
      document.removeEventListener('pointerout', onOut, listen)
      document.removeEventListener('pointerdown', onDown, listen)
      document.removeEventListener('keydown', onKey, listen)
      document.removeEventListener('focusin', onFocus, listen)
      document.removeEventListener('focusout', onBlur, listen)
      document.removeEventListener('scroll', onScroll, listen)
      window.removeEventListener('blur', hide)
    }
  }, [])

  useEffect(() => {
    if (!shown) return
    const state = last.current
    Object.assign(state, { visible: true, focused: shown.focused })
    return () => { Object.assign(state, { visible: false, focused: false, hiddenAt: Date.now() }) }
  }, [shown])

  // The button can change or go away under a resting pointer, as when a list finishes loading.
  useEffect(() => {
    if (!shown) return
    const check = setInterval(() => {
      // Chromium takes the focus from a button that is turned off, and says nothing.
      const gone = !shown.element.isConnected || (shown.focused && shown.element.matches(':disabled'))
      const text = gone ? '' : hoverText(shown.element)
      if (text !== shown.text) setShown(text ? { ...shown, text } : null)
    }, 250)
    return () => clearInterval(check)
  }, [shown])

  useLayoutEffect(() => {
    if (!shown || !bubble.current) return setPlace(null)
    const at = shown.element.getBoundingClientRect()
    const { offsetWidth: width, offsetHeight: height } = bubble.current
    const within = (value: number, size: number, room: number) => Math.max(EDGE, Math.min(value, room - size - EDGE))
    if (shown.element.closest('[data-hover-side="right"]')) {
      return setPlace({ left: at.right + GAP, top: within(at.top + (at.height - height) / 2, height, window.innerHeight) })
    }
    const below = at.bottom + GAP
    setPlace({
      left: within(at.left + (at.width - width) / 2, width, window.innerWidth),
      top: below + height + EDGE <= window.innerHeight ? below : Math.max(EDGE, at.top - GAP - height),
    })
  }, [shown])

  if (!shown) return null
  return createPortal(
    <div
      ref={bubble}
      data-testid="hover-text"
      // The button already has this name for screen readers. Names of notebooks and lists stay out of page translation.
      aria-hidden="true"
      translate="no"
      style={{ left: 0, top: 0, ...place, visibility: place && !shown.away ? undefined : 'hidden' }}
      className="pointer-events-none fixed z-[1000] w-max max-w-[min(18rem,calc(100vw-1rem))] whitespace-pre-line rounded-md bg-[rgb(var(--foreground))] px-2 py-1 text-[11px] font-medium leading-4 text-[rgb(var(--background))] shadow-lg [overflow-wrap:anywhere] print:hidden"
    >
      {shown.text}
    </div>,
    document.body,
  )
}
