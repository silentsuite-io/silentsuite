'use client'

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

// One hover text for the whole app. A button that shows only a symbol gets its accessible name here,
// so a name is all it needs. It listens on the document: nothing has to be wrapped, and long lists
// do no extra work.
//
// `data-hover-text` on an element replaces the name, and shows even beside visible words.
// `data-hover-side="right"` on an ancestor puts the text beside the button (the narrow sidebar).
// A `title` stays the browser's own: it says why a button is off, where no pointer events arrive.
const HOVERED = 'button, a[href], summary, [role="button"], [role="img"][aria-label], svg[aria-label], label[data-hover-text], [data-hover-text]'
const DELAY_MS = 400
/** Going on to the next button shows its text at once. */
const WARM_MS = 300
const GAP = 6
const EDGE = 8
const MOVES_FOCUS = new Set(['Tab', 'ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Home', 'End'])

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
  const own = element.getAttribute('data-hover-text')
  if (own !== null) return own
  // Its own open menu says more, and sits where the text would.
  if (element.getAttribute('aria-haspopup') && element.getAttribute('aria-expanded') === 'true') return ''
  if (showsWords(element)) return ''
  const labelledBy = element.getAttribute('aria-labelledby')?.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? '').join(' ')
  return (labelledBy || element.getAttribute('aria-label') || element.textContent || '').trim()
}

type Shown = { element: Element; text: string }

export function HoverText() {
  const [shown, setShown] = useState<Shown | null>(null)
  const bubble = useRef<HTMLDivElement>(null)
  const [place, setPlace] = useState<{ left: number; top: number } | null>(null)

  useEffect(() => {
    let over: Element | null = null
    let timer: ReturnType<typeof setTimeout> | undefined
    let visible = false
    let hiddenAt = -Infinity
    let focusMoves = false

    const hide = () => {
      clearTimeout(timer)
      if (visible) hiddenAt = Date.now()
      visible = false
      setShown(null)
    }
    const show = (element: Element, delay: number) => {
      hide()
      timer = setTimeout(() => {
        const text = element.isConnected ? hoverText(element) : ''
        if (!text) return
        visible = true
        setShown({ element, text })
      }, delay)
    }
    const closest = (target: EventTarget | null) => target instanceof Element ? target.closest(HOVERED) : null

    const onOver = (event: PointerEvent) => {
      if (event.pointerType === 'touch') return
      const element = closest(event.target)
      if (element === over) return
      over = element
      if (!element) return hide()
      show(element, visible || Date.now() - hiddenAt < WARM_MS ? 0 : DELAY_MS)
    }
    const onOut = (event: PointerEvent) => {
      if (event.relatedTarget) return
      over = null
      hide()
    }
    // A press has its own answer on the screen. The text comes back once the pointer left the button.
    const onDown = () => {
      focusMoves = false
      hide()
    }
    const onKey = (event: KeyboardEvent) => {
      focusMoves = MOVES_FOCUS.has(event.key)
      if (!['Shift', 'Control', 'Alt', 'Meta'].includes(event.key)) hide()
    }
    const onFocus = (event: FocusEvent) => {
      const element = closest(event.target)
      // Only for focus the person moved with the keyboard, not for a dialog that focuses its first button.
      if (focusMoves && element === event.target && element) show(element, 0)
    }
    const listen = { capture: true, passive: true }
    document.addEventListener('pointerover', onOver, listen)
    document.addEventListener('pointerout', onOut, listen)
    document.addEventListener('pointerdown', onDown, listen)
    document.addEventListener('keydown', onKey, listen)
    document.addEventListener('focusin', onFocus, listen)
    document.addEventListener('focusout', hide, listen)
    document.addEventListener('scroll', hide, listen)
    window.addEventListener('blur', hide)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('pointerover', onOver, listen)
      document.removeEventListener('pointerout', onOut, listen)
      document.removeEventListener('pointerdown', onDown, listen)
      document.removeEventListener('keydown', onKey, listen)
      document.removeEventListener('focusin', onFocus, listen)
      document.removeEventListener('focusout', hide, listen)
      document.removeEventListener('scroll', hide, listen)
      window.removeEventListener('blur', hide)
    }
  }, [])

  // The button can change or go away under a resting pointer, as when a list finishes loading.
  useEffect(() => {
    if (!shown) return
    const check = setInterval(() => {
      const text = shown.element.isConnected ? hoverText(shown.element) : ''
      if (text !== shown.text) setShown(text ? { element: shown.element, text } : null)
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
      style={place ?? { left: 0, top: 0, visibility: 'hidden' }}
      className={`${HOVER_TEXT_STYLE} fixed z-[1000] max-w-[min(18rem,calc(100vw-1rem))] print:hidden`}
    >
      {shown.text}
    </div>,
    document.body,
  )
}

export const HOVER_TEXT_STYLE = 'pointer-events-none w-max rounded-md bg-[rgb(var(--foreground))] px-2 py-1 text-[11px] font-medium leading-4 text-[rgb(var(--background))] shadow-lg [overflow-wrap:anywhere]'
