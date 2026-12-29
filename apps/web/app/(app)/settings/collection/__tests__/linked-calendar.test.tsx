import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { LinkedCalendar, RemovedCalendars } from '../linked-calendar'

const request = vi.hoisted(() => vi.fn())
vi.mock('@/app/lib/android-settings-channel', async original => ({
  ...await original<object>(), connectAndroidSettings: () => ({ request, close: vi.fn() }),
}))

const id = '00000000-0000-4000-8000-000000000001'
const encode = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
let bytes: Uint8Array
const serve = (reading: object) => { bytes = new TextEncoder().encode(JSON.stringify(reading)) }

beforeEach(() => {
  request.mockReset().mockImplementation(async ({ operation, args }) => {
    if (operation === 'readRemovedCalendars') return { uids: ['old-1'] }
    if (operation !== 'readLinkedCalendar') return null
    // Pieces of 33 bytes split the umlaut and stay whole Base64 groups.
    return { id, more: args.offset + 33 < bytes.length, data: encode(bytes.slice(args.offset, args.offset + 33)) }
  })
})

it('joins the pieces and asks before a version on this phone is given up', async () => {
  serve({ name: 'Büro ä ö ü', state: 'active', changes: [{ state: 'conflict', choices: ['KEEP_PROVIDER', 'APPLY_MINE'],
    parts: [{ kind: 'UPDATE', text: '' }, { kind: 'PROVIDER', text: 'Früh 09:00' }, { kind: 'DEVICE', text: 'Spät 10:00' }] }] })
  renderWithIntl(<LinkedCalendar uid="c1" />)
  expect(await screen.findByText('Büro ä ö ü')).toBeInTheDocument()
  expect(screen.getByText('Spät 10:00')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Keep provider version' }))
  expect(request.mock.calls.some(([command]) => command.operation === 'settleLinkedCalendar')).toBe(false)
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Keep provider version' }))
  await waitFor(() => expect(request).toHaveBeenCalledWith({ operation: 'settleLinkedCalendar', args: { uid: 'c1', id, line: 0, choice: 'KEEP_PROVIDER' } }))
  await waitFor(() => expect(screen.getByRole('button', { name: 'Apply my change' })).toBeEnabled())
})

it('shows the stored draft of a calendar whose access ended and says when a choice was too late', async () => {
  serve({ name: '', state: 'removed', changes: [{ state: 'device-pending', choices: ['DISCARD_DRAFT'], parts: [{ kind: 'SAVED', text: '' }] }] })
  const serveReads = request.getMockImplementation()!
  request.mockImplementation(async command => {
    if (command.operation === 'settleLinkedCalendar') throw new Error()
    return serveReads(command)
  })
  renderWithIntl(<LinkedCalendar uid="old-1" />)
  fireEvent.click(await screen.findByRole('button', { name: 'Discard draft' }))
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Discard draft' }))
  expect(await screen.findByText('This changed in the meantime. Check it again.')).toBeInTheDocument()
})

it('links a calendar no list shows any more', async () => {
  vi.stubEnv('__NEXT_TRAILING_SLASH', 'true')
  renderWithIntl(<RemovedCalendars />)
  expect(await screen.findByRole('link', { name: /Connected calendars/ })).toHaveAttribute('href', '/settings/collection/#calendar/old-1')
})
