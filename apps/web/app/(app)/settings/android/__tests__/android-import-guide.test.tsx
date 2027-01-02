import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { getMessagesForLocale } from '@/i18n/messages'
import type { AndroidSettingsClient, AndroidSettingsResult } from '@/app/lib/android-settings-channel'
import { AndroidImportGuide, CollectionImport } from '../android-import-guide'

const replace = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace }) }))

const id = 'a525d941-3a65-45df-9298-6285e807c280'
const page = {
  id, free: true, phoneOnly: 0, more: false, targets: ['Personal'],
  sources: ['Work', 'Family'].map(label => ({ label, checked: true })),
} satisfies AndroidSettingsResult<'reviewGuide'>
const running = { state: 'running', id, done: 1, total: 5 }
const finished = { state: 'finished', id, total: 5, added: 2, updated: 1, failed: 1, ambiguous: true }
const idle = { state: 'idle' }
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))

function mount(autoStart = true) {
  const request = vi.fn()
  const client: AndroidSettingsClient = { request, close: vi.fn() }
  render(
    <NextIntlClientProvider locale="en" messages={getMessagesForLocale('en')}>
      <AndroidImportGuide client={client} autoStart={autoStart} />
    </NextIntlClientProvider>,
  )
  return request
}

afterEach(() => {
  cleanup()
  replace.mockClear()
  vi.useRealTimers()
})

