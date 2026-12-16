import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { ANDROID_SETTINGS_BRIDGE, type AndroidSettingsRequest, type AndroidSettingsResult } from '@/app/lib/android-settings-channel'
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

it('keeps the previous success distinct from an error and a new request', async () => {
  vi.stubEnv('__NEXT_TRAILING_SLASH', 'true')
  let snapshot = sample
  const commands = install(command => {
    if (command.operation === 'readSystemSync') return snapshot
    if (command.operation === 'syncSystemType') snapshot = { ...sample, label: 'REQUESTED' }
    return null
  })
  renderWithIntl(<AndroidSystemSync type="calendar" />)
  expect(await screen.findByText('Check your connection')).toBeInTheDocument()
  expect(screen.getByText(/Last successful sync/)).toBeInTheDocument()
  expect(screen.getByText('Read only')).toBeInTheDocument()
  expect(screen.getByRole('link', { name: /All synced types/ })).toHaveAttribute('href', '/settings/android/#system-sync')
  fireEvent.click(screen.getByRole('button', { name: 'Open calendar app' }))
  const sync = screen.getByRole('button', { name: 'Sync now' })
  await waitFor(() => expect(sync).toBeEnabled())
  fireEvent.click(sync)
  expect(await screen.findByText('Sync requested')).toBeInTheDocument()
  expect(sync).toBeDisabled()
  expect(commands.filter(c => c.operation !== 'readSystemSync')).toMatchObject([
    { operation: 'openSystemApp', args: { type: 'calendar' } },
    { operation: 'syncSystemType', args: { type: 'calendar' } },
  ])
})

it('offers permission repair and refreshes the contacts tab on return', async () => {
  let permitted = false
  const commands = install(command => command.operation === 'readSystemSync' ? {
    ...sample, type: 'contacts', permissionRequired: !permitted, canSync: permitted,
    label: permitted ? 'NEVER_SYNCED' : 'PERMISSION_NEEDED', lastSuccessAt: null, interval: -1,
  } : null)
  renderWithIntl(<AndroidSystemSync type="contacts" />)
  const repair = await screen.findByRole('button', { name: 'Check permissions' })
  expect(screen.getByRole('button', { name: 'Sync now' })).toBeDisabled()
  expect(screen.getByText('Manually')).toBeInTheDocument()
  fireEvent.click(repair)
  expect(commands[1]).toMatchObject({ operation: 'openIntegrationPermissions', args: { type: 'contacts' } })
  permitted = true
  fireEvent.focus(window)
  expect(await screen.findByText('Not synced yet')).toBeInTheDocument()
  expect(screen.queryByText(/Last successful sync/)).toBeNull()
})

it('pages only the same snapshot and replaces old names on a dashboard change', async () => {
  let revision = 1
  const commands = install(command => {
    if (command.operation !== 'readSystemSync') throw new Error()
    const offset = command.args.offset
    return { ...sample, offset, revision, total: 2, collections: [{ ...sample.collections[0], name: revision + '-' + offset }] }
  })
  renderWithIntl(<AndroidSystemSync type="calendar" />)
  fireEvent.click(await screen.findByRole('button', { name: 'Show more' }))
  expect(await screen.findByText('1-1')).toBeInTheDocument()
  expect(screen.getByText('1-0')).toBeInTheDocument()
  expect(commands[1].args).toEqual({ type: 'calendar', revision: 1, offset: 1 })
  revision++
  act(() => { window.dispatchEvent(new Event('systemsyncchange')) })
  expect(await screen.findByText('2-0')).toBeInTheDocument()
  expect(screen.queryByText('1-1')).toBeNull()
})

it('distinguishes a missing task provider from missing collection data', async () => {
  install(() => ({ ...sample, type: 'tasks', label: 'TASK_APP_NEEDED', provider: false, canSync: false,
    collections: [], total: 0, master: false, automatic: false }))
  renderWithIntl(<AndroidSystemSync type="tasks" />)
  expect(await screen.findByText('Install a compatible tasks app')).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Open tasks app' })).toBeNull()
  expect(screen.getByText('Device auto-sync is off')).toBeInTheDocument()
  expect(screen.getByText('No collections yet.')).toBeInTheDocument()
})

it.each([{ type: 'contacts' }, { unexpected: true }])('refuses a mismatched snapshot %j', async patch => {
  install(() => ({ ...sample, ...patch }))
  renderWithIntl(<AndroidSystemSync type="calendar" />)
  expect(await screen.findByText('Sync information is unavailable.')).toBeInTheDocument()
  expect(screen.queryByText('Family')).toBeNull()
})
