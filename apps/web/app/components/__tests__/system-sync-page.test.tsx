import { usePreferencesStore } from '@/app/stores/use-preferences-store'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { ANDROID_SETTINGS_BRIDGE, type AndroidSettingsRequest, type AndroidSettingsResult } from '@/app/lib/android-settings-channel'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { Opening } from '../android-add-intent'
import { AndroidSystemSync } from '../system-sync-page'

vi.mock('@/app/lib/android-bundle', () => ({ isAndroidBundle: true }))

type Snapshot = AndroidSettingsResult<'readSystemSync'>
const sample: Snapshot = {
  type: 'calendar', label: 'NETWORK', lastSuccessAt: 1700000000000, interval: 1800,
  master: true, automatic: true, provider: true, permissionRequired: false, canSync: true,
  total: 1, revision: 1, offset: 0, collections: [{ name: 'Family', readOnly: true, removed: false }],
}

function install(read: (request: AndroidSettingsRequest) => unknown) {
  const commands: AndroidSettingsRequest[] = []
  const bridge = Object.assign(new EventTarget(), {
    postMessage(raw: string) {
      const command = JSON.parse(raw) as AndroidSettingsRequest
      commands.push(command)
      const result = read(command)
      bridge.dispatchEvent(new MessageEvent('message', {
        data: JSON.stringify({ version: 1, id: command.id, ok: true, result }),
      }))
    },
  })
  vi.stubGlobal(ANDROID_SETTINGS_BRIDGE, bridge)
  return commands
}

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs() })

it('keeps the previous success distinct from an error and through a new request', async () => {
  vi.stubEnv('__NEXT_TRAILING_SLASH', 'true')
  let snapshot = sample
  const commands = install(command => {
    if (command.operation === 'readSystemSync') return snapshot
    return null
  })
  renderWithIntl(<AndroidSystemSync type="calendar" />)
  expect(await screen.findByText('Check your connection')).toBeInTheDocument()
  expect(screen.getByText(/Last synced/)).not.toHaveTextContent('2023')
  expect(screen.getByText('Read only')).toBeInTheDocument()
  expect(screen.getByRole('link', { name: 'Sync interval 30 minutes All synced types' })).toHaveAttribute('href', '/settings/android/#system-sync')
  fireEvent.click(screen.getByRole('button', { name: 'Open calendar app' }))
  expect(screen.queryByRole('button', { name: 'Sync now' })).toBeNull()
  await waitFor(() => expect(screen.getByRole('button', { name: 'Open calendar app' })).toBeEnabled())
  snapshot = { ...sample, label: 'REQUESTED' }
  fireEvent(window, new Event('systemsyncchange'))
  // The header shows the sync in progress; the card stays with the last success.
  await waitFor(() => expect(screen.queryByText('Check your connection')).toBeNull())
  expect(screen.getByText(/Last synced/)).toBeInTheDocument()
  expect(screen.queryByText('Sync requested')).toBeNull()
  expect(commands.filter(c => c.operation !== 'readSystemSync')).toMatchObject([
    { operation: 'openSystemApp', args: { type: 'calendar' } },
  ])
})

