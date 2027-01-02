import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { setImportTarget, takeImportTarget } from '@/app/lib/collection-link'
import { NextIntlClientProvider } from 'next-intl'
import { getMessagesForLocale } from '@/i18n/messages'
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'
import { AndroidSettingsControls } from '../settings-controls'
import { androidSettingsTopic } from '../settings-list'
import { acceptGuideOffer, takeGuideOffer } from '@/app/lib/android-guide-offer'
import { AndroidSettingsTopicPage } from '../topic-page'
import {
  ANDROID_SETTINGS_BRIDGE,
  connectAndroidSettings,
  type AndroidAccountSettings,
  type AndroidDeviceSettings,
  type AndroidSettingsReply,
  type AndroidSettingsRequest,
  type AndroidSettingsResult,
} from '@/app/lib/android-settings-channel'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useSyncStore } from '@/app/stores/use-sync-store'
import { bumpAccountEpoch } from '@/app/lib/account-epoch'
import { publishAndroidNotesOwner, androidDomainVisible, runAndroidDomainWrite } from '@/app/lib/android-presentation'

const replace = vi.hoisted(() => vi.fn())
const setTheme = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace }) }))
vi.mock('next-themes', () => ({ useTheme: () => ({ theme: 'system', setTheme }) }))

vi.mock('@/app/lib/hosted-caldav/settings', () => ({
  ConnectedCalendarsSetting: () => <h2>Connected calendars</h2>,
}))

const build = vi.hoisted(() => ({ android: true }))
vi.mock('@/app/lib/android-bundle', async importOriginal => ({
  ...await importOriginal<typeof import('@/app/lib/android-bundle')>(),
  get isAndroidBundle() { return build.android },
}))

const device: AndroidDeviceSettings = {
  appVersion: '0.5.26-beta', preferTasksOrg: false, notificationsAllowed: true, showChangeNotification: false, theme: 'system',
  proxyEnabled: false, proxyConfigured: false, distrustSystemCertificates: false,
  canResetCertificates: false, logToFile: false, verboseLogging: false,
}
const integration = { mode: 'both', availability: 'ready', automatic: true } as const
const account: AndroidAccountSettings = {
  matchesBoundAccount: true, useWebHome: false, activeConsent: true, hasEarlierWebData: false,
  notesEditor: 'native', notesEnabled: false, notesAutomaticNetwork: 'wifiOnly', notesSyncNowNetwork: 'any',
  widgetsEnabled: false, calendarWidgetsAvailable: true, newSync: 'off',
  integrations: { calendar: integration, contacts: integration, tasks: integration },
  syncInterval: -1, syncWifiOnly: false, hasLegacyWifiNetwork: false,
  hasUnsyncedNotes: false, canRemoveAccount: true,
}

class FakeBridge extends EventTarget {
  commands: AndroidSettingsRequest[] = []

  constructor(private readonly onCommand: (command: AndroidSettingsRequest) => void = () => {}) { super() }

  postMessage(message: string) {
    const request = JSON.parse(message) as AndroidSettingsRequest
    this.commands.push(request)
    this.onCommand(request)
  }

  reply(reply: AndroidSettingsReply) {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(reply) }))
  }
}

function install(bridge: FakeBridge) {
  Object.defineProperty(window, ANDROID_SETTINGS_BRIDGE, { configurable: true, value: bridge })
}

function renderSettings(topic: Parameters<typeof AndroidSettingsControls>[0]['topic'] = 'sync') {
  return render(
    <NextIntlClientProvider locale="en" messages={getMessagesForLocale('en')}>
      <AndroidSettingsControls topic={topic} />
    </NextIntlClientProvider>,
  )
}

type BirthdaysState = AndroidSettingsResult<'readBirthdaysState'>
function installBirthdays(read: () => BirthdaysState) {
  const bridge = new FakeBridge(command => {
    if (command.operation === 'setBirthdaysEnabled') return
    const result = command.operation === 'readBirthdaysState' ? read()
      : command.operation === 'readDeviceSettings' ? device : account
    bridge.reply({ version: 1, id: command.id, ok: true, result })
  })
  install(bridge)
  return bridge
}

const birthdaysCases = [
  { code: 'contactsSyncPaused', enabled: true, message: 'To change Birthdays, sync Contacts to Android.' },
  { code: 'contactsSyncEnabling', enabled: false, message: 'Android is still turning on Contacts sync.' },
] as const

// jsdom does not implement modal dialogs.
beforeAll(() => {
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: { configurable: true, value(this: HTMLDialogElement) { this.open = true } },
    close: { configurable: true, value(this: HTMLDialogElement) { this.open = false } },
  })
})
afterAll(() => {
  Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal')
  Reflect.deleteProperty(HTMLDialogElement.prototype, 'close')
})

function choose(trigger: HTMLElement, name: string) {
  fireEvent.click(trigger)
  fireEvent.click(screen.getByRole('button', { name, pressed: false }))
}

afterEach(() => {
  cleanup()
  vi.unstubAllEnvs()
  Reflect.deleteProperty(window, ANDROID_SETTINGS_BRIDGE)
  build.android = true
})