describe('Android import guide', () => {
  it('keeps the plain navigation actions outside the source and step cards', () => {
    mount()
    const dialog = screen.getByRole('dialog')
    for (const label of ['From an account on this phone', 'From a file']) {
      expect(screen.getByRole('button', { name: label }).querySelector('svg[aria-hidden]')).toBeTruthy()
    }
    click('From a file')
    expect(dialog.querySelectorAll('section button')).toHaveLength(5)
    click('Your Android apps')
    const back = screen.getByRole('button', { name: 'Back to steps' })
    expect(back.closest('section')).toBeNull()
    expect(back.previousElementSibling).toBe(dialog.querySelector('section'))
    expect(back.nextElementSibling).toBe(screen.getByRole('button', { name: 'Not now' }))
    expect(back.parentElement?.lastElementChild).toBe(back.nextElementSibling)
    fireEvent.click(back)
    expect(screen.getByText('From a file')).toBeVisible()
  })

  it('ends in the app after signup and offers Done once a step is ticked', () => {
    mount()
    click('From an account on this phone')
    expect(screen.queryByRole('button', { name: 'Done' })).toBeNull()
    click('Your Android apps')
    click('Mark as done')
    expect(screen.queryByRole('button', { name: 'Not now' })).toBeNull()
    expect(replace).not.toHaveBeenCalled()
    click('Done')
    expect(replace).toHaveBeenCalledExactlyOnceWith('/calendar/')
  })

  it('stays in Settings when it was opened there', () => {
    mount(false)
    click('Get started')
    click('Not now')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(replace).not.toHaveBeenCalled()
  })

  it.each([
    ['Import tasks · ICS / Todoist CSV', 'tasks'],
    ['Import calendars · ICS', 'calendar'],
    ['Import contacts · VCF', 'contacts'],
  ])('offers %s in the system picker after choosing a destination', async (name, type) => {
    const request = mount().mockResolvedValueOnce(idle).mockResolvedValueOnce({ ...page, sources: [] })
      .mockResolvedValueOnce({ state: 'cancelled' }).mockResolvedValueOnce({ ...page, sources: [] })
    expect(screen.getByRole('dialog', { name: 'Bring your data' })).toBeVisible()
    click('From a file')
    expect(request).not.toHaveBeenCalled()
    click(name)
    fireEvent.click(await screen.findByText('Personal'))
    expect(request).toHaveBeenLastCalledWith({ operation: 'startGuide', args: { type, file: true, id, sources: 'file', target: 0 } })
    await screen.findByText('Personal')
    expect(request).toHaveBeenCalledTimes(4)
    request.mockResolvedValueOnce(idle)
    click('Not now')
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('explains how to install a task provider before picking a file', async () => {
    mount().mockResolvedValueOnce(idle).mockResolvedValueOnce({ reason: 'taskApp' })
    click('From a file')
    click('Import tasks · ICS / Todoist CSV')
    await screen.findByText(/Install Tasks.org/)
    expect(screen.getByRole('link')).toHaveAttribute('href', '/settings/android#system-sync')
    click('Back to steps')
    click('Back')
    expect(screen.getByText('From a file')).toBeVisible()
  })

  it('asks only for the selected permission after a tap and rechecks on return', async () => {
    const request = mount().mockResolvedValueOnce(idle).mockResolvedValueOnce({ reason: 'permission' })
      .mockResolvedValueOnce(null).mockResolvedValueOnce(idle).mockResolvedValueOnce(page)
    click('From an account on this phone')
    click('Import contacts')
    await screen.findByText('Review permissions')
    expect(request).toHaveBeenCalledTimes(2)
    await act(async () => { click('Review permissions') })
    expect(request).toHaveBeenLastCalledWith({ operation: 'openIntegrationPermissions', args: { type: 'contacts' } })
    fireEvent.focus(window)
    await screen.findByText('Work')
  })

  it('goes on by itself when the first sync ends', async () => {
    vi.useFakeTimers()
    const request = mount().mockResolvedValueOnce(idle).mockResolvedValueOnce({ reason: 'sync' })
      .mockResolvedValueOnce(idle).mockResolvedValueOnce({ reason: 'sync' })
      .mockResolvedValueOnce(idle).mockResolvedValueOnce(page)
    click('From an account on this phone')
    click('Import calendars')
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(screen.getByText('Waiting for sync…')).toBeVisible()
    await act(async () => { await vi.advanceTimersByTimeAsync(3000) })
    expect(screen.getByText('Waiting for sync…')).toBeVisible()
    await act(async () => { await vi.advanceTimersByTimeAsync(3000) })
    expect(screen.getByText('Work')).toBeVisible()
    await act(async () => { await vi.advanceTimersByTimeAsync(9000) })
    expect(request).toHaveBeenCalledTimes(6)
  })

  it('dismisses the file result when leaving a failed import', async () => {
    const request = mount().mockResolvedValueOnce({ state: 'nothing', id, problem: 'contactsFile' })
      .mockResolvedValueOnce(idle)
    click('From a file')
    click('Import contacts · VCF')
    await screen.findByText(/Export the contacts file again/)
    click('Back to steps')
    expect(request).toHaveBeenLastCalledWith({
      operation: 'decideGuide', args: { type: 'contacts', file: true, id, choice: 'cancel' },
    })
  })

  it('only reads a chosen domain and cancels on Not now before reopening', async () => {
    const request = mount(false).mockResolvedValueOnce(idle).mockResolvedValueOnce(page).mockResolvedValueOnce(idle)
    click('Get started')
    expect(request).not.toHaveBeenCalled()
    click('From an account on this phone')
    click('Import calendars')
    await screen.findByText('Work')
    click('Not now')
    expect(request).toHaveBeenLastCalledWith({ operation: 'decideGuide', args: { type: 'calendar', id, choice: 'cancel' } })
    click('Get started')
    request.mockResolvedValueOnce({ state: 'interrupted' }).mockResolvedValueOnce(idle).mockResolvedValueOnce(page)
    click('From an account on this phone')
    click('Import calendars')
    await screen.findByText(/import may be incomplete/)
    click('Try again')
    await screen.findByText('Work')
    expect(request.mock.calls.slice(-2)).toEqual([
      [{ operation: 'readGuideStatus', args: { type: 'calendar' } }],
      [{ operation: 'reviewGuide', args: { type: 'calendar', offset: 0, id: '' } }],
    ])
  })

  it('defaults to all checked Free calendars across pages and resumes a duplicate choice once', async () => {
    const first = Array.from({ length: 6 }, (_, index) => ({ label: String(index), checked: index === 1 }))
    const request = mount().mockResolvedValueOnce(idle)
      .mockResolvedValueOnce({ ...page, sources: first, more: true })
      .mockResolvedValueOnce({ ...page, targets: [] })
      .mockResolvedValueOnce({ ...running, state: 'choice' }).mockResolvedValueOnce(finished)
    click('From an account on this phone')
    click('Import calendars')
    expect(await screen.findByLabelText('All into one calendar')).toBeChecked()
    expect(request).toHaveBeenLastCalledWith({ operation: 'reviewGuide', args: { type: 'calendar', offset: 6, id } })
    click('Import')
    await screen.findByText('Skip')
    expect(request).toHaveBeenLastCalledWith({ operation: 'startGuide', args: { type: 'calendar', id, target: 0, sources: '1,6,7' } })
    click('Update unique matches only')
    await screen.findByText(/Added 2 · Changed 1 · Skipped 1 · Failed 1/)
    expect(request).toHaveBeenLastCalledWith({ operation: 'decideGuide', args: { type: 'calendar', id, choice: 'update' } })
    expect(screen.getByText(/Upload is pending/)).toBeInTheDocument()
    expect(screen.getByText(/Check for extra copies/)).toBeInTheDocument()
  })

  it('can copy only the second checked calendar and recover a lost launch reply without replaying it', async () => {
    const request = mount().mockResolvedValueOnce(idle).mockResolvedValueOnce(page)
      .mockRejectedValueOnce(new Error()).mockResolvedValueOnce(running)
      .mockResolvedValueOnce(running).mockResolvedValueOnce(finished)
    click('From an account on this phone')
    click('Import calendars')
    fireEvent.click(await screen.findByLabelText('Only one'))
    fireEvent.click(screen.getByRole('radio', { name: 'Family' }))
    vi.useFakeTimers()
    await act(async () => { click('Import') })
    expect(request).toHaveBeenCalledWith({ operation: 'startGuide', args: { type: 'calendar', id, target: 0, sources: '1' } })
    expect(screen.getByText(/Copying… 1 of 5/)).toBeInTheDocument()
    await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
    expect(screen.getByText(/Processed 5/)).toBeInTheDocument()
    expect(request.mock.calls.map(([command]) => command.operation)).toEqual([
      'readGuideStatus', 'reviewGuide', 'startGuide', 'readGuideStatus', 'readGuideStatus', 'readGuideStatus',
    ])
  })

  it.each(['running', 'choice'])('offers retry when %s becomes idle on return', async state => {
    mount().mockResolvedValueOnce({ ...running, state }).mockResolvedValueOnce(idle)
    click('From an account on this phone')
    click('Import contacts')
    await screen.findByText(state === 'choice' ? /duplicates/ : /Copying/)
    fireEvent.focus(window)
    await screen.findByText(/import may be incomplete/)
  })

  it('refreshes after a permission handoff and offers one contact source at a time', async () => {
    const request = mount().mockResolvedValueOnce(idle).mockResolvedValueOnce({ reason: 'permission' })
      .mockResolvedValueOnce(idle).mockResolvedValueOnce({ ...page, phoneOnly: 3 }).mockResolvedValueOnce(finished)
    click('From an account on this phone')
    click('Import contacts')
    expect(await screen.findByRole('link', { name: 'Open Sync settings' })).toHaveAttribute('href', expect.stringMatching(/^\/settings\/android\/?#system-sync$/))
    fireEvent.focus(window)
    await screen.findByText(/saved only on this phone/)
    expect(screen.queryByText('All into one calendar')).toBeNull()
    fireEvent.click(screen.getByLabelText('Family'))
    click('Import')
    await screen.findByText(/Processed 5/)
    expect(request).toHaveBeenLastCalledWith({ operation: 'startGuide', args: { type: 'contacts', sources: '1', target: 0, id } })
  })

  it('discards late reviews after leaving and reports overflow instead of importing a partial list', async () => {
    let reply!: (value: typeof page) => void
    const late = new Promise<typeof page>(resolve => { reply = resolve })
    mount().mockResolvedValueOnce(idle).mockReturnValueOnce(late).mockResolvedValueOnce(idle).mockResolvedValueOnce({ reason: 'overflow' })
    click('From an account on this phone')
    await act(async () => { click('Import calendars') })
    click('Back to steps')
    click('Import contacts')
    await screen.findByText(/too large/)
    await act(async () => { reply(page) })
    expect(screen.queryByText('Work')).toBeNull()
  })
})

describe('Android collection import', () => {
  function collection(type: 'calendar' | 'tasks' | 'contacts', onImported?: () => void) {
    const request = vi.fn().mockResolvedValueOnce(idle)
    render(
      <NextIntlClientProvider locale="en" messages={getMessagesForLocale('en')}>
        <CollectionImport onImported={onImported} destination={{ type, name: 'Personal', uid: 'mine', writable: true }}
          client={{ request, close: vi.fn() }} close={vi.fn()} />
      </NextIntlClientProvider>,
    )
    return request
  }

  it('lets first setup continue after a partial import while showing the failures', async () => {
    const done = vi.fn()
    collection('calendar', done).mockResolvedValueOnce({ ...page, free: false, sources: [] })
      .mockResolvedValueOnce(finished).mockResolvedValueOnce(idle)
    fireEvent.click(await screen.findByText('From a file (ICS)'))
    await screen.findByText(/Added 2 · Changed 1 · Skipped 1 · Failed 1/)
    click('Mark as done')
    expect(done).toHaveBeenCalledOnce()
  })

  it.each([['tasks', 'ICS'], ['calendar', 'ICS'], ['contacts', 'VCF']] as const)(
    'reviews the destination and never relaunches the %s picker after a lost reply', async (type, format) => {
      const request = collection(type).mockResolvedValueOnce({ ...page, free: false, sources: [] })
        .mockRejectedValueOnce(new Error()).mockResolvedValueOnce({ state: 'cancelled' })
      const label = 'From a file (' + format + ')'
      const button = await screen.findByRole('button', { name: label })
      if (type === 'tasks') expect(screen.queryByText('From an account on this phone')).toBeNull()
      fireEvent.click(button)
      await screen.findByRole('button', { name: label })
      expect(request.mock.calls.map(([command]) => command)).toEqual([
        { operation: 'readGuideStatus', args: { type, uid: 'mine' } },
        { operation: 'importCollection', args: { type, uid: 'mine', file: true, offset: 0, id: '' } },
        { operation: 'startGuide', args: { type, uid: 'mine', id, target: 0, sources: 'file' } },
        { operation: 'readGuideStatus', args: { type, uid: 'mine' } },
      ])
    },
  )

  it('sends only an index from the reviewed page and keeps duplicate decisions on that batch', async () => {
    const request = collection('contacts').mockResolvedValueOnce({ ...page, free: false, more: true, phoneOnly: 3 })
      .mockResolvedValueOnce({ ...page, free: false, sources: [{ label: 'Other', checked: false }] })
      .mockResolvedValueOnce({ ...running, state: 'choice' }).mockResolvedValueOnce(finished)
    fireEvent.click(await screen.findByText('From an account on this phone'))
    await screen.findByText(/Contacts saved only on this phone/)
    click('Next')
    fireEvent.click(await screen.findByText('Other'))
    await screen.findByText('Add copies')
    expect(request).toHaveBeenLastCalledWith({
      operation: 'startGuide', args: { type: 'contacts', uid: 'mine', id, target: 0, sources: '6' },
    })
    click('Add copies')
    await screen.findByText(/Added 2 · Changed 1 · Skipped 1 · Failed 1/)
    expect(request).toHaveBeenLastCalledWith({
      operation: 'decideGuide', args: { type: 'contacts', uid: 'mine', id, choice: 'copy' },
    })
  })

  it('offers a local file when the device list is empty', async () => {
    const request = collection('contacts').mockResolvedValueOnce({ ...page, sources: [] })
    fireEvent.click(await screen.findByText('From an account on this phone'))
    await screen.findByText('From a file (VCF)')
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('shows a contacts parse error without replaying and dismisses that result on exit', async () => {
    const request = collection('contacts').mockResolvedValueOnce({ ...page, sources: [] })
      .mockResolvedValueOnce({ state: 'nothing', id, problem: 'contactsFile' })
      .mockResolvedValueOnce(null)
    fireEvent.click(await screen.findByText('From a file (VCF)'))
    await screen.findByText(/Export the contacts file again/)
    click('Back to transfers')
    expect(request).toHaveBeenCalledTimes(4)
    request.mockResolvedValueOnce(idle)
    expect(request).toHaveBeenLastCalledWith({
      operation: 'decideGuide', args: { type: 'contacts', uid: 'mine', id, choice: 'cancel' },
    })
  })
})