it('creates a calendar in the page and opens each one on its own page', async () => {
  vi.stubEnv('__NEXT_TRAILING_SLASH', 'true')
  const createCollection = vi.fn(async () => 'cal-new')
  useEtebaseStore.setState({ createCollection })
  const commands = install(() => ({ ...sample, total: 2, collections: [
    { uid: 'cal-1', name: 'Family', readOnly: true, removed: false },
    { uid: 'cal-2', name: 'Left', readOnly: true, removed: true },
  ] }))
  renderWithIntl(<AndroidSystemSync type="calendar" />)
  expect(await screen.findByRole('link', { name: 'Family' })).toHaveAttribute('href', '/settings/collection/#calendar/cal-1')
  // An ended calendar may still hold a draft on this phone.
  expect(screen.getByRole('link', { name: 'Left' })).toHaveAttribute('href', '/settings/collection/#calendar/cal-2')
  const add = screen.getByRole('button', { name: 'New calendar' })
  // The plain plus only makes a new entry.
  expect(add.querySelector('svg')).toHaveClass('lucide-calendar-plus')
  fireEvent.click(add)
  fireEvent.change(screen.getByRole('textbox', { name: 'Calendar name' }), { target: { value: 'Work' } })
  fireEvent.click(screen.getByRole('button', { name: 'Create' }))
  await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Calendar name' })).toBeNull())
  expect(createCollection).toHaveBeenCalledWith('calendar', 'Work', expect.stringMatching(/^#[0-9a-f]{6}$/))
  expect(commands.every(command => command.operation === 'readSystemSync')).toBe(true)
})

it('offers permission repair and refreshes the contacts tab on return', async () => {
  let permitted = false
  const commands = install(command => command.operation === 'readSystemSync' ? {
    ...sample, type: 'contacts', permissionRequired: !permitted, canSync: permitted,
    label: permitted ? 'NEVER_SYNCED' : 'PERMISSION_NEEDED', lastSuccessAt: null, interval: -1,
  } : null)
  renderWithIntl(<AndroidSystemSync type="contacts" />)
  const repair = await screen.findByRole('button', { name: 'Check permissions' })
  expect(screen.queryByRole('button', { name: 'Sync now' })).toBeNull()
  expect(screen.getByText('Manually')).toBeInTheDocument()
  fireEvent.click(repair)
  expect(commands[1]).toMatchObject({ operation: 'openIntegrationPermissions', args: { type: 'contacts' } })
  permitted = true
  fireEvent.focus(window)
  expect(await screen.findByText('Not synced yet')).toBeInTheDocument()
  expect(screen.queryByText(/Last synced/)).toBeNull()
})

// Answers like the device: one name per page, and a stale revision restarts at the first page.
function device(state: { revision: number; total: number }) {
  return install(command => {
    if (command.operation !== 'readSystemSync') throw new Error()
    const offset = command.args.revision === state.revision ? command.args.offset : 0
    return { ...sample, offset, revision: state.revision, total: state.total, collections: [{ ...sample.collections[0], name: state.revision + '-' + offset }] }
  })
}
const names = () => screen.getAllByRole('listitem').map(item => item.textContent)

it('pages only the same snapshot and keeps the opened range through a dashboard change', async () => {
  const state = { revision: 1, total: 3 }
  const commands = device(state)
  renderWithIntl(<AndroidSystemSync type="calendar" />)
  fireEvent.click(await screen.findByRole('button', { name: 'Show more' }))
  expect(await screen.findByText('1-1')).toBeInTheDocument()
  expect(commands[1].args).toEqual({ type: 'calendar', revision: 1, offset: 1 })
  state.revision++
  act(() => { window.dispatchEvent(new Event('systemsyncchange')) })
  expect(await screen.findByText('2-1')).toBeInTheDocument()
  expect(names()).toEqual(['2-0Read only', '2-1Read only'])
  expect(screen.getByRole('button', { name: 'Show more' })).toBeInTheDocument()
})

it('keeps Show more when a status update lands just after it', async () => {
  const state = { revision: 1, total: 3 }
  device(state)
  renderWithIntl(<AndroidSystemSync type="calendar" />)
  const more = await screen.findByRole('button', { name: 'Show more' })
  act(() => {
    fireEvent.click(more)
    state.revision++
    window.dispatchEvent(new Event('systemsyncchange'))
  })
  expect(await screen.findByText('2-1')).toBeInTheDocument()
  expect(names()).toHaveLength(2)
  expect(screen.queryByText('1-1')).toBeNull()
  // A Show more sent with an old revision gets the new first page and still adds one page.
  state.revision++
  fireEvent.click(screen.getByRole('button', { name: 'Show more' }))
  expect(await screen.findByText('3-2')).toBeInTheDocument()
  expect(names()).toHaveLength(3)
  expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull()
})

it('shows only what is left when the list gets shorter', async () => {
  const state = { revision: 1, total: 3 }
  device(state)
  renderWithIntl(<AndroidSystemSync type="calendar" />)
  fireEvent.click(await screen.findByRole('button', { name: 'Show more' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Show more' }))
  expect(await screen.findByText('1-2')).toBeInTheDocument()
  state.revision++
  state.total = 1
  act(() => { window.dispatchEvent(new Event('systemsyncchange')) })
  expect(await screen.findByText('2-0')).toBeInTheDocument()
  expect(names()).toHaveLength(1)
  expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull()
})

it('starts from the first page for another account', async () => {
  const state = { revision: 1, total: 3 }
  device(state)
  const view = renderWithIntl(<AndroidSystemSync key="first" type="calendar" />)
  fireEvent.click(await screen.findByRole('button', { name: 'Show more' }))
  expect(await screen.findByText('1-1')).toBeInTheDocument()
  // Each account's page has its own key and device revisions, so nothing carries over.
  state.revision = 7
  view.rerender(<AndroidSystemSync key="second" type="calendar" />)
  expect(await screen.findByText('7-0')).toBeInTheDocument()
  expect(names()).toHaveLength(1)
  expect(screen.queryByText('1-0')).toBeNull()
})

it('distinguishes a missing task provider from missing collection data', async () => {
  install(() => ({ ...sample, type: 'tasks', label: 'TASK_APP_NEEDED', provider: false, canSync: false,
    collections: [], total: 0, master: false, automatic: false }))
  renderWithIntl(<AndroidSystemSync type="tasks" />)
  expect(await screen.findByText('Install a compatible tasks app')).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Open tasks app' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Sync now' })).toBeNull()
  expect(screen.getByText('Device auto-sync is off')).toBeInTheDocument()
  expect(screen.getByText('No collections yet.')).toBeInTheDocument()
})

it.each([{ type: 'contacts' }, { unexpected: true }])('refuses a mismatched snapshot %j', async patch => {
  install(() => ({ ...sample, ...patch }))
  renderWithIntl(<AndroidSystemSync type="calendar" />)
  expect(await screen.findByText('Sync information is unavailable.')).toBeInTheDocument()
  expect(screen.queryByText('Family')).toBeNull()
})

it('fills free space with the fifth calendar and preserves zero counts and colors', async () => {
  const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 100, 320, 48))
  vi.stubGlobal('ResizeObserver', class {
    constructor(private callback: () => void) {}
    observe() { this.callback() }
    disconnect() {}
  })
  try {
    install(command => {
      if (command.operation !== 'readSystemSync') throw new Error()
      const offset = command.args.offset
      return { ...sample, total: 5, offset, collections: Array.from({ length: offset ? 1 : 4 }, (_, i) =>
        ({ name: 'Calendar ' + (offset + i), removed: false, readOnly: false, itemCount: offset ? 0 : 7, color: '#123456' })) }
    })
    renderWithIntl(<AndroidSystemSync type="calendar" />)
    const last = await screen.findByText('Calendar 4')
    expect(last.parentElement?.querySelector('svg')).toHaveStyle({ color: '#123456' })
    expect(screen.getByText('0')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull()
  } finally { rect.mockRestore() }
})

it('keeps the last success available for deliberate manual sync', async () => {
  install(() => ({ ...sample, label: 'MANUAL', interval: -1, automatic: false }))
  renderWithIntl(<AndroidSystemSync type="calendar" />)
  expect(await screen.findByText(/Last synced/)).toBeInTheDocument()
  expect(screen.queryByText('Device auto-sync is off')).not.toBeInTheDocument()
})

it('shows local state holidays on the Android-only calendar without writing to Android', async () => {
  vi.setSystemTime(new Date(2027, 2, 7))
  const commands = install(() => sample)
  try {
    usePreferencesStore.getState().setHolidayCountry('DE', 'BE')
    renderWithIntl(<AndroidSystemSync type="calendar" />)
    expect(await screen.findByText(/International Women/)).toBeVisible()
    expect(commands.map(command => command.operation)).toEqual(['readSystemSync'])
  } finally {
    usePreferencesStore.getState().setHolidayCountry(null)
    vi.useRealTimers()
  }
})

it.each([true, false])('directs a queued add to the system app only when available (%s)', async provider => {
  const commands = install(() => ({ ...sample, provider }))
  const intent = { current: { path: '/calendar/', current: () => true } }
  renderWithIntl(<Opening.Provider value={intent}><AndroidSystemSync type="calendar" /></Opening.Provider>)
  if (provider) expect(await screen.findByRole('button', { name: 'Open calendar app' })).toHaveFocus()
  else expect(await screen.findByText('Couldn’t open a compatible app.')).toBeVisible()
  expect(intent.current).toBeNull()
  expect(commands.map(command => command.operation)).toEqual(['readSystemSync'])
})

it('waits for permission and the first calendar result before launching once', async () => {
  let data: Snapshot = { ...sample, lastSuccessAt: null, permissionRequired: true, canSync: false, label: 'PERMISSION_NEEDED' }
  const commands = install(c => c.operation === 'readSystemSync' ? data : null)
  renderWithIntl(<AndroidSystemSync type="calendar" />)
  fireEvent.click(await screen.findByRole('button', { name: 'Fix permissions' }))
  expect(commands.at(-1)?.operation).toBe('openIntegrationPermissions')
  data = { ...data, permissionRequired: false, canSync: true, label: 'NEVER_SYNCED' }
  fireEvent.focus(window)
  fireEvent.click(await screen.findByRole('button', { name: 'Sync now' }))
  expect(commands.at(-1)).toMatchObject({ operation: 'syncSystemType', args: { type: 'calendar' } })
  data = { ...data, label: 'REQUESTED' }
  fireEvent(window, new Event('systemsyncchange'))
  await screen.findByText('Sync requested')
  expect(commands.some(c => c.operation === 'openSystemApp')).toBe(false)
  data = { ...data, label: 'SYNCED', lastSuccessAt: Date.now() }
  fireEvent(window, new Event('systemsyncchange'))
  await waitFor(() => expect(commands.at(-1)?.operation).toBe('openSystemApp'))
  fireEvent.focus(window)
  await screen.findByText(/Last synced/)
  expect(commands.filter(c => c.operation === 'openSystemApp')).toHaveLength(1)
})

it('does not open on failure or a later unrelated successful sync', async () => {
  let data: Snapshot = { ...sample, label: 'NEVER_SYNCED', lastSuccessAt: null }
  const commands = install(c => c.operation === 'readSystemSync' ? data : null)
  renderWithIntl(<AndroidSystemSync type="calendar" />)
  fireEvent.click(await screen.findByRole('button', { name: 'Sync now' }))
  data = { ...data, label: 'NETWORK' }
  fireEvent(window, new Event('systemsyncchange'))
  await screen.findByText('Check your connection')
  await waitFor(() => expect(screen.getByText('Sync now')).toBeEnabled())
  data = { ...data, label: 'SYNCED', lastSuccessAt: Date.now() }
  fireEvent(window, new Event('systemsyncchange'))
  await screen.findByText(/Last synced/)
  expect(commands.some(c => c.operation === 'openSystemApp')).toBe(false)
})

it('drops a pending calendar launch when the app leaves the foreground', async () => {
  let data: Snapshot = { ...sample, label: 'NEVER_SYNCED', lastSuccessAt: null }
  const commands = install(c => c.operation === 'readSystemSync' ? data : null)
  renderWithIntl(<AndroidSystemSync type="calendar" />)
  fireEvent.click(await screen.findByRole('button', { name: 'Sync now' }))
  fireEvent(document, new Event('visibilitychange'))
  data = { ...data, label: 'SYNCED', lastSuccessAt: Date.now() }
  fireEvent(window, new Event('systemsyncchange'))
  await screen.findByText(/Last synced/)
  expect(commands.some(c => c.operation === 'openSystemApp')).toBe(false)
})
