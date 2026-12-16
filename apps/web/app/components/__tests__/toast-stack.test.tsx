import { readFileSync } from 'node:fs'
import path from 'node:path'
import { act, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import type { EnqueuedEntry } from '@/app/lib/offline-queue'
import { showErrorToast, useToastStore } from '@/app/stores/use-toast-store'

const queue = vi.hoisted(() => ({ listeners: new Set<(entry: EnqueuedEntry) => void>() }))
vi.mock('@/app/lib/offline-queue', () => ({
  onEnqueue: (listener: (entry: EnqueuedEntry) => void) => {
    queue.listeners.add(listener)
    return () => { queue.listeners.delete(listener) }
  },
}))
// The add button brings its event dialog along; only the button is looked at here.
vi.mock('@/app/(app)/calendar/components/EventDialog', () => ({ EventDialog: () => null }))
vi.mock('@/app/hooks/use-can-write', () => ({ useCanWrite: () => true }))
// Only the collection sheet's own layer is looked at, not the panel in it.
vi.mock('../NotebookListPanel', () => ({ NotebookListPanel: () => null }))
vi.mock('@/app/lib/use-android-overlay-back', () => ({ useAndroidOverlayBack: () => {} }))

import { FloatingAddButton } from '@/app/(app)/calendar/components/FloatingAddButton'
import { MobileCollectionSheet } from '../MobileCollectionSheet'
import { OfflineToast } from '../OfflineToast'
import { PageToast, ToastContainer } from '../Toast'

const SAVED = 'Saved offline, will sync when connected'
const enqueue = () => act(() => {
  for (const listener of queue.listeners) listener({ type: 'create', collectionType: 'tasks', itemUid: 'task-1' })
})
const stack = () => document.querySelector('[data-toast-stack]') as HTMLElement

function renderStack() {
  return renderWithIntl(
    <ToastContainer>
      <OfflineToast />
    </ToastContainer>,
  )
}

describe('toast stack', () => {
  afterEach(() => {
    useToastStore.setState({ toasts: [] })
    queue.listeners.clear()
  })

  it('keeps page actions in the stack only while their page is mounted', () => {
    renderStack()
    const page = renderWithIntl(<PageToast><button>Undo</button></PageToast>)
    expect(stack()).toContainElement(screen.getByRole('button', { name: 'Undo' }))
    page.unmount()
    expect(stack()).not.toHaveTextContent('Undo')
  })

  it('holds the offline toast above the other toasts, in one column', () => {
    renderStack()
    enqueue()
    act(() => showErrorToast('Server said no.'))

    const saved = screen.getByRole('status')
    expect(saved).toHaveTextContent(SAVED)
    expect(stack()).toContainElement(saved)
    expect(stack()).toContainElement(screen.getByRole('alert'))
    expect(stack()).toHaveClass('flex', 'flex-col')
    expect(saved.compareDocumentPosition(screen.getByRole('alert')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // Placed by the stack alone, or the two would cover each other again.
    expect(saved).not.toHaveClass('fixed')
    expect(saved).toHaveClass('self-center')
  })

  it('shows the offline toast when no other toast is up', () => {
    renderStack()
    enqueue()

    expect(stack()).toContainElement(screen.getByRole('status'))
  })

  it('sits above the bottom nav, and takes no clicks of its own', () => {
    renderStack()
    act(() => showErrorToast('Server said no.'))
    enqueue()

    // BottomNav publishes its height; 0 from md up, where this is the old bottom-4.
    expect(stack()).toHaveClass('fixed', 'inset-x-4', 'bottom-[calc(var(--bottom-nav-height,0px)+1rem)]', 'pointer-events-none')
    expect(screen.getByRole('alert')).toHaveClass('pointer-events-auto')
    expect(screen.getByRole('status')).toHaveClass('pointer-events-auto')
    // The store's toasts keep the right edge, and the full width on the narrowest screens.
    expect(screen.getByRole('alert').parentElement).toHaveClass('self-end', 'max-sm:self-stretch')
  })

  it('stays over the collection sheet, which reaches the body after it', () => {
    renderStack()
    renderWithIntl(<MobileCollectionSheet type="notes" open onClose={() => {}} />)
    act(() => showErrorToast('Server said no.'))

    const layer = (element: Element) => Number(/(?:^| )z-\[(\d+)\]/.exec(element.className)![1])
    expect(layer(stack())).toBeGreaterThan(layer(screen.getByRole('dialog')))
  })

  it("goes above the calendar's add button below md", () => {
    renderWithIntl(<FloatingAddButton />)
    // jsdom evaluates neither the media query nor the layout: the rule and what it rests on are pinned.
    const button = screen.getByRole('button', { name: 'New event' })
    expect(button).toHaveAttribute('data-floating-add')
    expect(button).toHaveClass('fixed', 'bottom-[max(5rem,calc(var(--bottom-nav-height,0px)+1rem))]', 'h-14', 'md:hidden')
    const css = readFileSync(path.resolve(__dirname, '../../globals.css'), 'utf8')
    expect(css).toContain([
      '@media not all and (min-width: 768px) {',
      '  body:has([data-floating-add]) [data-toast-stack] {',
      '    bottom: max(9rem, calc(var(--bottom-nav-height, 0px) + 5rem));',
    ].join('\n'))
  })
})