describe('Android Settings', () => {
  const repairs = {
    unreadable: false, masterPaused: false, batteryRestricted: false,
    taskProvider: 'tasksOrg', installTasksOrg: false, installOpenTasks: false, taskReminder: false,
  } as const
  const healthy = { ...account, useWebHome: true, repairs }
  const missingApp = {
    ...healthy,
    repairs: { ...repairs, taskProvider: 'none', taskReminder: true, installTasksOrg: true, installOpenTasks: true },
    integrations: { ...account.integrations, tasks: { ...integration, availability: 'unavailable', automatic: false } },
  } as const

  function repairBridge(read: () => AndroidAccountSettings) {
    const bridge = new FakeBridge(command => {
      if (command.operation !== 'readDeviceSettings' && command.operation !== 'readAccountSettings') return
      bridge.reply({ version: 1, id: command.id, ok: true, result: command.operation === 'readDeviceSettings' ? device : read() })
    })
    install(bridge)
    renderSettings()
    return bridge
  }

  it('keeps healthy and manual sync quiet and identifies the selected task provider', async () => {
    repairBridge(() => healthy)
    expect(await screen.findByRole('button', { name: 'Tasks · Tasks.org' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Sync interval' })).toHaveAccessibleDescription('Manually')
    for (const text of ['Automatic sync off', 'Automatic sync on', 'Fix', 'Turn on', 'Battery settings', 'Reset choices'])
      expect(screen.queryByText(text)).toBeNull()
  })

  it('shows the last device sync and clears it after switching to app only', async () => {
    vi.stubEnv('__NEXT_TRAILING_SLASH', 'true')
    let phone = true
    repairBridge(() => ({ ...healthy, integrations: { ...healthy.integrations, calendar: {
      ...integration, mode: phone ? 'androidOnly' : 'webOnly',
      status: { label: 'NETWORK', lastSuccessAt: 1740000000000 },
    } } }))
    expect(await screen.findByText('Check your connection')).toBeVisible()
    expect(screen.getByText(/Last synced ·/)).toBeVisible()
    expect(screen.getByRole('link', { name: 'Calendars' })).toHaveAttribute('href', '/calendar/')
    expect(screen.queryByRole('link', { name: 'Address books' })).toBeNull()
    phone = false
    window.dispatchEvent(new Event('systemsyncchange'))
    await waitFor(() => expect(screen.queryByText(/Last synced ·/)).toBeNull())
    expect(screen.queryByText('Check your connection')).toBeNull()
    expect(screen.queryByRole('link', { name: 'Calendars' })).toBeNull()
  })

  it('shows pending local edits separately from queued Notes work and the automatic network rule', async () => {
    let details: NonNullable<AndroidAccountSettings['repairs']> = {
      ...repairs, pendingNotes: 2,
      notesStatus: { label: 'SYNCED', held: 'savedWifi', lastSuccessAt: 1740000000000 },
    }
    repairBridge(() => ({ ...healthy, repairs: details, notesEnabled: true, hasUnsyncedNotes: true }))
    await screen.findByText('A saved Wi-Fi name is blocking automatic sync.')
    expect(screen.getByText('2 notes have unsynced changes on this device.')).toBeVisible()
    expect(screen.queryByText('Synced')).toBeNull()
    expect(screen.getAllByRole('button', { name: 'Sync interval' })).toHaveLength(1)
    details = { ...repairs, pendingNotes: null, notesStatus: { label: 'QUEUED', lastSuccessAt: null } }
    window.dispatchEvent(new Event('systemsyncchange'))
    await screen.findByText('Sync queued')
    expect(screen.getByText(/Couldn’t check for unsynced Notes/)).toBeVisible()
    expect(screen.queryByText(/saved Wi-Fi name/)).toBeNull()
    expect(screen.queryByText(/2 notes have/)).toBeNull()
  })

  it('keeps recovery reachable without claiming a native sync result for the web editor', async () => {
    vi.stubEnv('__NEXT_TRAILING_SLASH', 'true')
    repairBridge(() => ({ ...healthy, notesEditor: 'web', notesEnabled: false, hasUnsyncedNotes: true,
      repairs: { ...repairs, pendingNotes: 1, notesStatus: { label: 'SYNCED', lastSuccessAt: null } } }))
    await screen.findByText('1 note has unsynced changes on this device.')
    expect(screen.getByRole('link', { name: 'Notes' })).toHaveAttribute('href', '/settings/android/#notes')
    expect(screen.queryByText('Synced')).toBeNull()
  })

  it('distinguishes the last failed run from a recovered issue even after a clock change', async () => {
    let recovered = false
    repairBridge(() => ({ ...healthy, integrations: { ...healthy.integrations, calendar: {
      ...integration, availability: recovered ? 'permissionRequired' : 'ready',
      status: { label: recovered ? 'SYNCED' : 'NETWORK', lastSuccessAt: 1740000000000,
        lastIssue: { at: 1740001000000, reason: 'NETWORK', recovered } },
    } } }))
    await screen.findByText(/Last sync issue · Connection/)
    expect(screen.getByText(/Last synced ·/)).toBeVisible()
    recovered = true
    window.dispatchEvent(new Event('systemsyncchange'))
    await screen.findByText(/Resolved sync issue · Connection/)
    expect(screen.queryByText('Synced')).toBeNull()
    expect(screen.queryByText(/Last sync issue ·/)).toBeNull()
  })

  it('requests one device sync alongside the app refresh', async () => {
    const refresh = vi.spyOn(useSyncStore.getState(), 'simulateSyncCycle').mockReturnValue(true)
    try {
      const bridge = repairBridge(() => healthy)
      const button = screen.getByRole('button', { name: 'Sync now' })
      await waitFor(() => expect(button).toBeEnabled())
      fireEvent.click(button)
      fireEvent.click(button)
      expect(refresh).toHaveBeenCalledTimes(1)
      expect(bridge.commands.filter(c => c.operation === 'syncAll')).toHaveLength(1)
    } finally {
      refresh.mockRestore()
    }
  })

  it('uses Android Back to dismiss the chooser and restore focus without leaving Settings', async () => {
    const bridge = repairBridge(() => healthy)
    const trigger = screen.getByRole('button', { name: 'Sync interval' })
    await waitFor(() => expect(trigger).toBeEnabled())
    const url = window.location.href
    fireEvent.click(trigger)
    await waitFor(() => expect(window.history.state?.silentsuiteAndroidOverlays).toHaveLength(1))
    window.history.back()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(window.location.href).toBe(url)
    expect(trigger).toHaveFocus()
    expect(bridge.commands.some(c => c.operation === 'setSyncInterval')).toBe(false)
  })

  it('focuses the selected interval, cancels and sends only a changed numeric interval', async () => {
    const bridge = repairBridge(() => healthy)
    const trigger = screen.getByRole('button', { name: 'Sync interval' })
    await waitFor(() => expect(trigger).toBeEnabled())
    fireEvent.click(trigger)
    const dialog = screen.getByRole('dialog', { name: 'Sync interval' })
    const manual = screen.getByRole('button', { name: 'Manually', pressed: true })
    expect(manual).toHaveFocus()
    fireEvent.keyDown(manual, { key: 'ArrowDown' })
    expect(screen.getByRole('button', { name: '15 minutes' })).toHaveFocus()
    fireEvent(dialog, new Event('cancel'))
    expect(trigger).toHaveFocus()
    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('button', { name: 'Manually' }))
    choose(trigger, '15 minutes')
    expect(bridge.commands.filter(c => c.operation === 'setSyncInterval')).toEqual([
      expect.objectContaining({ args: { seconds: 900 } }),
    ])
  })

  it('discards an interval opened under the previous account', async () => {
    const bridge = repairBridge(() => healthy)
    const trigger = screen.getByRole('button', { name: 'Sync interval' })
    await waitFor(() => expect(trigger).toBeEnabled())
    fireEvent.click(trigger)
    bumpAccountEpoch()
    fireEvent.click(screen.getByRole('button', { name: '15 minutes' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(bridge.commands.some(c => c.operation === 'setSyncInterval')).toBe(false)
  })

  it('offers retry without reset when a read fails', async () => {
    let fail = true
    const bridge = new FakeBridge(command => {
      if (fail) bridge.reply({ version: 1, id: command.id, ok: false, error: 'failed' })
      else bridge.reply({ version: 1, id: command.id, ok: true, result: command.operation === 'readDeviceSettings' ? device : healthy })
    })
    install(bridge)
    renderSettings()
    const retry = await screen.findByRole('button', { name: 'Retry' })
    expect(screen.queryByText('Reset choices')).toBeNull()
    fail = false
    fireEvent.click(retry)
    expect(await screen.findByRole('button', { name: 'Tasks · Tasks.org' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
  })

  it('leaves repair controls out of the legacy home', async () => {
    repairBridge(() => ({ ...missingApp, useWebHome: false }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Calendar' })).toBeEnabled())
    expect(screen.queryByText('Install OpenTasks')).toBeNull()
  })

  it('still lets an owner turn off connected Android copies when modes are unreadable', async () => {
    const bridge = repairBridge(() => ({ ...healthy, connectedCalendarsEnabled: true, repairs: { ...repairs, unreadable: true } }))
    await screen.findByRole('button', { name: 'Reset choices' })
    fireEvent.click(screen.getByRole('switch', { name: 'Sync connected calendars to Android' }))
    expect(bridge.commands.at(-1)).toMatchObject({ operation: 'setConnectedCalendarsEnabled', args: { enabled: false } })
  })

  it('replaces inferred modes with a single reset and refreshes on cancellation', async () => {
    let corrupt = true
    const bridge = repairBridge(() => ({ ...healthy, repairs: { ...repairs, unreadable: corrupt } }))
    const button = await screen.findByRole('button', { name: 'Reset choices' })
    expect(screen.queryByRole('button', { name: 'Calendar' })).toBeNull()
    fireEvent.click(button)
    fireEvent.click(button)
    const calls = bridge.commands.filter(c => c.operation === 'resetSyncModes')
    expect(calls).toHaveLength(1)
    expect(calls[0]!.args).toEqual({})
    corrupt = false
    bridge.reply({ version: 1, id: calls[0]!.id, ok: false, error: 'cancelled' })
    expect(await screen.findByRole('button', { name: 'Calendar' })).toBeEnabled()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('keeps task installation available after dismissal and refreshes on return', async () => {
    let state: AndroidAccountSettings = missingApp
    const bridge = repairBridge(() => state)
    fireEvent.click(await screen.findByRole('button', { name: 'Hide' }))
    const hide = bridge.commands.at(-1)!
    expect(hide.operation).toBe('hideTaskReminder')
    state = { ...missingApp, repairs: { ...missingApp.repairs, taskReminder: false } }
    bridge.reply({ version: 1, id: hide.id, ok: true, result: null })
    await waitFor(() => expect(screen.queryByText('Tasks need an Android app.')).toBeNull())
    expect(screen.getByRole('button', { name: 'Install OpenTasks' })).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: 'Install Tasks.org' }))
    const install = bridge.commands.at(-1)!
    expect(install).toMatchObject({ operation: 'installTasksOrg', args: {} })
    state = healthy
    bridge.reply({ version: 1, id: install.id, ok: true, result: null })
    fireEvent(window, new Event('focus'))
    expect(await screen.findByRole('button', { name: 'Tasks · Tasks.org' })).toBeEnabled()
    expect(bridge.commands.filter(c => c.operation === 'installTasksOrg')).toHaveLength(1)
  })

  it.each([false, true])('preserves device sync choice %s when calendar permission is missing', async enabled => {
    const bridge = repairBridge(() => ({
      ...healthy, connectedCalendarsEnabled: enabled,
      integrations: { ...healthy.integrations, calendar: { ...integration, availability: 'permissionRequired' } },
    }))
    await screen.findByRole('button', { name: 'Fix permissions' })
    const toggle = screen.getByRole('switch', { name: 'Sync connected calendars to Android' })
    if (enabled) {
      expect(toggle).toBeChecked()
      expect(toggle).toBeEnabled()
    } else {
      expect(toggle).not.toBeChecked()
      expect(toggle).toBeDisabled()
    }
    expect(bridge.commands.every(command => command.operation.startsWith('read'))).toBe(true)
  })

  it('limits permission repair to the blocked Android integration', async () => {
    const bridge = repairBridge(() => ({
      ...missingApp,
      integrations: {
        calendar: { ...integration, availability: 'permissionRequired' },
        contacts: { ...integration, availability: 'waiting' },
        tasks: { ...integration, mode: 'webOnly', availability: 'unavailable' },
      },
    }))
    fireEvent.click(await screen.findByRole('button', { name: 'Fix permissions' }))
    expect(bridge.commands.at(-1)).toMatchObject({ operation: 'openIntegrationPermissions', args: { type: 'calendar' } })
    expect(screen.queryByText('Install Tasks.org')).toBeNull()
    expect(screen.getByText('Waiting for Android')).toBeInTheDocument()
  })

  it.each([
    ['masterPaused', 'Turn on', 'enableMasterSync'],
    ['batteryRestricted', 'Battery settings', 'openBatterySettings'],
  ] as const)('sends a fixed action for %s and rejects stale replies', async (reason, label, operation) => {
    const bridge = repairBridge(() => ({ ...healthy, syncInterval: 3600, repairs: { ...repairs, [reason]: true } }))
    fireEvent.click(await screen.findByRole('button', { name: label }))
    const request = bridge.commands.at(-1)!
    expect(request).toMatchObject({ operation, args: {} })
    const count = bridge.commands.length
    bumpAccountEpoch()
    await act(async () => bridge.reply({ version: 1, id: request.id, ok: true, result: null }))
    expect(bridge.commands).toHaveLength(count)
  })

  it('keeps the overview in Settings and waits for resume after a battery repair', async () => {
    const bridge = repairBridge(() => ({ ...healthy, repairs: { ...repairs, batteryRestricted: true } }))
    fireEvent.click(await screen.findByRole('button', { name: 'Battery settings' }))
    expect(screen.queryByRole('button', { name: 'Sync overview' })).toBeNull()
    const request = bridge.commands.at(-1)!
    expect(request.operation).toBe('openBatterySettings')
    const count = bridge.commands.length
    await act(async () => bridge.reply({ version: 1, id: request.id, ok: true, result: null }))
    expect(bridge.commands).toHaveLength(count)
    fireEvent.focus(window)
    await waitFor(() => expect(bridge.commands.length).toBeGreaterThan(count))
  })

  it.each([true, false, undefined])('offers device sign-in only when Android allows it (%s)', async canSignInAgain => {
    const bridge = new FakeBridge(command => {
      const result = command.operation === 'readDeviceSettings' ? device
        : command.operation === 'readAccountSettings' ? { ...account, canSignInAgain } : null
      bridge.reply({ version: 1, id: command.id, ok: true, result })
    })
    install(bridge)
    renderSettings('account')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Switch account' })).toBeEnabled())
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeEnabled()
    if (!canSignInAgain) {
      expect(screen.queryByRole('button', { name: 'Sign in again' })).toBeNull()
      return
    }
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Sign in again' })) })
    expect(bridge.commands.at(-1)).toMatchObject({ operation: 'openSignInAgain', args: {} })
    expect(bridge.commands.at(-1)?.args).toEqual({})
    expect(screen.queryByRole('textbox')).toBeNull()
  })

  it('hands sign-out in Account to the one question Android asks', async () => {
    let refuse = true
    const bridge = new FakeBridge(command => {
      const result = command.operation === 'readDeviceSettings' ? device
        : command.operation === 'readAccountSettings' ? account
        : null
      if (command.operation === 'reviewDeviceSignOut' && refuse) {
        return bridge.reply({ version: 1, id: command.id, ok: false, error: 'unavailable' })
      }
      bridge.reply({ version: 1, id: command.id, ok: true, result })
    })
    install(bridge)
    renderSettings('account')
    const signOut = screen.getByRole('button', { name: 'Sign out' })
    await waitFor(() => expect(signOut).toBeEnabled())
    const previousState = window.history.state
    fireEvent.click(signOut)
    expect(screen.getByRole('dialog', { name: 'Sign out' })).toHaveTextContent('Checking for unsynced changes…')
    expect(await screen.findByRole('alert')).toHaveTextContent('This control is unavailable')
    refuse = false
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    // The count of the page was not readable here, so Android is told that it is unknown.
    expect(bridge.commands.filter(command => command.operation === 'reviewDeviceSignOut').map(command => command.args.webCount)).toEqual([-1, -1])
    await waitFor(() => expect(window.history.state).toEqual(previousState))
  })

  it('keeps native controls disabled without a negotiated channel', () => {
    const view = renderSettings()
    expect(screen.getByText('Android controls are unavailable.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Calendar' })).toBeDisabled()
    view.unmount()
    renderSettings('account')
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeDisabled()
  })

  function installTransfers(ready: AndroidSettingsResult<'readTransfers'>['ready'],
    status: AndroidSettingsResult<'readGuideStatus'> = { state: 'idle' }) {
    const bridge = new FakeBridge(command => {
      const result = command.operation === 'readDeviceSettings' ? device
        : command.operation === 'readAccountSettings' ? { ...account, useWebHome: true }
          : command.operation === 'readGuideStatus' ? status
          : command.operation === 'readTransfers' ? {
            ready, more: !command.args.offset,
            collections: command.args.offset
              ? [{ type: 'calendar', name: 'Birthdays', uid: 'cal2', writable: false }]
              : [{ type: 'calendar', name: 'Family', uid: 'cal1', writable: true }],
          } : null
      bridge.reply({ version: 1, id: command.id, ok: true, result })
    })
    install(bridge)
    renderSettings('transfers')
    return bridge
  }

  it('backs out of a running file import one level at a time without leaving transfers', async () => {
    const id = 'a525d941-3a65-45df-9298-6285e807c280'
    window.history.replaceState({}, '', '/settings/')
    window.history.pushState({}, '', '/settings/android/#transfers')
    const url = window.location.href
    bumpAccountEpoch()
    const bridge = installTransfers(['calendar'], { state: 'running', id, done: 1, total: 2 })
    fireEvent.click(await screen.findByText('Get started'))
    fireEvent.click(await screen.findByText('From a file'))
    fireEvent.click(screen.getByText('Import calendars · ICS'))
    await screen.findByText(/Copying/)
    await waitFor(() => expect(window.history.state?.silentsuiteAndroidOverlays).toHaveLength(3))
    window.history.back()
    await screen.findByText('Import calendars · ICS')
    expect(bridge.commands.at(-1)).toMatchObject({
      operation: 'decideGuide', args: { type: 'calendar', file: true, id, choice: 'cancel' },
    })
    window.history.back()
    await screen.findByText('From an account on this phone')
    window.history.back()
    await screen.findByText('Get started')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(window.location.href).toBe(url)
  })

  it('opens the guide once even if two presentation reads overlap and keeps transfer tools after dismissal', async () => {
    const epoch = bumpAccountEpoch()
    expect(acceptGuideOffer(epoch)).toBe(true)
    expect(acceptGuideOffer(epoch)).toBe(false)
    installTransfers(['calendar'])
    expect(await screen.findByText('Start a new calendar')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Close guide' }))
    expect(await screen.findByText('Family')).toBeVisible()
    expect(takeGuideOffer(epoch)).toBe(false)
    fireEvent.click(screen.getByText('Get started'))
    fireEvent.click(screen.getByText('From an account on this phone'))
    expect(screen.getByText('Import contacts')).toBeVisible()
  })

  it('opens the import of the collection its own page chose, once and only with Android sync', async () => {
    setImportTarget({ type: 'calendar', uid: 'cal9', name: 'Work' })
    const view = installTransfers(['calendar'])
    fireEvent.click(await screen.findByText('Back to transfers'))
    expect(await screen.findByText('Family')).toBeVisible()
    expect(view.commands.some(command => command.operation === 'importCollection' && command.args.uid === 'cal9')).toBe(false)
    expect(takeImportTarget()).toBeNull()
    cleanup()
    setImportTarget({ type: 'contacts', uid: 'book', name: 'Friends' })
    installTransfers(['calendar'])
    expect(await screen.findByText('Family')).toBeVisible()
    expect(screen.queryByText('Back to transfers')).toBeNull()
  })

  it('discards a pending offer on account change', async () => {
    const epoch = bumpAccountEpoch()
    expect(acceptGuideOffer(epoch)).toBe(true)
    bumpAccountEpoch()
    expect(acceptGuideOffer(epoch)).toBe(false)
    installTransfers([])
    expect(await screen.findByText('Get started')).toBeVisible()
    expect(screen.queryByText('Bring your data')).toBeNull()
  })

  it('asks for no transfer list with the web app home disabled', async () => {
    const bridge = installBirthdays(() => ({ enabled: false, blockedBy: null }))
    renderSettings('transfers')
    expect(await screen.findByText('Unavailable')).toBeVisible()
    expect(bridge.commands.some(command => command.operation === 'readTransfers')).toBe(false)
  })

  it('asks once for the transfer list and again only on request after a failure', async () => {
    let fail = true
    const bridge = new FakeBridge(command => {
      if (command.operation === 'readTransfers' && fail) return bridge.reply({ version: 1, id: command.id, ok: false, error: 'unavailable' })
      bridge.reply({ version: 1, id: command.id, ok: true, result: command.operation === 'readDeviceSettings' ? device
        : command.operation === 'readAccountSettings' ? { ...account, useWebHome: true } : { ready: [], more: false, collections: [] } })
    })
    install(bridge)
    renderSettings('transfers')
    const retry = await screen.findByRole('button', { name: 'Retry' })
    const reads = () => bridge.commands.filter(command => command.operation === 'readTransfers').length
    expect(reads()).toBe(1)
    fail = false
    fireEvent.click(retry)
    expect(await screen.findByText('Exports need Android sync.')).toBeVisible()
    expect(reads()).toBe(2)
  })

  it('adds a type whose first sync ends while the page is open', async () => {
    const ready: AndroidSettingsResult<'readTransfers'>['ready'] = ['calendar', 'contacts']
    installTransfers(ready)
    expect(await screen.findByText('ZIP unavailable. Missing Android sync for Tasks.')).toBeVisible()
    ready.push('tasks')
    fireEvent(window, new Event('systemsyncchange'))
    expect(await screen.findByRole('button', { name: /ZIP/ })).toBeVisible()
    expect(screen.queryByText(/ZIP unavailable/)).toBeNull()
  })

  /** Like Android: answers with what was ready when asked, and refuses a second list read while one is open. */
  function installSlowTransfers() {
    const ready: AndroidSettingsResult<'readTransfers'>['ready'] = ['calendar', 'contacts']
    const open: (() => void)[] = []
    const state = { ready, open, refused: 0, reads: 0 }
    const bridge = new FakeBridge(command => {
      const reply = (result: unknown) => bridge.reply({ version: 1, id: command.id, ok: true, result })
      if (command.operation !== 'readTransfers') {
        reply(command.operation === 'readDeviceSettings' ? device
          : command.operation === 'readAccountSettings' ? { ...account, useWebHome: true }
            : command.operation === 'readGuideStatus' ? { state: 'idle' } : null)
        return
      }
      if (open.length) {
        state.refused++
        bridge.reply({ version: 1, id: command.id, ok: false, error: 'unavailable' })
        return
      }
      state.reads++
      const { offset } = command.args
      const result = {
        ready: [...ready], more: !offset,
        collections: [{ type: 'calendar', name: offset ? 'Birthdays' : 'Family', uid: `cal${offset}`, writable: true }],
      }
      open.push(() => { open.length = 0; reply(result) })
    })
    install(bridge)
    renderSettings('transfers')
    return state
  }
  const answer = async (state: ReturnType<typeof installSlowTransfers>) => {
    await waitFor(() => expect(state.open).toHaveLength(1))
    await act(async () => state.open[0]())
  }
  const syncChanged = () => fireEvent(window, new Event('systemsyncchange'))

  it.each(['before the list is shown', 'during another page read', 'during a reread'])('keeps a first sync that ends %s', async moment => {
    const state = installSlowTransfers()
    if (moment !== 'before the list is shown') {
      await answer(state)
      expect(await screen.findByText('ZIP unavailable. Missing Android sync for Tasks.')).toBeVisible()
      if (moment === 'during a reread') syncChanged()
      else fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    }
    await waitFor(() => expect(state.open).toHaveLength(1))
    state.ready.push('tasks')
    syncChanged()
    syncChanged()
    await answer(state)
    await answer(state)
    expect(await screen.findByRole('button', { name: /ZIP/ })).toBeVisible()
    expect(screen.queryByText(/ZIP unavailable/)).toBeNull()
    expect(state).toMatchObject({ refused: 0, open: [] })
  })

  it('lets a page turn wait for a reread and stops reading when nothing changed', async () => {
    const state = installSlowTransfers()
    await answer(state)
    await screen.findByText('ZIP unavailable. Missing Android sync for Tasks.')
    syncChanged()
    await waitFor(() => expect(state.open).toHaveLength(1))
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    await answer(state)
    await answer(state)
    expect(await screen.findByRole('group', { name: 'Birthdays' })).toBeVisible()
    // The page turn replaced the reread, so the change is read once more for the new page.
    await answer(state)
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)) })
    expect(state).toMatchObject({ reads: 4, refused: 0, open: [] })
    expect(screen.getByRole('group', { name: 'Birthdays' })).toBeVisible()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('reads the list again after leaving the app during a reread, which Android never answers', async () => {
    const state = installSlowTransfers()
    await answer(state)
    await screen.findByText('ZIP unavailable. Missing Android sync for Tasks.')
    syncChanged()
    await waitFor(() => expect(state.open).toHaveLength(1))
    state.open.length = 0
    fireEvent(window, new Event('focus'))
    await waitFor(() => expect(state.reads).toBe(3), { timeout: 5000 })
    await answer(state)
    expect(await screen.findByText('ZIP unavailable. Missing Android sync for Tasks.')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled()
    // The abandoned read must not hold back the next change either.
    state.ready.push('tasks')
    syncChanged()
    await answer(state)
    expect(await screen.findByRole('button', { name: /ZIP/ })).toBeVisible()
    expect(state).toMatchObject({ refused: 0, open: [] })
  })

  it('withholds partial ZIPs and limits read-only collections to export', async () => {
    const bridge = installTransfers(['calendar'])
    expect(await screen.findByText('ZIP unavailable. Missing Android sync for Contacts, Tasks.')).toBeVisible()
    expect(screen.queryByRole('button', { name: /ZIP/ })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    expect(await screen.findByRole('group', { name: 'Birthdays' })).toHaveTextContent('Calendar')
    expect(screen.queryByRole('button', { name: 'Import' })).toBeNull()
    expect(bridge.commands.at(-1)).toMatchObject({ operation: 'readTransfers', args: { offset: 6 } })
    fireEvent.click(screen.getByRole('button', { name: 'Previous' }))
    expect(await screen.findByRole('group', { name: 'Family' })).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    await screen.findByRole('group', { name: 'Birthdays' })
    // Returning from Android rereads the list from its first page.
    fireEvent(window, new Event('focus'))
    expect(await screen.findByRole('group', { name: 'Family' })).toBeVisible()
  })

  it('keeps source selection in Transfers without starting a copy or opening a provider', async () => {
    const bridge = installTransfers(['calendar'])
    fireEvent.click(await screen.findByRole('button', { name: 'Import' }))
    expect(await screen.findByRole('button', { name: 'From a file (ICS)' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'From an account on this phone' })).toBeVisible()
    expect(bridge.commands.at(-1)).toMatchObject({ operation: 'readGuideStatus', args: { type: 'calendar', uid: 'cal1' } })
    expect(bridge.commands.some(command => command.operation === 'importCollection')).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Back to transfers' }))
    expect(await screen.findByRole('group', { name: 'Family' })).toBeVisible()
  })

  it.each([
    ['Export', 'exportData', { type: 'calendar', uid: 'cal1' }],
    ['Contacts (VCF)', 'exportData', { type: 'contacts' }],
    ['Tasks (ICS)', 'exportData', { type: 'tasks' }],
    ['Calendars, tasks and contacts (ZIP)', 'exportData', { type: 'zip' }],
  ] as const)('opens %s once with only the native selection', async (label, operation, args) => {
    const bridge = installTransfers(['calendar', 'tasks', 'contacts'])
    const button = await screen.findByRole('button', { name: label })
    await act(async () => {
      fireEvent.click(button)
      fireEvent.click(button)
    })
    const launches = bridge.commands.filter(command => command.operation === operation)
    expect(launches).toHaveLength(1)
    expect(launches[0].args).toEqual(args)
  })

  const preview = '1cbdac1d-b7c7-4665-89d7-6aa745cbcdb0'
  it('reviews current and recovered failures without letting the page supply sync evidence', async () => {
    const ticket = 'e688ca09-b45f-4c12-930f-184a3f237dcb'
    const failures = [{ ticket, service: 'calendar', recent: false }, { ticket: preview, service: 'notes', recent: true }]
    const bridge = new FakeBridge(command => {
      const result = command.operation === 'readDeviceSettings' ? device
        : command.operation === 'readAccountSettings' ? { ...healthy, repairs: { ...repairs, failures } }
        : command.operation === 'readReportPreview' ? command.args.offset === 0
          ? { preview, text: 'Diagnostics', more: true } : { preview, text: 'Reviewed history', history: true, more: false }
        : command.operation === 'useReport' ? { status: 'copied' } : null
      bridge.reply({ version: 1, id: command.id, ok: true, result })
    })
    install(bridge)
    renderSettings()
    await screen.findByText('Report recent failure · Notes')
    fireEvent.click(screen.getByRole('button', { name: 'Report this failure · Calendar' }))
    await screen.findByText('Reviewed history')
    expect(screen.getByLabelText('Summary')).toHaveValue('Calendar sync failed')
    expect(screen.getByLabelText('Description (optional)')).not.toBeRequired()
    expect(bridge.commands.at(-1)?.args).toEqual({ scope: 'report', preview, offset: 11, failure: ticket })
    fireEvent.click(screen.getByRole('switch', { name: 'Include diagnostic info' }))
    expect(screen.getByText('Reviewed history')).toBeVisible()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Copy' })) })
    expect(bridge.commands.at(-1)?.args).toEqual({ preview, action: 'copy', kind: 'problem',
      summary: 'Calendar sync failed', description: '', email: '', include: false, includeSync: true })
    fireEvent.click(screen.getByRole('switch', { name: 'Include this sync failure and recent sync history' }))
    expect(screen.queryByText('Reviewed history')).toBeNull()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Copy' })) })
    expect(bridge.commands.at(-1)?.args).toMatchObject({ includeSync: false })
  })

  function installReports() {
    const bridge = new FakeBridge(command => {
      const result = command.operation === 'readDeviceSettings' ? device
        : command.operation === 'readAccountSettings' ? account
        : command.operation === 'readReportPreview' ? command.args.offset === 0
          ? { preview, text: 'Frozen ', more: true } : { preview, text: 'snapshot', more: false }
        : command.operation === 'useReport' && command.args.action === 'send' ? { status: 'unconfirmed' }
        : command.operation === 'useReport' || command.operation === 'useDebugInfo'
          ? { status: command.args.action === 'copy' ? 'copied' : 'opened' } : null
      bridge.reply({ version: 1, id: command.id, ok: true, result })
    })
    install(bridge)
    return bridge
  }

  it('keeps Help links and opens credits without a report', async () => {
    const bridge = installReports()
    renderSettings('help')
    expect(await screen.findByText('0.5.26-beta')).toBeVisible()
    expect(screen.getByRole('link', { name: 'Guide' })).toHaveAttribute('href', 'https://docs.silentsuite.io/user-guide/apps/android')
    expect(screen.getByRole('link', { name: 'FAQ' })).toHaveAttribute('href', 'https://docs.silentsuite.io/user-guide/faq')
    expect(screen.getByRole('link', { name: 'FAQ' })).toHaveAttribute('rel', 'noreferrer')
    expect(screen.getByRole('link', { name: 'Source code' })).toHaveAttribute('href', 'https://github.com/silentsuite-io/silentsuite')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Credits and licenses' })) })
    expect(bridge.commands[2]).toMatchObject({ operation: 'readCredits', args: {} })
  })

  it('keeps edits after a failed focus refresh and dismisses on account mismatch', async () => {
    let refresh: 'ok' | 'failed' | 'stale' = 'ok'
    const bridge = new FakeBridge(command => {
      if (command.operation === 'readAccountSettings' && refresh !== 'ok') {
        bridge.reply({ version: 1, id: command.id, ok: false, error: refresh })
        return
      }
      const result = command.operation === 'readDeviceSettings' ? device
        : command.operation === 'readAccountSettings' ? account
        : command.operation === 'readReportPreview' ? { preview, text: 'Frozen snapshot', more: false } : null
      bridge.reply({ version: 1, id: command.id, ok: true, result })
    })
    install(bridge)
    renderSettings('help')
    await screen.findByText('0.5.26-beta')
    fireEvent.click(screen.getByRole('button', { name: 'Report a problem' }))
    await screen.findByText('Frozen snapshot')
    fireEvent.change(screen.getByLabelText('Summary'), { target: { value: 'Unfinished' } })
    refresh = 'failed'
    await act(async () => { fireEvent(window, new Event('focus')) })
    expect(screen.getByLabelText('Summary')).toHaveValue('Unfinished')
    refresh = 'ok'
    await act(async () => { fireEvent(window, new Event('focus')) })
    expect(screen.getByLabelText('Summary')).toHaveValue('Unfinished')
    refresh = 'stale'
    await act(async () => { fireEvent(window, new Event('focus')) })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(bridge.commands.some(c => c.operation === 'useReport')).toBe(false)
  })

  it('mirrors edits to the activity and forgets the draft on explicit close', async () => {
    const original = useAuthStore.getState().user
    useAuthStore.setState({ user: { id: 'one', email: 'one@example.org', planId: null, emailVerified: true } })
    const bridge = installReports()
    const view = renderSettings('help')
    try {
      await screen.findByText('0.5.26-beta')
      fireEvent.click(screen.getByRole('button', { name: 'Report a problem' }))
      await screen.findByText('Frozen snapshot')
      fireEvent.change(screen.getByLabelText('Summary'), { target: { value: 'Unfinished' } })
      const saved = bridge.commands.at(-1)
      if (saved?.operation !== 'saveReportDraft') throw new Error('No draft saved')
      expect(JSON.parse(saved.args.text)).toMatchObject({ summary: 'Unfinished', kind: 'problem' })
      // Android Back asks first; the X closes.
      fireEvent(screen.getByRole('dialog'), new Event('cancel', { cancelable: true }))
      const question = screen.getByRole('dialog', { name: 'Discard changes?' })
      expect(bridge.commands.at(-1)).toEqual(saved)
      fireEvent.click(within(question).getByRole('button', { name: 'Cancel' }))
      expect(screen.getByLabelText('Summary')).toHaveValue('Unfinished')
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Close' })) })
      expect(bridge.commands.at(-1)).toMatchObject({ operation: 'saveReportDraft', args: { text: '' } })
      expect(bridge.commands.some(c => c.operation === 'useReport')).toBe(false)
    } finally {
      view.unmount()
      useAuthStore.setState({ user: original })
    }
  })

  it('restores a locked feature draft without resubmitting or exposing it after an account switch', async () => {
    const original = useAuthStore.getState().user
    const user = { id: 'one', email: 'one@example.org', planId: null, emailVerified: true }
    useAuthStore.setState({ user })
    const text = JSON.stringify({ kind: 'feature', include: false, summary: 'Saved', description: 'Details', email: '' })
    const bridge = new FakeBridge(command => {
      const result = command.operation === 'readDeviceSettings' ? device
        : command.operation === 'readAccountSettings' ? account
        : command.operation === 'readReportDraft' && JSON.parse(command.args.owner)[0] === user.id ? { text, more: false, locked: true }
        : command.operation === 'readReportPreview' ? { preview, text: 'Frozen snapshot', more: false } : null
      bridge.reply({ version: 1, id: command.id, ok: true, result })
    })
    install(bridge)
    const view = renderSettings('help')
    try {
      expect(await screen.findByLabelText('Summary')).toHaveValue('Saved')
      expect(screen.getByLabelText('Description')).toBeDisabled()
      expect(screen.queryByRole('button', { name: 'Send' })).toBeNull()
      expect(bridge.commands.some(c => c.operation === 'useReport' || c.operation === 'saveReportDraft')).toBe(false)
      await act(async () => { useAuthStore.setState({ user: { ...user, id: 'two', email: 'two@example.org' } }) })
      expect(screen.queryByRole('dialog')).toBeNull()
    } finally {
      view.unmount()
      useAuthStore.setState({ user: original })
    }
  })

  it('names validation fields, keeps Send on preflight refusal and explains missing mail apps', async () => {
    let refused = false
    const bridge = new FakeBridge(command => {
      if (command.operation === 'useReport' && refused) {
        bridge.reply({ version: 1, id: command.id, ok: false, error: 'unavailable' })
        return
      }
      const result = command.operation === 'readDeviceSettings' ? device
        : command.operation === 'readAccountSettings' ? account
        : command.operation === 'readReportPreview' ? { preview, text: 'Frozen snapshot', more: false }
        : command.operation === 'useReport' && command.args.action === 'email' ? { status: 'noMail' }
        : { status: 'tooLong', field: 'SUMMARY' }
      bridge.reply({ version: 1, id: command.id, ok: true, result })
    })
    install(bridge)
    renderSettings('help')
    await screen.findByText('0.5.26-beta')
    fireEvent.click(screen.getByRole('button', { name: 'Report a problem' }))
    await screen.findByText('Frozen snapshot')
    const send = screen.getByRole('button', { name: 'Send' })
    fireEvent.click(send)
    expect(await screen.findByRole('alert')).toHaveTextContent('Summary — This is too long.')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Email instead' })) })
    expect(screen.getByRole('alert')).toHaveTextContent('No email app is available. Use Copy instead.')
    refused = true
    await act(async () => { fireEvent.click(send) })
    expect(send).toBeEnabled()
  })

  it('edits a full-length draft locally and never retries an unconfirmed send, even after Copy', async () => {
    const bridge = installReports()
    renderSettings('help')
    await screen.findByText('0.5.26-beta')
    fireEvent.click(screen.getByRole('button', { name: 'Report a problem' }))
    expect(await screen.findByText('Frozen snapshot')).toBeVisible()
    const description = '😀'.repeat(4000)
    fireEvent.change(screen.getByLabelText('Summary'), { target: { value: 'Example' } })
    fireEvent.change(screen.getByLabelText('Description'), { target: { value: description } })
    fireEvent.click(screen.getByRole('switch', { name: 'Include diagnostic info' }))
    expect(screen.queryByText('Frozen snapshot')).toBeNull()
    expect(bridge.commands.slice(2).map(c => c.operation)).toEqual(['readReportPreview', 'readReportPreview'])
    const send = screen.getByRole('button', { name: 'Send' })
    await act(async () => { fireEvent.click(send); fireEvent.click(send) })
    expect(bridge.commands.filter(c => c.operation === 'useReport')).toHaveLength(1)
    expect(bridge.commands.at(-1)?.args).toEqual({ preview, action: 'send', kind: 'problem', summary: 'Example', description, email: '', include: false })
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }))
    await screen.findByText('Copied')
    expect(screen.queryByRole('button', { name: 'Send' })).toBeNull()
  })

  it('defaults feature requests to no diagnostics and excludes reply email from email drafts', async () => {
    const bridge = installReports()
    renderSettings('help')
    await screen.findByText('0.5.26-beta')
    fireEvent.click(screen.getByRole('button', { name: 'Feature request' }))
    expect(screen.getByRole('switch', { name: 'Include diagnostic info' })).not.toBeChecked()
    fireEvent.change(screen.getByLabelText('Reply email (optional)'), { target: { value: 'reply@example.org' } })
    const email = screen.getByRole('button', { name: 'Email instead' })
    await waitFor(() => expect(email).toBeEnabled())
    await act(async () => { fireEvent.click(email) })
    expect(bridge.commands.at(-1)?.args).toMatchObject({ preview, action: 'email', kind: 'feature', email: '', include: false })
  })

  it('sends the log with one tap only while it is written, and shares it when that fails', async () => {
    let logToFile = false
    let delivered = false
    const bridge = new FakeBridge(command => bridge.reply(command.operation === 'sendLog'
      ? delivered ? { version: 1, id: command.id, ok: true, result: { reference: 'K7Q-4MX' } }
        : { version: 1, id: command.id, ok: false, error: 'failed' }
      : { version: 1, id: command.id, ok: true,
      result: command.operation === 'readDeviceSettings' ? { ...device, logToFile }
        : command.operation === 'readAccountSettings' ? account
        : command.operation === 'readHapticFeedback' ? { phoneEnabled: false } : null }))
    install(bridge)
    renderSettings('diagnostics')
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Log to file' })).toBeEnabled())
    expect(screen.queryByRole('button', { name: 'Send log' })).toBeNull()
    logToFile = true
    act(() => { window.dispatchEvent(new Event('focus')) })
    const send = await screen.findByRole('button', { name: 'Send log' })
    expect(screen.getByText(/Goes to SilentSuite support/)).toBeVisible()
    expect(screen.queryByText(/not end-to-end encrypted/)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Details' }))
    expect(screen.getByText(/through Cloudflare .*Resend.*not end-to-end encrypted/)).toBeVisible()
    expect(bridge.commands.some(command => command.operation === 'sendLog')).toBe(false)
    fireEvent.click(send)
    expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t confirm that the log was sent.')
    fireEvent.click(screen.getByRole('button', { name: 'Share log' }))
    await waitFor(() => expect(bridge.commands).toContainEqual(expect.objectContaining({ operation: 'shareLog', args: {} })))
    delivered = true
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('Sent · Reference: K7Q-4MX')).toBeVisible()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(bridge.commands.filter(command => command.operation === 'sendLog')).toHaveLength(2)
  })

  it('offers the log in a problem report where one exists, and shows the reference code', async () => {
    for (const log of [true, false]) {
      const bridge = new FakeBridge(command => bridge.reply({ version: 1, id: command.id, ok: true,
        result: command.operation === 'readDeviceSettings' ? device
          : command.operation === 'readAccountSettings' ? account
          : command.operation === 'readReportPreview' ? { preview, text: 'Frozen snapshot', more: false, ...(log && { log }) }
          : command.operation === 'useReport' ? { status: 'sent', reference: 'K7Q-4MX' } : null }))
      install(bridge)
      const view = renderSettings('help')
      await screen.findByText('0.5.26-beta')
      fireEvent.click(screen.getByRole('button', { name: 'Report a problem' }))
      await screen.findByText('Frozen snapshot')
      const form = within(screen.getByRole('dialog'))
      const include = screen.queryByRole('switch', { name: 'Include log' })
      if (log) expect(include).toBeChecked()
      else expect(include).toBeNull()
      if (log) {
        fireEvent.click(form.getByRole('button', { name: 'Feature request' }))
        expect(include).not.toBeChecked()
        fireEvent.click(form.getByRole('button', { name: 'Problem' }))
        expect(include).toBeChecked()
      }
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Send' })) })
      expect(screen.getByText('Thanks, your report was sent. Reference: K7Q-4MX')).toBeVisible()
      expect(bridge.commands.at(-1)?.args.includeLog).toBe(log ? true : undefined)
      view.unmount()
    }
  })

  it.each([['Debug info', 'debug'], ['Sync diagnostics', 'scheduling']])('previews %s before sharing only its native snapshot', async (label, scope) => {
    const bridge = installReports()
    renderSettings('diagnostics')
    const open = screen.getByRole('button', { name: label })
    await waitFor(() => expect(open).toBeEnabled())
    fireEvent.click(open)
    expect(await screen.findByText('Frozen snapshot')).toBeVisible()
    expect(bridge.commands.at(-1)?.args).toEqual({ scope, preview, offset: 7 })
    expect(Boolean(screen.queryByRole('button', { name: 'Copy' }))).toBe(scope === 'debug')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Share' })) })
    expect(bridge.commands.at(-1)).toMatchObject({ operation: 'useDebugInfo', args: { preview, action: 'share' } })
  })

  it('reviews current and earlier web data and sends only the selected offer for native confirmation', async () => {
    const offers = [crypto.randomUUID(), crypto.randomUUID()]
    const bridge = new FakeBridge(command => {
      if (command.operation === 'confirmWebDataDeletion') {
        bridge.reply({ version: 1, id: command.id, ok: false, error: 'cancelled' })
        return
      }
      const result = command.operation === 'readDeviceSettings' ? device
        : command.operation === 'reviewWebAppData' ? {
          offer: offers[command.args.offset], notes: command.args.offset === 0,
          kept: command.args.offset === 1, more: command.args.offset === 0,
        } : { ...account, hasEarlierWebData: true }
      bridge.reply({ version: 1, id: command.id, ok: true, result })
    })
    install(bridge)
    renderSettings('android-home')
    const review = screen.getByRole('button', { name: 'Review web app data' })
    await waitFor(() => expect(review).toBeEnabled())
    fireEvent.click(review)
    expect(await screen.findByText(/unsynced changes.*Notes/)).toBeVisible()
    expect(screen.getByRole('link', { name: 'Open to sync first' })).toHaveAttribute('href', '/calendar')
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    expect(await screen.findByText('Earlier sign-in 1')).toBeVisible()
    expect(screen.getByText(/must first delete the current/)).toBeVisible()
    expect(screen.queryByRole('link', { name: 'Open to sync first' })).toBeNull()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Delete earlier data' })) })
    expect(bridge.commands.at(-1)).toMatchObject({ operation: 'confirmWebDataDeletion', args: { offer: offers[1] } })
    fireEvent.click(screen.getByRole('button', { name: 'Keep for now' }))
    expect(screen.queryByText('Earlier sign-in 1')).toBeNull()
    expect(bridge.commands.filter(c => c.operation === 'confirmWebDataDeletion')).toHaveLength(1)
  })

  it('keeps background refresh under Sync and reaches the web app data from Diagnostics', async () => {
    const bridge = new FakeBridge(command => bridge.reply({ version: 1, id: command.id, ok: true,
      result: command.operation === 'readDeviceSettings' ? device : { ...account, useWebHome: true, backgroundRefresh: true } }))
    install(bridge)
    const view = renderSettings('sync')
    expect(await screen.findByRole('switch', { name: 'Background refresh' })).toBeChecked()
    view.unmount()
    renderSettings('diagnostics')
    expect(await screen.findByRole('link', { name: 'Review web app data' })).toHaveAttribute('href', expect.stringMatching(/^\/settings\/android\/?#android-home$/))
  })

  it('reads complete APK notices on demand as text and leaves links to the system browser', async () => {
    const first = 'First 📄 <img src="https://example.org/a"> '
    const website = 'https://example.org/project'
    const bridge = new FakeBridge(command => {
      const result = command.operation === 'readDeviceSettings' ? device
        : command.operation === 'readAccountSettings' ? account
        : command.operation === 'readCredits' ? {
          warranty: 'No warranty', components: [{ title: 'Example 1.0', copyright: 'Authors', website }],
        }
        : command.operation === 'readLicense' && command.args.offset === 0 ? { text: first, more: true }
        : { text: 'Last line. http://fsf.org/', more: false }
      bridge.reply({ version: 1, id: command.id, ok: true, result })
    })
    install(bridge)
    renderSettings('help')
    const entry = screen.getByRole('button', { name: 'Credits and licenses' })
    await waitFor(() => expect(entry).toBeEnabled())
    expect(bridge.commands.some(c => c.operation === 'readCredits')).toBe(false)
    fireEvent.click(entry)
    const dialog = screen.getByRole('dialog', { name: 'Credits and licenses' })
    fireEvent.click(await screen.findByRole('button', { name: 'Example 1.0', expanded: false }))
    await waitFor(() => expect(dialog).toHaveTextContent(first + 'Last line.'))
    expect(dialog).toHaveTextContent('No warranty')
    expect(dialog).toHaveTextContent('© Authors')
    expect(dialog.querySelector('img')).toBeNull()
    expect(screen.getByRole('link', { name: website })).toHaveAttribute('rel', 'noreferrer')
    expect(screen.getByRole('link', { name: 'http://fsf.org/' })).toHaveAttribute('href', 'https://fsf.org/')
    expect(bridge.commands.filter(c => c.operation === 'readLicense').map(c => c.args))
      .toEqual([{ index: 0, offset: 0 }, { index: 0, offset: first.length }])
    fireEvent(screen.getByRole('dialog'), new Event('cancel'))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(entry).toHaveFocus()
  })

  it('ignores a previous notice after switching and retries an unreadable notice from the start', async () => {
    let pending = ''
    let failed = false
    const bridge = new FakeBridge(command => {
      if (command.operation === 'readLicense') {
        if (command.args.index === 0) { pending = command.id; return }
        if (!failed) {
          failed = true
          bridge.reply({ version: 1, id: command.id, ok: false, error: 'unavailable' })
          return
        }
      }
      const result = command.operation === 'readDeviceSettings' ? device
        : command.operation === 'readAccountSettings' ? account
        : command.operation === 'readCredits' ? {
          warranty: 'No warranty', components: ['One', 'Two'].map(title => ({
            title, website: 'https://example.org/', copyright: 'Authors',
          })),
        } : { text: 'Second notice', more: false }
      bridge.reply({ version: 1, id: command.id, ok: true, result })
    })
    install(bridge)
    renderSettings('help')
    const entry = screen.getByRole('button', { name: 'Credits and licenses' })
    await waitFor(() => expect(entry).toBeEnabled())
    fireEvent.click(entry)
    fireEvent.click(await screen.findByRole('button', { name: 'One' }))
    await waitFor(() => expect(pending).not.toBe(''))
    fireEvent.click(screen.getByRole('button', { name: 'Two' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Second notice')).toBeVisible()
    await act(async () => bridge.reply({ version: 1, id: pending, ok: true, result: { text: 'Stale', more: true } }))
    expect(screen.queryByText('Stale')).toBeNull()
    expect(bridge.commands.filter(c => c.operation === 'readLicense').map(c => c.args))
      .toEqual([{ index: 0, offset: 0 }, { index: 1, offset: 0 }, { index: 1, offset: 0 }])
  })

  it('offers provider setup in Import without enabling Android calendar access', async () => {
    const bridge = installTransfers([])
    expect(await screen.findByRole('heading', { name: 'Connected calendars' })).toBeVisible()
    await waitFor(() => expect(bridge.commands.some(command => command.operation === 'readTransfers')).toBe(true))
    expect(screen.queryByRole('switch', { name: /connected calendars/i })).toBeNull()
    expect(bridge.commands.every(command => command.operation.startsWith('read'))).toBe(true)
  })

  it('keeps the Android calendar opt-in separate in Sync and verifies the updated snapshot', async () => {
    let enabled = false
    const bridge = new FakeBridge(command => {
      if (command.operation === 'setConnectedCalendarsEnabled') enabled = command.args.enabled
      const result = command.operation === 'readDeviceSettings' ? device
        : command.operation === 'readAccountSettings' ? { ...account, connectedCalendarsEnabled: enabled }
        : command.operation === 'readBirthdaysState' ? { enabled: false, blockedBy: null } : null
      bridge.reply({ version: 1, id: command.id, ok: true, result })
    })
    install(bridge)
    const extras = renderSettings('extras')
    expect(screen.queryByRole('switch', { name: 'Connected calendars' })).toBeNull()
    extras.unmount()
    renderSettings('sync')
    const toggle = screen.getByRole('switch', { name: 'Sync connected calendars to Android' })
    await waitFor(() => expect(toggle).toBeEnabled())
    expect(toggle).not.toBeChecked()
    fireEvent.click(toggle)
    await waitFor(() => expect(toggle).toBeChecked())
    expect(enabled).toBe(true)
  })

  it('opens device recovery without a store or account argument even when this account is clear', async () => {
    const bridge = new FakeBridge(command => {
      const result = command.operation === 'readDeviceSettings' ? device
        : command.operation === 'readAccountSettings' ? { ...account, hasUnsyncedNotes: false } : null
      bridge.reply({ version: 1, id: command.id, ok: true, result })
    })
    install(bridge)
    renderSettings('notes')
    const entry = screen.getByRole('button', { name: 'Unsynced Notes' })
    await waitFor(() => expect(entry).toBeEnabled())
    fireEvent.click(entry)
    await waitFor(() => expect(bridge.commands).toContainEqual(
      expect.objectContaining({ operation: 'openUnsyncedNotes', args: {} })))
  })

  it('reads the Android language independently of the web locale and writes only from Appearance', async () => {
    let language: AndroidDeviceSettings['appLanguage'] = 'system'
    const bridge = new FakeBridge(command => {
      if (command.operation === 'setAppLanguage') language = command.args.language
      const result = command.operation === 'readDeviceSettings' ? { ...device, appLanguage: language }
        : command.operation === 'readAccountSettings' ? account : null
      bridge.reply({ version: 1, id: command.id, ok: true, result })
    })
    install(bridge)
    const cookie = document.cookie
    const view = renderSettings('appearance')
    const trigger = screen.getByRole('button', { name: 'Language' })
    await waitFor(() => expect(trigger).toHaveAccessibleDescription('System'))
    fireEvent.click(trigger)
    expect(screen.getByRole('button', { name: 'System', pressed: true })).toHaveFocus()
    fireEvent(screen.getByRole('dialog'), new Event('cancel'))
    expect(trigger).toHaveFocus()
    expect(bridge.commands.some(command => command.operation === 'setAppLanguage')).toBe(false)

    for (const label of ['Deutsch', 'Italiano', 'Русский', 'English', 'System']) {
      choose(trigger, label)
      await waitFor(() => expect(trigger).toHaveAccessibleDescription(label))
    }
    expect(bridge.commands.filter(command => command.operation === 'setAppLanguage').map(command => command.args))
      .toEqual([{ language: 'de' }, { language: 'it' }, { language: 'ru' }, { language: 'en' }, { language: 'system' }])
    expect(document.cookie).toBe(cookie)

    // The OS language picker can change the override while the app is in the background.
    language = 'de'
    fireEvent.focus(window)
    await waitFor(() => expect(trigger).toHaveAccessibleDescription('Deutsch'))
    view.unmount()
    renderSettings('sync')
    expect(screen.queryByRole('button', { name: 'Language' })).toBeNull()
  })

  it('offers no Notes editor choice in the web home, and only sending while changes wait', async () => {
    let settings = { ...account, useWebHome: true, notesEditor: 'native', notesEnabled: true, widgetsEnabled: true }
    const bridge = new FakeBridge(command => bridge.reply({ version: 1, id: command.id, ok: true,
      result: command.operation === 'readDeviceSettings' ? device
        : command.operation === 'readAccountSettings' ? settings : null }))
    install(bridge)
    window.history.replaceState(null, '', '/settings/android/#notes')
    onTestFinished(() => {
      act(() => publishAndroidNotesOwner('native', () => null))
      window.history.replaceState(null, '', '/')
    })
    replace.mockClear()
    renderSettings('notes')
    expect(await screen.findByText('Changes from the Android editor are sent first. Then Notes opens here.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Notes editor' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Sync now' }))
    await waitFor(() => expect(bridge.commands).toContainEqual(expect.objectContaining({ operation: 'syncNativeNotesForHandoff' })))

    settings = { ...settings, notesEditor: 'web' }
    act(() => { window.dispatchEvent(new Event('focus')) })
    await waitFor(() => expect(screen.queryByRole('switch', { name: 'Android notes' })).toBeNull())
    expect(screen.queryByRole('button', { name: 'Sync now' })).toBeNull()
    // The note widgets keep the network choice for their own copy.
    expect(screen.getByRole('button', { name: 'Automatic sync' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: 'Manual sync' })).toBeNull()
    expect(replace).not.toHaveBeenCalled()
    act(() => publishAndroidNotesOwner('web', () => 'verified'))
    expect(replace).toHaveBeenCalledWith('/notes/')
  })

  it('waits for the current Android command before allowing a theme change', async () => {
    const bridge = new FakeBridge(command => {
      if (command.operation === 'openNotificationSettings') return
      const result = command.operation === 'readDeviceSettings' ? device
        : command.operation === 'readAccountSettings' ? account : null
      bridge.reply({ version: 1, id: command.id, ok: true, result })
    })
    install(bridge)
    renderSettings('appearance')
    const notifications = screen.getByRole('button', { name: 'Notifications' })
    await waitFor(() => expect(notifications).toBeEnabled())
    fireEvent.click(notifications)
    const pending = bridge.commands.at(-1)!
    expect(pending.operation).toBe('openNotificationSettings')
    const theme = screen.getByRole('button', { name: 'Theme' })
    expect(theme).toBeDisabled()
    await act(async () => bridge.reply({ version: 1, id: pending.id, ok: true, result: null }))
    expect(theme).toBeEnabled()
    choose(theme, 'Dark')
    expect(setTheme).toHaveBeenLastCalledWith('dark')
    expect(bridge.commands.filter(command => command.operation === 'setTheme')).toHaveLength(1)
  })

  it('sets the theme of the app and of Android with one choice, and of the app alone without Android', async () => {
    const view = renderSettings('appearance')
    expect(screen.getByRole('button', { name: 'Language' })).toBeDisabled()
    choose(screen.getByRole('button', { name: 'Theme' }), 'Light')
    expect(setTheme).toHaveBeenLastCalledWith('light')
    view.unmount()
    const bridge = installBirthdays(() => ({ enabled: false, blockedBy: null }))
    renderSettings('appearance')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Notifications' })).toBeEnabled())
    choose(screen.getByRole('button', { name: 'Theme' }), 'Dark')
    expect(setTheme).toHaveBeenLastCalledWith('dark')
    expect(bridge.commands.find(command => command.operation === 'setTheme')?.args).toEqual({ mode: 'dark' })
  })

  it('opens Import from connected calendar links', () => {
    expect(androidSettingsTopic('#caldav-connections')).toBe('transfers')
    expect(androidSettingsTopic('#connected-calendars')).toBe('transfers')
    expect(androidSettingsTopic('#extras')).toBe('extras')
  })

  it('reads the new topic even when a birthday change is pending', async () => {
    const bridge = installBirthdays(() => ({ enabled: false, blockedBy: null }))
    function open(hash: string) {
      window.history.replaceState(null, '', '/settings/android/' + hash)
      fireEvent(window, new Event('hashchange'))
    }
    try {
      open('#extras')
      render(
        <NextIntlClientProvider locale="en" messages={getMessagesForLocale('en')}>
          <AndroidSettingsTopicPage />
        </NextIntlClientProvider>,
      )
      const birthdays = () => screen.getByRole('switch', { name: 'Birthdays calendar' })
      await waitFor(() => expect(birthdays()).toBeEnabled())
      fireEvent.click(birthdays())
      expect(bridge.commands.at(-1)?.operation).toBe('setBirthdaysEnabled')
      open('#appearance')
      await waitFor(() => expect(screen.getByRole('switch', { name: 'Notify about changes' })).toBeEnabled())
      expect(bridge.commands.some(command => command.operation === 'readReminders')).toBe(true)
      open('#extras')
      await waitFor(() => expect(birthdays()).toBeEnabled())
      expect(bridge.commands.filter(command => command.operation === 'readBirthdaysState')).toHaveLength(2)
    } finally {
      window.history.replaceState(null, '', '/')
    }
  })

  it('keeps network and diagnostics together on the legacy advanced link', () => {
    window.history.replaceState(null, '', '/settings/android/#advanced')
    try {
      render(
        <NextIntlClientProvider locale="en" messages={getMessagesForLocale('en')}>
          <AndroidSettingsTopicPage />
        </NextIntlClientProvider>,
      )
      expect(screen.getByRole('switch', { name: 'Proxy' })).toBeDisabled()
      expect(screen.getByRole('button', { name: 'Debug info' })).toBeDisabled()
    } finally {
      window.history.replaceState(null, '', '/')
    }
  })

  it('asks for a proxy address before turning the proxy on', async () => {
    const bridge = installBirthdays(() => ({ enabled: false, blockedBy: null }))
    renderSettings('network')
    const proxy = screen.getByRole('switch', { name: 'Proxy' })
    await waitFor(() => expect(proxy).toBeEnabled())
    fireEvent.click(proxy)
    expect(bridge.commands.some(command => command.operation === 'setNativeProxy')).toBe(false)
    fireEvent.change(screen.getByRole('textbox', { name: 'Host' }), { target: { value: 'proxy.example' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'Port' }), { target: { value: '8080' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(bridge.commands.at(-1)).toMatchObject({ operation: 'setNativeProxy', args: { enabled: true, endpoint: { host: 'proxy.example', port: 8080 } } })
  })

  it.each([
    ['', '/settings/'], ['#unknown', '/settings/'], ['#account', '/settings/account/'],
    ['#collection/contacts/b_-1', '/settings/collection/#contacts/b_-1'],
    ['#date-time', 'Time format'], ['#calendar', 'First day of week'],
    ['#system-sync', 'Calendar'], ['#contacts-sync', 'Contacts'], ['#notes', 'Unsynced Notes'],
  ])('opens the right place for the earlier link %s', async (hash, target) => {
    window.history.replaceState(null, '', '/settings/android/' + hash)
    replace.mockClear()
    try {
      render(
        <NextIntlClientProvider locale="en" messages={getMessagesForLocale('en')}>
          <AndroidSettingsTopicPage />
        </NextIntlClientProvider>,
      )
      if (hash === '#calendar') expect(screen.getByRole('switch', { name: 'Show view buttons on Calendar' })).toBeVisible()
      if (target.startsWith('/')) expect(replace).toHaveBeenCalledWith(target)
      else {
        expect(screen.getByRole('button', { name: target })).toBeInTheDocument()
        expect(replace).not.toHaveBeenCalled()
      }
    } finally {
      window.history.replaceState(null, '', '/')
    }
  })

  it('follows a link to Notes while another topic is open, and stays quiet when the page is left', () => {
    // Like the router: a new address without hashchange or popstate.
    const navigation = new EventTarget()
    vi.stubGlobal('navigation', navigation)
    const push = (href: string) => act(() => {
      window.history.pushState(null, '', href)
      navigation.dispatchEvent(new Event('currententrychange'))
    })
    window.history.replaceState(null, '', '/settings/android/#system-sync')
    replace.mockClear()
    try {
      render(
        <NextIntlClientProvider locale="en" messages={getMessagesForLocale('en')}>
          <AndroidSettingsTopicPage />
        </NextIntlClientProvider>,
      )
      expect(screen.getByRole('button', { name: 'Calendar' })).toBeInTheDocument()
      push('/settings/android/#notes')
      expect(screen.getByRole('button', { name: 'Unsynced Notes' })).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Calendar' })).toBeNull()
      push('/calendar/')
      expect(replace).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
      window.history.replaceState(null, '', '/')
    }
  })

  it('sends the earlier Experimental link for Notes on to Notes', () => {
    window.history.replaceState(null, '', '/settings/experimental/#notes')
    try {
      renderSettings('experimental')
      expect(replace).toHaveBeenCalledWith('/settings/android/#notes')
    } finally {
      window.history.replaceState(null, '', '/')
    }
  })

  it('turns the new calendar sync on, and says when Android paused it', async () => {
    let newSync: AndroidAccountSettings['newSync'] = 'off'
    const bridge = new FakeBridge(command => {
      if (command.operation === 'readBirthdaysState') return
      if (command.operation === 'setNewSync') newSync = 'on'
      const result = command.operation === 'setNewSync' ? null
        : command.operation === 'readDeviceSettings' ? device : { ...account, newSync }
      bridge.reply({ version: 1, id: command.id, ok: true, result })
    })
    install(bridge)
    renderSettings('experimental')

    expect(screen.queryByRole('switch', { name: 'Birthdays calendar' })).toBeNull()
    expect(bridge.commands.some(command => command.operation === 'readBirthdaysState')).toBe(false)
    const toggle = screen.getByRole('switch', { name: 'New calendar sync' })
    await waitFor(() => expect(toggle).toBeEnabled())
    expect(toggle).not.toBeChecked()
    fireEvent.click(toggle)
    await waitFor(() => expect(toggle).toBeChecked())
    expect(bridge.commands.find(command => command.operation === 'setNewSync')).toMatchObject({ args: { enabled: true } })

    newSync = 'paused'
    window.dispatchEvent(new Event('focus'))
    await screen.findByText('Paused after an error. The current sync is used instead.')
    expect(toggle).toBeChecked()
  })

  it('turns faster calendar updates on after setup and always lets them be turned off', async () => {
    let wake: AndroidSettingsResult<'readCalendarWake'> = { visible: true, on: false, enabled: true, status: 'off' }
    const bridge = new FakeBridge(command => {
      if (command.operation === 'setCalendarWake') wake = command.args.enabled
        ? { visible: true, on: true, enabled: true, status: 'settingUp' }
        : { visible: true, on: false, enabled: false, status: 'off' }
      const result = command.operation === 'readCalendarWake' || command.operation === 'setCalendarWake' ? wake
        : command.operation === 'readDeviceSettings' ? device : account
      bridge.reply({ version: 1, id: command.id, ok: true, result })
    })
    install(bridge)
    renderSettings('experimental')
    const toggle = await screen.findByRole('switch', { name: 'Faster calendar updates' })
    await waitFor(() => expect(toggle).toBeEnabled())
    expect(screen.getByText('Uses your ntfy app')).toBeVisible()
    fireEvent.click(toggle)
    await screen.findByText('Setting up')
    expect(toggle).toBeChecked()
    wake = { visible: true, on: true, enabled: true, status: 'wrongPushServer', server: 'push.example.org' }
    await screen.findByText(/default server to push\.example\.org/, undefined, { timeout: 5000 })
    fireEvent.click(toggle)
    await waitFor(() => expect(toggle).not.toBeChecked())
    expect(toggle).toBeDisabled()
    wake = { visible: false }
    window.dispatchEvent(new Event('focus'))
    await waitFor(() => expect(screen.queryByRole('switch', { name: 'Faster calendar updates' })).toBeNull())
  }, 10_000)

  it('waits for the first calendar success in App + Android even after Sync now returns', async () => {
    const refresh = vi.spyOn(useSyncStore.getState(), 'simulateSyncCycle').mockReturnValue(true)
    try {
      let synced = false
      const bridge = repairBridge(() => ({ ...healthy, integrations: { ...healthy.integrations, calendar: {
        ...integration, status: synced ? { label: 'SYNCED', lastSuccessAt: Date.now() } : { label: 'NEVER_SYNCED', lastSuccessAt: null },
      } } }))
      const sync = await screen.findByRole('button', { name: /Sync now.*All synced types/ })
      expect(screen.queryByText('Open calendar app')).toBeNull()
      fireEvent.click(sync)
      const request = bridge.commands.at(-1)!
      expect(request.operation).toBe('syncAll')
      act(() => bridge.reply({ version: 1, id: request.id, ok: true, result: null }))
      await waitFor(() => expect(bridge.commands.at(-1)?.operation).toMatch(/^read/))
      expect(bridge.commands.some(c => c.operation === 'openSystemApp')).toBe(false)
      synced = true
      fireEvent(window, new Event('systemsyncchange'))
      await waitFor(() => expect(bridge.commands.at(-1)).toMatchObject({ operation: 'openSystemApp', args: { type: 'calendar' } }))
    } finally { refresh.mockRestore() }
  })

  it('opens the phone app of a type kept in both places and says when there is none', async () => {
    const bridge = repairBridge(() => ({ ...healthy, integrations: { ...healthy.integrations,
      contacts: { ...integration, mode: 'androidOnly' }, tasks: { ...integration, availability: 'permissionRequired' } } }))
    fireEvent.click(await screen.findByRole('button', { name: 'Open calendar app' }))
    expect(screen.queryByRole('button', { name: 'Open contacts app' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Open tasks app' })).toBeNull()
    const command = bridge.commands.find(item => item.operation === 'openSystemApp')!
    expect(command.args).toEqual({ type: 'calendar' })
    act(() => bridge.reply({ version: 1, id: command.id, ok: false, error: 'failed' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t open a compatible app.')
  })

  it('opens the certificate choice only for a server that can use one', async () => {
    let clientCertificate = true
    const bridge = new FakeBridge(command => {
      if (command.operation !== 'openClientCertificate') bridge.reply({ version: 1, id: command.id, ok: true,
        result: command.operation === 'readDeviceSettings' ? device : { ...account, clientCertificate } })
    })
    install(bridge)
    renderSettings('network')
    fireEvent.click(await screen.findByRole('button', { name: 'Client certificate' }))
    const command = bridge.commands.find(item => item.operation === 'openClientCertificate')!
    expect(command.args).toEqual({})
    act(() => bridge.reply({ version: 1, id: command.id, ok: true, result: null }))
    clientCertificate = false
    window.dispatchEvent(new Event('focus'))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Client certificate' })).toBeNull())
  })

  it('offers a subscription only on the hosted service', async () => {
    let hosted: boolean | undefined
    const bridge = new FakeBridge(command => bridge.reply({ version: 1, id: command.id, ok: true,
      result: command.operation === 'readDeviceSettings' ? device : { ...account, hosted } }))
    install(bridge)
    renderSettings('account')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Subscription' })).toBeEnabled())
    hosted = false
    window.dispatchEvent(new Event('focus'))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Subscription' })).toBeNull())
    expect(screen.getByRole('button', { name: 'Switch account' })).toBeEnabled()
  })

  it('keeps other controls available while Birthdays waits for its server state', async () => {
    const bridge = new FakeBridge(command => {
      if (command.operation === 'readBirthdaysState') return
      const result = command.operation === 'readDeviceSettings' ? device : account
      bridge.reply({ version: 1, id: command.id, ok: true, result })
    })
    install(bridge)
    renderSettings('extras')

    const birthdays = screen.getByRole('switch', { name: 'Birthdays calendar' })
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Home screen widgets' })).toBeEnabled())
    expect(birthdays).toBeDisabled()
    const request = bridge.commands.find(command => command.operation === 'readBirthdaysState')!
    bridge.reply({ version: 1, id: request.id, ok: true, result: { enabled: true, blockedBy: null } })
    await waitFor(() => expect(birthdays).toBeChecked())
    expect(birthdays).toBeEnabled()
  })

  it.each(birthdaysCases)('disables Birthdays on entry for $code, and refreshes on return', async ({ code, enabled, message }) => {
    vi.stubEnv('__NEXT_TRAILING_SLASH', 'true')
    let state: BirthdaysState = { enabled, blockedBy: code }
    const bridge = installBirthdays(() => state)
    const view = renderSettings('extras')
    const toggle = screen.getByRole<HTMLInputElement>('switch', { name: 'Birthdays calendar' })
    await screen.findByText(message)
    expect(toggle).toHaveAccessibleDescription(message)
    expect(toggle).toBeDisabled()
    expect(toggle.checked).toBe(enabled)
    expect(screen.getByRole('link', { name: 'Open Contacts sync' })).toHaveAttribute('href', '/settings/android/#contacts-sync')
    fireEvent.click(toggle)
    expect(bridge.commands.some(command => command.operation === 'setBirthdaysEnabled')).toBe(false)

    view.unmount()
    const contacts = renderSettings()
    expect(screen.getByRole('button', { name: 'Contacts' }).closest('#contacts-sync')).not.toBeNull()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Contacts' })).toBeEnabled())
    contacts.unmount()

    state = { enabled: !enabled, blockedBy: null }
    renderSettings('extras')
    const returned = screen.getByRole<HTMLInputElement>('switch', { name: 'Birthdays calendar' })
    await waitFor(() => expect(returned).toBeEnabled())
    expect(returned.checked).toBe(!enabled)
    expect(screen.queryByText(message)).not.toBeInTheDocument()
  })

  it.each(birthdaysCases)('keeps the checkmark when a write races with $code', async ({ code, enabled, message }) => {
    let state: BirthdaysState = { enabled, blockedBy: null }
    const bridge = installBirthdays(() => state)
    renderSettings('extras')
    const toggle = screen.getByRole<HTMLInputElement>('switch', { name: 'Birthdays calendar' })
    await waitFor(() => expect(toggle).toBeEnabled())
    fireEvent.click(toggle)
    const write = bridge.commands.at(-1)!
    expect(write).toMatchObject({ operation: 'setBirthdaysEnabled', args: { enabled: !enabled } })
    bridge.reply({ version: 1, id: write.id, ok: false, error: code })
    await screen.findByText(message)
    expect(toggle).toBeDisabled()
    expect(toggle.checked).toBe(enabled)
    expect(screen.getByRole('link', { name: 'Open Contacts sync' })).toBeInTheDocument()
    fireEvent.click(toggle)
    expect(bridge.commands.filter(command => command.operation === 'setBirthdaysEnabled')).toHaveLength(1)
    expect(bridge.commands.filter(command => command.operation === 'readBirthdaysState')).toHaveLength(1)

    state = { enabled, blockedBy: null }
    fireEvent(window, new Event('focus'))
    await waitFor(() => expect(toggle).toBeEnabled())
    fireEvent.click(toggle)
    expect(bridge.commands.filter(command => command.operation === 'setBirthdaysEnabled')).toHaveLength(2)
  })

  it('rereads the server after a generic Birthdays failure', async () => {
    let state: BirthdaysState = { enabled: true, blockedBy: null }
    const bridge = installBirthdays(() => state)
    renderSettings('extras')
    const toggle = screen.getByRole('switch', { name: 'Birthdays calendar' })
    await waitFor(() => expect(toggle).toBeEnabled())
    fireEvent.click(toggle)
    const write = bridge.commands.at(-1)!
    state = { enabled: false, blockedBy: null }
    bridge.reply({ version: 1, id: write.id, ok: false, error: 'failed' })
    expect(await screen.findByRole('alert')).toHaveTextContent('Android could not complete that change.')
    await waitFor(() => expect(toggle).toBeEnabled())
    expect(toggle).not.toBeChecked()
    expect(bridge.commands.filter(command => command.operation === 'readBirthdaysState')).toHaveLength(2)
  })

  it('ignores a Birthdays refusal from the previous account', async () => {
    const bridge = installBirthdays(() => ({ enabled: true, blockedBy: null }))
    renderSettings('extras')
    const toggle = screen.getByRole('switch', { name: 'Birthdays calendar' })
    await waitFor(() => expect(toggle).toBeEnabled())
    fireEvent.click(toggle)
    const write = bridge.commands.at(-1)!
    await act(async () => {
      bumpAccountEpoch()
      bridge.reply({ version: 1, id: write.id, ok: false, error: 'contactsSyncPaused' })
    })
    expect(toggle).toBeChecked()
    expect(screen.queryByRole('link', { name: 'Open Contacts sync' })).not.toBeInTheDocument()
    expect(bridge.commands.filter(command => command.operation === 'readBirthdaysState')).toHaveLength(1)
  })

  it('negotiates bound snapshots and rereads native state after a typed write', async () => {
    let showChangeNotification = false
    const bridge = new FakeBridge(command => {
      if (command.operation === 'setChangeNotifications') showChangeNotification = command.args.enabled
      const result = command.operation === 'readDeviceSettings' ? { ...device, showChangeNotification }
        : command.operation === 'readAccountSettings' ? account : null
      bridge.reply({ version: 1, id: command.id, ok: true, result })
    })
    install(bridge)
    renderSettings('appearance')

    const toggle = screen.getByRole('switch', { name: 'Notify about changes' })
    await waitFor(() => expect(toggle).toBeEnabled())
    expect(toggle).not.toBeChecked()
    fireEvent.click(toggle)
    await waitFor(() => expect(toggle).toBeChecked())
    expect(bridge.commands.map(({ operation }) => operation)).toEqual([
      'readReminders', 'readHapticFeedback', 'readDeviceSettings', 'readAccountSettings', 'setChangeNotifications', 'readDeviceSettings', 'readAccountSettings',
    ])
    expect(screen.getByRole('switch', { name: 'Haptic feedback' })).not.toBeChecked()
    expect(bridge.commands[4]).toMatchObject({ version: 1, args: { enabled: true } })
  })

  it('settles an admitted write before hiding a domain and fences further writes until it returns', async () => {
    let currentAccount = account
    const bridge = new FakeBridge(command => {
      if (command.operation === 'setSystemSync') {
        currentAccount = { ...account, integrations: {
          ...account.integrations, [command.args.type]: { ...integration, mode: command.args.mode },
        } }
      }
      const result = command.operation === 'readDeviceSettings' ? device
        : command.operation === 'readAccountSettings' ? currentAccount : null
      bridge.reply({ version: 1, id: command.id, ok: true, result })
    })
    install(bridge)
    renderSettings()

    const calendar = screen.getByRole('button', { name: 'Calendar' })
    await waitFor(() => expect(calendar).toBeEnabled())
    const tasks = screen.getByRole('button', { name: 'Tasks' })
    fireEvent.click(tasks)
    expect(screen.getByRole('button', { name: 'Android only' })).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: 'Close menu' }))
    await new Promise<void>(resolve => {
      void runAndroidDomainWrite('calendar', false, () => {
        choose(calendar, 'Android only')
        expect(bridge.commands.some(command => command.operation === 'setSystemSync')).toBe(false)
        resolve()
        return Promise.resolve(true)
      })
    })
    await waitFor(() => expect(calendar).toHaveAccessibleDescription('Android only'))
    expect(androidDomainVisible('calendar')).toBe(false)
    expect(androidDomainVisible('tasks')).toBe(true)
    const write = vi.fn(async () => true)
    expect(await runAndroidDomainWrite('calendar', false, write)).toBe(false)
    expect(write).not.toHaveBeenCalled()

    // The existing dual choice stays visible until changed. Revealing it again is local UI only.
    fireEvent.click(calendar)
    expect(screen.queryByRole('button', { name: 'App + Android' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Close menu' }))
    const commands = bridge.commands.filter(command => command.operation === 'setSystemSync').length
    fireEvent.click(screen.getByRole('switch', { name: 'Offer “App + Android”' }))
    expect(bridge.commands.filter(command => command.operation === 'setSystemSync')).toHaveLength(commands)
    choose(calendar, 'App + Android')
    await waitFor(() => expect(calendar).toHaveAccessibleDescription('App + Android'))
    expect(await runAndroidDomainWrite('calendar', false, write)).toBe(true)
    expect(write).toHaveBeenCalledOnce()
  })

  it('leaves controls inactive if the snapshot belongs to a different account', async () => {
    const bridge = new FakeBridge(command => {
      bridge.reply({ version: 1, id: command.id, ok: true,
        result: command.operation === 'readDeviceSettings' ? device : { ...account, matchesBoundAccount: false },
      })
    })
    install(bridge)
    renderSettings()
    await waitFor(() => expect(bridge.commands).toHaveLength(2))
    expect(screen.getByRole('button', { name: 'Sync interval' })).toBeDisabled()
  })

  it('ignores a mismatched reply and rejects replies after an account boundary change', async () => {
    const bridge = new FakeBridge()
    install(bridge)
    const client = connectAndroidSettings()!
    try {
      const pending = client.request({ operation: 'syncAll', args: {} })
      const outcome = expect(pending).rejects.toMatchObject({ code: 'stale' })
      bridge.reply({ version: 1, id: crypto.randomUUID(), ok: true, result: null })
      bumpAccountEpoch()
      bridge.reply({ version: 1, id: bridge.commands[0].id, ok: true, result: null })
      await outcome
    } finally {
      client.close()
    }
  })

  it('never connects in the browser even if a port with the same name exists', () => {
    build.android = false
    install(new FakeBridge())
    expect(connectAndroidSettings()).toBeNull()
  })
})

it.each([
  ['Alarms & reminders', 'openExactAlarms'],
  ['Notifications', 'openNotificationSettings'],
])('waits for Android to return from %s before reading settings again', async (label, operation) => {
  const notifications = operation === 'openNotificationSettings'
  let away = false
  let granted = false
  const bridge = new FakeBridge(command => {
    if (away) {
      bridge.reply({ version: 1, id: command.id, ok: false, error: 'unavailable' })
      return
    }
    if (command.operation === operation) away = true
    const result = command.operation === 'readReminders'
      ? { enabled: true, calendar: '', tasks: 'current',
          permitted: !notifications || granted, exact: notifications || granted, limited: false, retrying: false }
      : command.operation === 'readDeviceSettings' ? device
      : command.operation === 'readAccountSettings' ? { ...account, useWebHome: true }
      : command.operation === 'readBirthdaysState' ? { enabled: false, blockedBy: null } : null
    bridge.reply({ version: 1, id: command.id, ok: true, result })
  })
  install(bridge)
  renderSettings('appearance')
  const button = await screen.findByRole('button', { name: label })
  if (notifications) expect(await screen.findByText('Android notifications are off.')).toBeInTheDocument()
  await act(async () => { fireEvent.click(button) })
  expect(bridge.commands.at(-1)?.operation).toBe(operation)
  expect(screen.queryByText('This control is unavailable in this Android build.')).toBeNull()
  away = false
  granted = true
  fireEvent(window, new Event('focus'))
  if (notifications) {
    await waitFor(() => expect(screen.queryByText('Android notifications are off.')).toBeNull())
    expect(screen.getByRole('button', { name: label })).toBeEnabled()
  } else {
    await waitFor(() => expect(screen.queryByRole('button', { name: label })).toBeNull())
  }
})

it('offers local reminders only on opt-in and explains retained copies and inexact alarms', async () => {
  let enabled = false
  let retrying = false
  const bridge = new FakeBridge(command => {
    if (command.operation === 'setReminders') enabled = command.args.enabled
    const result = command.operation === 'readReminders'
      ? { enabled, calendar: '', tasks: 'current', permitted: true, exact: false, limited: false, retrying }
      : command.operation === 'readDeviceSettings' ? device
      : command.operation === 'readAccountSettings' ? { ...account, useWebHome: true,
          integrations: { ...account.integrations, calendar: { ...integration, mode: 'webOnly' } } }
      : command.operation === 'readBirthdaysState' ? { enabled: false, blockedBy: null } : null
    bridge.reply({ version: 1, id: command.id, ok: true, result })
  })
  install(bridge)
  renderSettings('appearance')
  const toggle = await screen.findByLabelText('Notify me in SilentSuite')
  expect(toggle).not.toBeChecked()
  fireEvent.click(toggle)
  fireEvent.click(await screen.findByRole('button', { name: 'Remove old Calendar copies to be reminded' }))
  await waitFor(() => expect(bridge.commands).toContainEqual(expect.objectContaining({ operation: 'removePhoneCopies', args: { type: 'calendar' } })))
  expect(await screen.findByText('May arrive late')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Alarms & reminders' })).toBeInTheDocument()
  retrying = true
  fireEvent(window, new Event('focus'))
  expect(await screen.findByText('Retrying reminders')).toBeInTheDocument()
  expect(screen.queryByText(/Remove old Calendar copies/)).toBeNull()
  expect(toggle).toBeChecked()
  await waitFor(() => expect(toggle).toBeEnabled())
  fireEvent.click(toggle)
  await waitFor(() => expect(toggle).not.toBeChecked())
})

it('keeps the saved reminder switch reachable through enable and disable on the same screen', async () => {
  let saved = false
  let fail = false
  let reads = 0
  const bridge = new FakeBridge(command => {
    if (command.operation === 'setReminders') saved = command.args.enabled
    // The provider starts publishing during the focus refresh after the first readback.
    if (command.operation === 'readReminders' && (++reads === 3 || fail)) {
      bridge.reply({ version: 1, id: command.id, ok: false, error: 'stale' })
      return
    }
    const result = command.operation === 'readReminders'
      ? { enabled: saved, calendar: 'current', tasks: '', permitted: true, exact: true, limited: false, retrying: false }
      : command.operation === 'readDeviceSettings' ? device
      : command.operation === 'readAccountSettings' ? { ...account, useWebHome: true }
      : command.operation === 'readBirthdaysState' ? { enabled: false, blockedBy: null } : null
    bridge.reply({ version: 1, id: command.id, ok: true, result })
  })
  install(bridge)
  renderSettings('appearance')
  const label = 'Notify me in SilentSuite'
  const toggle = await screen.findByLabelText(label)
  expect(toggle).not.toBeChecked()
  fireEvent.click(toggle)
  await waitFor(() => {
    expect(reads).toBeGreaterThan(3)
    expect(screen.getByLabelText(label)).toBeChecked()
    expect(toggle).toBeEnabled()
  })
  expect(saved).toBe(true)
  fireEvent.click(toggle)
  await waitFor(() => {
    expect(screen.getByLabelText(label)).not.toBeChecked()
    expect(toggle).toBeEnabled()
  })
  expect(saved).toBe(false)
  saved = true
  fail = true
  fireEvent(window, new Event('focus'))
  const disable = await screen.findByRole('button', { name: 'Turn off reminders' })
  expect(screen.queryByLabelText(label)).toBeNull()
  fail = false
  fireEvent.click(disable)
  expect(await screen.findByLabelText(label)).not.toBeChecked()
  expect(saved).toBe(false)
})

it.each([
  ['androidOnly', 'ready', 'missing', 'No calendar app found for reminders.'],
  ['androidOnly', 'ready', 'uncertain', 'Calendar reminders may not appear.'],
  ['both', 'ready', 'uncertain', 'Calendar reminders may not appear.'],
  ['webOnly', 'ready', 'uncertain', null],
  ['both', 'ready', 'blocked', 'Turn on notifications for your calendar app.'],
  ['webOnly', 'ready', 'missing', null],
  ['both', 'waiting', 'blocked', null],
  ['both', 'ready', undefined, null],
] as const)('shows calendar reminder warnings for %s / %s / %s', async (mode, availability, warning, expected) => {
  const bridge = new FakeBridge(command => {
    const result = command.operation === 'readReminders'
      ? { enabled: false, calendar: '', tasks: '', permitted: false, exact: true, limited: false, retrying: false }
      : command.operation === 'readDeviceSettings' ? device
      : command.operation === 'readAccountSettings' ? { ...account, useWebHome: true, calendarReminderWarning: warning,
          integrations: { ...account.integrations, calendar: { ...integration, mode, availability } } }
      : null
    bridge.reply({ version: 1, id: command.id, ok: true, result })
  })
  install(bridge)
  renderSettings('appearance')
  expect(await screen.findByLabelText('Notify me in SilentSuite')).not.toBeChecked()
  if (expected) expect(screen.getByText(expected)).toBeInTheDocument()
  else expect(screen.queryByText(/calendar app|calendar reminders may/i)).toBeNull()
})
