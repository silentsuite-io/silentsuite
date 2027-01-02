'use client'

import {
  useCallback, useEffect, useLayoutEffect, useRef, useState,
  type KeyboardEvent, type MouseEvent, type TouchEvent,
} from 'react'
import { createPortal } from 'react-dom'
import { Check, ChevronRight, Folder, Pencil, Star, Trash2, Undo2 } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { haptic } from '@/app/lib/haptics'
import { useAndroidOverlayBack } from '@/app/lib/use-android-overlay-back'

/** Where a menu opens: its top left at `x`/`y`, or its bottom at `above` when there is no room below. */
interface Place { row: HTMLElement; x: number; y: number; above: number }

/** One thing a row's menu does. What is not allowed for the item is left out, never shown turned off. */
export interface ItemAction {
  id: 'edit' | 'done' | 'reopen' | 'favorite' | 'move' | 'delete'
  /** An on/off action, with its state now. */
  checked?: boolean
  onSelect?: () => void
  /** The places to choose from, shown in the same menu. An action with an empty list is left out. */
  choices?: Array<{ id: string; name: string; color: string }>
  onChoose?: (id: string) => void
}

const ICONS = { edit: Pencil, done: Check, reopen: Undo2, favorite: Star, move: Folder, delete: Trash2 }

/** As long as the calendar's long press, and as much finger movement. */
const LONG_PRESS_MS = 500
const MOVE_TOLERANCE = 10
/** Space kept between the menu and the edge of the screen. */
const EDGE = 12
const GAP = 4

/**
 * For the element that carries `rowProps`. Without it a long press on an iPhone selects the text. Fields
 * keep their selection: Safari takes no typing in a field it may not select in.
 */
export const ITEM_MENU_ROW = '[-webkit-touch-callout:none] [@media(pointer:coarse)]:select-none [&_input]:select-text data-[menu-open]:bg-emerald-500/10'

const EDITABLE = 'input, textarea, select, [contenteditable="true"]'

/**
 * The one menu of a row in the notes, tasks and contacts lists: a long press on a touch screen, a
 * right click, the Menu key or Shift+F10. `actions` is asked when the menu opens and while it is open,
 * so a long list does no work for it.
 */
export function useItemMenu(label: string, actions: () => ItemAction[]) {
  const [menu, setMenu] = useState<Place | null>(null)
  const press = useRef<{ timer: ReturnType<typeof setTimeout>; x: number; y: number } | null>(null)
  // The finger that opened the menu still lifts over the row, and iOS sends a click for that.
  const swallowClick = useRef(false)
  const releaseHold = useRef<(() => void) | undefined>(undefined)

  const endPress = useCallback(() => {
    if (press.current) clearTimeout(press.current.timer)
    press.current = null
  }, [])
  useEffect(() => () => {
    endPress()
    releaseHold.current?.()
  }, [endPress])

  const open = (place: Place): boolean => {
    if (usable(actions()).length === 0) return false
    setMenu(place)
    return true
  }
  // Beside the row, not over it, so the finger and the menu leave its name in view.
  const openBeside = (row: HTMLElement, x: number): boolean => {
    const box = row.getBoundingClientRect()
    return open({ row, x, y: box.bottom + GAP, above: box.top - GAP })
  }
  const openFromTouch = (row: HTMLElement, x: number): boolean => {
    endPress()
    if (!openBeside(row, x)) return false
    swallowClick.current = true
    haptic('longPress')
    releaseHold.current?.()
    releaseHold.current = holdTouch()
    return true
  }

  const rowProps = {
    'data-menu-open': menu ? '' : undefined,
    onPointerDownCapture: () => { swallowClick.current = false },
    onClickCapture: (event: MouseEvent<HTMLElement>) => {
      // A keyboard press (detail 0) is never the lifted finger.
      if (!swallowClick.current || event.detail === 0) return
      swallowClick.current = false
      event.preventDefault()
      event.stopPropagation()
    },
    onTouchStart: (event: TouchEvent<HTMLElement>) => {
      endPress()
      const touch = event.touches[0]
      if (event.touches.length !== 1 || !touch || (event.target as Element).closest(EDITABLE)) return
      const row = event.currentTarget
      const { clientX: x, clientY: y } = touch
      press.current = { x, y, timer: setTimeout(() => openFromTouch(row, x), LONG_PRESS_MS) }
    },
    onTouchMove: (event: TouchEvent<HTMLElement>) => {
      const touch = event.touches[0]
      if (press.current && touch && Math.hypot(touch.clientX - press.current.x, touch.clientY - press.current.y) > MOVE_TOLERANCE) endPress()
    },
    onTouchEnd: endPress,
    onTouchCancel: endPress,
    onContextMenu: (event: MouseEvent<HTMLElement>) => {
      if ((event.target as Element).closest(EDITABLE)) return
      // Android sends this for a long press too, before or after the timer above.
      const touch = press.current
      const opened = menu !== null
        || (touch ? openFromTouch(event.currentTarget, touch.x)
          : open({ row: event.currentTarget, x: event.clientX, y: event.clientY, above: event.clientY }))
      if (opened) event.preventDefault()
    },
    onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
      if (event.key !== 'ContextMenu' && !(event.key === 'F10' && event.shiftKey)) return
      if ((event.target as Element).closest(EDITABLE)) return
      if (!openBeside(event.currentTarget, event.currentTarget.getBoundingClientRect().left + EDGE)) return
      event.preventDefault()
      event.stopPropagation()
    },
  }

  return {
    rowProps,
    menu: menu && <ItemMenu label={label} actions={usable(actions())} at={menu} onClose={() => setMenu(null)} />,
  }
}

