import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import messages from '../../../messages/en.json'

// The notice reads counts and times only; the store's reads and deletes are stubbed.
const kept = vi.hoisted(() => ({
  deleteKeptChangesNow: vi.fn(async () => 1),
  refreshKeptChanges: vi.fn(async () => {}),
}))
vi.mock('@/app/lib/kept-changes', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/app/lib/kept-changes')>()
  return { ...real, deleteKeptChangesNow: kept.deleteKeptChangesNow, refreshKeptChanges: kept.refreshKeptChanges }
})

import { useKeptChangesStore } from '@/app/lib/kept-changes'
import { KeptChangesNotice } from '../KeptChangesNotice'

function mountNotice(container?: HTMLElement) {
  return render(
    <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
      <KeptChangesNotice />
    </NextIntlClientProvider>,
    container ? { container } : undefined,
  )
}

// The notice as it stands once its wait is over.
function renderNotice(container?: HTMLElement) {
  const view = mountNotice(container)
  act(() => { vi.advanceTimersByTime(1000) })
  return view
}

// The provider above stands for the server's zone; the notice uses this browser's zone, which the tests set.
// Removing TZ does not bring the host zone back, so it is set back by name.
const hostZone = process.env.TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone

describe('sign-in page notice for kept changes (#1267)', () => {
  beforeEach(() => {
    process.env.TZ = 'UTC'
    // The notice waits for a frame, which passes at once here, then for a second of fake time.
    vi.useFakeTimers()
    vi.stubGlobal('requestAnimationFrame', (run: FrameRequestCallback) => { run(0); return 0 })
    kept.deleteKeptChangesNow.mockReset().mockResolvedValue(1)
    kept.refreshKeptChanges.mockReset().mockResolvedValue(undefined)
    useKeptChangesStore.setState({ summary: null, unreadable: null, notKept: null })
  })
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    vi.useRealTimers()
    process.env.TZ = hostZone
  })

  it('shows nothing when no change is kept', () => {
    const { container } = renderNotice()
    expect(container.textContent).toBe('')
    // Nothing but the live region, which waits empty for the notice.
    expect(container.querySelectorAll(':not([aria-live])')).toHaveLength(0)
    expect(kept.refreshKeptChanges).toHaveBeenCalledTimes(1)
  })

  // A screen reader reads what changes inside a live region it already has, not a region that
  // arrives with its text.
  it('has an empty polite live region before there is anything to say, and fills that same one', () => {
    renderNotice()
    const region = screen.getByTestId('kept-changes-live')
    expect(region).toHaveAttribute('aria-live', 'polite')
    expect(region).toBeEmptyDOMElement()

    act(() => { useKeptChangesStore.setState({ summary: { count: 1, keptUntil: Date.UTC(2027, 0, 6, 12), ids: ['kept-1'] } }) })

    expect(screen.getByTestId('kept-changes-live')).toBe(region)
    expect(region).toHaveTextContent(messages.KeptChanges.title)
  })

  it('adds a notice known at the first render after its live region, not with it', () => {
    useKeptChangesStore.setState({ summary: { count: 1, keptUntil: Date.UTC(2027, 0, 6, 12), ids: ['kept-1'] } })
    const container = document.body.appendChild(document.createElement('div'))
    const observer = new MutationObserver(() => {})
    observer.observe(container, { childList: true, subtree: true })

    renderNotice(container)

    const notice = screen.getByTestId('kept-changes-notice')
    const added = observer.takeRecords().find((record) => Array.from(record.addedNodes).includes(notice))
    observer.disconnect()
    expect((added?.target as Element | undefined)?.closest('[aria-live="polite"]') ?? null).not.toBeNull()
  })

  // Added two frames after mount, the notice was cut off on a reload with NVDA, which then announced
  // the focused email field. A hidden tab runs no frames, so its second starts once it is shown.
  it('adds the notice a second after the first frame', () => {
    const frames: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (run: FrameRequestCallback) => frames.push(run))
    useKeptChangesStore.setState({ summary: { count: 1, keptUntil: Date.UTC(2027, 0, 6, 12), ids: ['kept-1'] } })
    mountNotice()
    const region = screen.getByTestId('kept-changes-live')

    act(() => { vi.advanceTimersByTime(60_000) })
    expect(region).toBeEmptyDOMElement()

    act(() => { frames.shift()!(0) })
    act(() => { vi.advanceTimersByTime(999) })
    expect(region).toBeEmptyDOMElement()

    act(() => { vi.advanceTimersByTime(1) })
    expect(region).toHaveTextContent(messages.KeptChanges.title)
  })

  // The email field below must not move when the notice goes in a second after the page.
  it('keeps the place of a notice known at the first render, unseen and unread, until it goes in', () => {
    useKeptChangesStore.setState({ summary: { count: 1, keptUntil: Date.UTC(2027, 0, 6, 12), ids: ['kept-1'] } })
    mountNotice()
    const region = screen.getByTestId('kept-changes-live')
    const place = screen.getByTestId('kept-changes-place')
    expect(place).toHaveClass('invisible')
    expect(place).toHaveAttribute('aria-hidden', 'true')
    expect(place).toHaveAttribute('inert')
    expect(place).toHaveTextContent(messages.KeptChanges.title)
    expect(place.compareDocumentPosition(region) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(screen.queryByRole('button')).toBeNull()
    expect(region).toBeEmptyDOMElement()

    act(() => { vi.advanceTimersByTime(1000) })

    expect(screen.queryByTestId('kept-changes-place')).toBeNull()
    expect(region).toContainElement(screen.getByTestId('kept-changes-notice'))
    expect(screen.getByRole('button', { name: 'Delete now' })).toBeInTheDocument()
  })

  // A store read that ends after the wait has no place kept for it: the notice goes in when it arrives.
  it('adds a notice that arrives after the wait at once, with no place kept for it', () => {
    renderNotice()
    expect(screen.queryByTestId('kept-changes-place')).toBeNull()

    act(() => { useKeptChangesStore.setState({ summary: { count: 1, keptUntil: Date.UTC(2027, 0, 6, 12), ids: ['kept-1'] } }) })

    expect(screen.queryByTestId('kept-changes-place')).toBeNull()
    expect(screen.getByTestId('kept-changes-live')).toContainElement(screen.getByTestId('kept-changes-notice'))
  })

  it('changes nothing in the notice when the same kept changes are read again', () => {
    const summary = { count: 1, keptUntil: Date.UTC(2027, 0, 6, 12), ids: ['kept-1'] }
    useKeptChangesStore.setState({ summary })
    const { container } = renderNotice()
    expect(screen.getByTestId('kept-changes-notice')).toBeInTheDocument()
    const observer = new MutationObserver(() => {})
    observer.observe(container, { childList: true, characterData: true, subtree: true })

    act(() => { useKeptChangesStore.setState({ summary: { ...summary, ids: [...summary.ids] } }) })

    expect(observer.takeRecords()).toEqual([])
    observer.disconnect()
  })

  it('says when the session end could not keep note text, even with no change kept', () => {
    useKeptChangesStore.setState({ notKept: 'note-text' })
    renderNotice()
    expect(screen.getByRole('alert')).toHaveTextContent(messages.KeptChanges.noteTextNotKept)
    expect(screen.queryByTestId('kept-changes-notice')).toBeNull()
  })

  it('says when the session end deleted changes it could not keep', () => {
    useKeptChangesStore.setState({ notKept: 'changes', summary: { count: 1, keptUntil: Date.UTC(2027, 0, 6, 12), ids: ['kept-1'] } })
    renderNotice()
    expect(screen.getByRole('alert')).toHaveTextContent(messages.KeptChanges.changesNotKept)
    expect(screen.getByTestId('kept-changes-notice')).toBeInTheDocument()
  })

  it('says how many changes are kept, until when they can be sent, when they are deleted, and how to send them', () => {
    useKeptChangesStore.setState({ summary: { count: 2, keptUntil: Date.UTC(2027, 0, 6, 12), ids: ['kept-1', 'kept-2'] } })
    renderNotice()

    expect(screen.getByText('Changes kept on this device')).toBeInTheDocument()
    // The date and time are when sending stops for the earliest kept, not a deletion date: each is deleted
    // 30 days after it was kept, at the next start, and changes kept later stay longer.
    expect(screen.getByText('Your session ended before 2 changes reached the server. They are kept on this device, encrypted with your account key, and can be sent until January 6, 2027 at 12:00 PM. 30 days after it was kept, each is deleted the next time SilentSuite opens here.')).toBeInTheDocument()
    expect(screen.getByText('Sign in to the same account to send them. Signing in to another account, or signing up, deletes them.')).toBeInTheDocument()
  })

  it('says how many notes have text another tab stored after the session ended, what it is encrypted with and when it is deleted, and counts it in Delete now', async () => {
    useKeptChangesStore.setState({ summary: { count: 2, keptUntil: Date.UTC(2027, 0, 6, 12), ids: ['kept-1', 'kept-2', 'text-1'], storedAfterEnd: { count: 1, keptUntil: Date.UTC(2027, 0, 8, 12) } } })
    renderNotice()

    expect(screen.getByText(/Your session ended before 2 changes reached the server\./)).toBeInTheDocument()
    expect(screen.getByText('Another tab stored the unsaved text of 1 note after the session ended. It is encrypted with a key this browser keeps, not with your account key, so this browser can decrypt it. It is deleted the first time SilentSuite opens here after January 8, 2027 at 12:00 PM.')).toBeInTheDocument()
    expect(screen.getByText('Sign in to the same account to send them. Signing in to another account, or signing up, deletes them.')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Delete now' }))
    expect(screen.getByText("Delete 3 kept changes? They haven't reached the server and can't be recovered.")).toBeInTheDocument()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Delete' })) })
    expect(kept.deleteKeptChangesNow).toHaveBeenCalledWith(['kept-1', 'kept-2', 'text-1'])
  })

  it('shows only that text when nothing else is kept', () => {
    useKeptChangesStore.setState({ summary: { count: 0, keptUntil: Date.UTC(2027, 0, 8, 12), ids: ['text-1', 'text-2'], storedAfterEnd: { count: 2, keptUntil: Date.UTC(2027, 0, 8, 12) } } })
    renderNotice()

    expect(screen.queryByText(/Your session ended before/)).toBeNull()
    expect(screen.getByText('Another tab stored the unsaved text of 2 notes after the session ended. It is encrypted with a key this browser keeps, not with your account key, so this browser can decrypt it. Each text is deleted the first time SilentSuite opens here 30 days after it was first stored, the first after January 8, 2027 at 12:00 PM.')).toBeInTheDocument()
    expect(screen.getByText('Sign in to the same account to send them. Signing in to another account, or signing up, deletes them.')).toBeInTheDocument()
  })

  it("shows until when they can be sent in this browser's time zone, not the server's", () => {
    process.env.TZ = 'Europe/Berlin'
    useKeptChangesStore.setState({ summary: { count: 2, keptUntil: Date.UTC(2027, 0, 6, 12), ids: ['kept-1', 'kept-2'] } })
    renderNotice()

    expect(screen.getByText(/can be sent until January 6, 2027 at 1:00 PM\./)).toBeInTheDocument()
  })

  it('Delete now asks once, then deletes the kept changes it counted', async () => {
    useKeptChangesStore.setState({ summary: { count: 1, keptUntil: Date.UTC(2027, 0, 6, 12), ids: ['kept-1'] } })
    renderNotice()

    fireEvent.click(screen.getByRole('button', { name: 'Delete now' }))
    expect(kept.deleteKeptChangesNow).not.toHaveBeenCalled()
    expect(screen.getByText("Delete 1 kept change? It hasn't reached the server and can't be recovered.")).toBeInTheDocument()

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Delete' })) })
    expect(kept.deleteKeptChangesNow).toHaveBeenCalledTimes(1)
    expect(kept.deleteKeptChangesNow).toHaveBeenCalledWith(['kept-1'])
  })

  it('Cancel deletes nothing', () => {
    useKeptChangesStore.setState({ summary: { count: 1, keptUntil: Date.UTC(2027, 0, 6, 12), ids: ['kept-1'] } })
    renderNotice()

    fireEvent.click(screen.getByRole('button', { name: 'Delete now' }))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    expect(kept.deleteKeptChangesNow).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Delete now' })).toBeInTheDocument()
  })

  it('Delete now hands the focus to Cancel, and Cancel hands it back', () => {
    useKeptChangesStore.setState({ summary: { count: 1, keptUntil: Date.UTC(2027, 0, 6, 12), ids: ['kept-1'] } })
    renderNotice()
    screen.getByRole('button', { name: 'Delete now' }).focus()

    fireEvent.click(screen.getByRole('button', { name: 'Delete now' }))
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus()

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.getByRole('button', { name: 'Delete now' })).toHaveFocus()
  })

  it('after Delete, the focus goes to the message that they were deleted', async () => {
    useKeptChangesStore.setState({ summary: { count: 1, keptUntil: Date.UTC(2027, 0, 6, 12), ids: ['kept-1'] } })
    kept.deleteKeptChangesNow.mockImplementation(async () => { useKeptChangesStore.setState({ summary: null }); return 1 })
    renderNotice()
    fireEvent.click(screen.getByRole('button', { name: 'Delete now' }))

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Delete' })) })

    expect(screen.queryByTestId('kept-changes-notice')).toBeNull()
    expect(screen.getByTestId('kept-changes-deleted')).toHaveTextContent(messages.KeptChanges.deleted)
    expect(screen.getByTestId('kept-changes-deleted')).toHaveFocus()
  })

  it('says nothing was deleted when a sign-in in another tab returned the kept changes first', async () => {
    useKeptChangesStore.setState({ summary: { count: 1, keptUntil: Date.UTC(2027, 0, 6, 12), ids: ['kept-1'] } })
    // That return took them to be sent: none was left to delete.
    kept.deleteKeptChangesNow.mockImplementation(async () => { useKeptChangesStore.setState({ summary: null }); return 0 })
    renderNotice()
    fireEvent.click(screen.getByRole('button', { name: 'Delete now' }))

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Delete' })) })

    // It says so, and takes the focus Delete had.
    expect(screen.queryByTestId('kept-changes-notice')).toBeNull()
    expect(screen.getByTestId('kept-changes-deleted')).toHaveTextContent(messages.KeptChanges.nothingDeleted)
    expect(screen.getByTestId('kept-changes-deleted')).toHaveFocus()
  })

  it('after Delete, a change kept meanwhile stays in the notice', async () => {
    useKeptChangesStore.setState({ summary: { count: 1, keptUntil: Date.UTC(2027, 0, 6, 12), ids: ['kept-1'] } })
    // A session end in another tab kept one more while this one asked: only the counted one goes.
    kept.refreshKeptChanges.mockResolvedValueOnce(undefined).mockImplementation(async () => {
      useKeptChangesStore.setState({ summary: { count: 1, keptUntil: Date.UTC(2027, 0, 7, 12), ids: ['kept-2'] } })
    })
    renderNotice()
    fireEvent.click(screen.getByRole('button', { name: 'Delete now' }))

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Delete' })) })

    expect(kept.deleteKeptChangesNow).toHaveBeenCalledWith(['kept-1'])
    expect(screen.getByTestId('kept-changes-deleted')).toHaveTextContent(messages.KeptChanges.deleted)
    expect(screen.getByTestId('kept-changes-notice')).toHaveTextContent('can be sent until January 7, 2027')
  })

  it('when Delete fails, the focus goes back to Delete', async () => {
    useKeptChangesStore.setState({ summary: { count: 1, keptUntil: Date.UTC(2027, 0, 6, 12), ids: ['kept-1'] } })
    kept.deleteKeptChangesNow.mockRejectedValue(new Error('synthetic storage failure'))
    renderNotice()
    fireEvent.click(screen.getByRole('button', { name: 'Delete now' }))

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Delete' })) })

    expect(screen.getByText(messages.KeptChanges.deleteFailed)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Delete' })).toHaveFocus()
  })
})