function usable(actions: ItemAction[]): ItemAction[] {
  return actions.filter((action) => !action.choices || action.choices.length > 0)
}

/** Until the finger that opened the menu lifts, its movement neither scrolls the list nor pulls to refresh. */
function holdTouch(): () => void {
  const stop = (event: Event) => {
    if (event.cancelable) event.preventDefault()
    event.stopPropagation()
  }
  const release = () => {
    document.removeEventListener('touchmove', stop, true)
    document.removeEventListener('touchend', release, true)
    document.removeEventListener('touchcancel', release, true)
  }
  document.addEventListener('touchmove', stop, { capture: true, passive: false })
  document.addEventListener('touchend', release, true)
  document.addEventListener('touchcancel', release, true)
  return release
}

const ITEM_CLASS = 'flex w-full items-center gap-3 px-3 py-2 text-left text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[rgb(var(--focus-ring))] max-md:min-h-[44px] [@media(pointer:coarse)]:min-h-[44px]'
const TONE = 'text-[rgb(var(--foreground))] hover:bg-[rgb(var(--surface))] focus-visible:bg-[rgb(var(--surface))]'
const DANGER = 'text-red-500 hover:bg-red-500/10 focus-visible:bg-red-500/10 dark:text-red-400'

function ItemMenu({ label, actions, at, onClose }: {
  label: string
  actions: ItemAction[]
  at: Place
  onClose: () => void
}) {
  const labels = {
    edit: useTranslations('CollectionDetails')('edit'),
    done: useTranslations('TasksPage')('markComplete'),
    reopen: useTranslations('TasksPage')('markIncomplete'),
    favorite: useTranslations('ContactsWorkspace')('favorites'),
    move: useTranslations('Notes')('moveNote'),
    delete: useTranslations('SharedChrome')('delete'),
  }
  const [choosing, setChoosing] = useState(false)
  const choice = choosing ? actions.find((action) => action.choices) : undefined
  const menuRef = useRef<HTMLDivElement>(null)
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null)
  // A press that began before the menu was here (the finger that opened it) chooses and closes nothing.
  const pressed = useRef(false)
  const stray = (event: MouseEvent) => event.detail !== 0 && !pressed.current

  useAndroidOverlayBack(true, onClose)

  // Focus goes back to where it was in the row before anything a choice opens takes it, so a dialog
  // returns it there when it closes.
  const opener = useRef<HTMLElement | null>(null)
  useLayoutEffect(() => {
    const active = document.activeElement
    opener.current = active instanceof HTMLElement && at.row.contains(active) ? active
      : at.row.matches('button') ? at.row : at.row.querySelector<HTMLElement>('button:not([disabled])')
  }, [at.row])
  const close = (run?: () => void) => {
    opener.current?.focus({ preventScroll: true })
    onClose()
    run?.()
  }

  const items = () => Array.from(menuRef.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]') ?? [])
  useLayoutEffect(() => {
    const place = () => {
      const menu = menuRef.current
      if (!menu) return
      const { offsetWidth: width, offsetHeight: height } = menu
      const { innerWidth, innerHeight } = window
      setPosition({
        left: Math.max(EDGE, Math.min(at.x, innerWidth - width - EDGE)),
        top: Math.max(EDGE, at.y + height + EDGE <= innerHeight ? at.y : Math.min(at.above, innerHeight - EDGE) - height),
      })
    }
    place()
    window.addEventListener('resize', place)
    return () => window.removeEventListener('resize', place)
  }, [at, choosing, actions.length])

  // On opening, on the second step, and when the focused item went away while the menu was open.
  useEffect(() => {
    if (!menuRef.current?.contains(document.activeElement)) items()[0]?.focus({ preventScroll: true })
  })
  // What was allowed when the menu opened no longer is (the collection turned read-only).
  const empty = actions.length === 0
  useEffect(() => {
    if (empty) onClose()
  }, [empty, onClose])

  const onKeyDown = (event: KeyboardEvent) => {
    event.stopPropagation()
    const all = items()
    const index = all.indexOf(document.activeElement as HTMLElement)
    if (event.key === 'ArrowDown') all[(index + 1) % all.length]?.focus()
    else if (event.key === 'ArrowUp') all[(index - 1 + all.length) % all.length]?.focus()
    else if (event.key === 'Home') all[0]?.focus()
    else if (event.key === 'End') all[all.length - 1]?.focus()
    else if (event.key === 'Escape' || event.key === 'Tab') close()
    // A held Enter must not run on into the next step.
    else if (event.key !== 'Enter' || !event.repeat) return
    event.preventDefault()
  }

  if (empty) return null
  return createPortal(
    <div
      className="fixed inset-0 z-[100]"
      onPointerDownCapture={() => { pressed.current = true }}
      onKeyDown={onKeyDown}
      onContextMenu={(event) => {
        event.preventDefault()
        if (pressed.current) close()
      }}
    >
      <div data-testid="item-menu-backdrop" className="absolute inset-0" onClick={(event) => { if (!stray(event)) close() }} />
      <div
        ref={menuRef}
        role="menu"
        aria-label={choice ? labels[choice.id] : label}
        // The label and the places are the user's own text: keep them out of a browser's page translation.
        translate="no"
        style={position ?? { left: 0, top: 0, visibility: 'hidden' }}
        className="absolute max-h-[calc(100dvh-1.5rem)] w-56 max-w-[calc(100vw-1.5rem)] select-none overflow-y-auto rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--background))] py-1 shadow-lg [-webkit-touch-callout:none]"
      >
        {choice ? choice.choices!.map((place) => (
          <button
            key={place.id}
            type="button"
            role="menuitem"
            tabIndex={-1}
            translate="no"
            onClick={(event) => { if (!stray(event)) close(() => choice.onChoose?.(place.id)) }}
            className={`${ITEM_CLASS} ${TONE}`}
          >
            <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ backgroundColor: place.color }} aria-hidden="true" />
            <span className="min-w-0 truncate">{place.name}</span>
          </button>
        )) : actions.map((action) => {
          const Icon = ICONS[action.id]
          const toggles = action.checked !== undefined
          return (
            <button
              key={action.id}
              type="button"
              role={toggles ? 'menuitemcheckbox' : 'menuitem'}
              aria-checked={toggles ? action.checked : undefined}
              aria-haspopup={action.choices ? 'menu' : undefined}
              tabIndex={-1}
              onClick={(event) => {
                if (stray(event)) return
                if (action.choices) setChoosing(true)
                else close(action.onSelect)
              }}
              className={`${ITEM_CLASS} ${action.id === 'delete' ? DANGER : TONE}`}
            >
              <Icon className={`h-4 w-4 shrink-0 ${action.checked ? 'fill-current' : ''}`} aria-hidden="true" />
              <span className="min-w-0 flex-1">{labels[action.id]}</span>
              {action.choices && <ChevronRight className="h-4 w-4 shrink-0 text-[rgb(var(--muted))]" aria-hidden="true" />}
            </button>
          )
        })}
      </div>
    </div>,
    document.body,
  )
}
