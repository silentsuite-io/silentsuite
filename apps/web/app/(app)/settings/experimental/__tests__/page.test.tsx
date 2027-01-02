import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { getMessagesForLocale } from '@/i18n/messages'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import * as mfa from '@/app/lib/mfa'
import ExtrasPage from '../../extras/page'
import ExperimentalSettingsPage from '../page'
import { AndroidDrawer } from '@/app/components/android-drawer'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useExperimentalStore } from '@/app/stores/use-experimental-store'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'
import { bumpAccountEpoch } from '@/app/lib/account-epoch'
import CalendarPage from '../../calendar/page'
import type { AppLocale } from '@/i18n/locale'


const calls = vi.hoisted(() => ({
  ios: false, desktop: false, android: false,
  router: { refresh: vi.fn(), replace: vi.fn() },
  create: vi.fn(), canWrite: vi.fn(() => true), reconcile: vi.fn(), refreshNotebooks: vi.fn(),
}))
vi.mock('@/app/lib/android-bundle', async original => ({
  ...await original<typeof import('@/app/lib/android-bundle')>(),
  get isAndroidBundle() { return calls.android },
}))
vi.mock('@/app/lib/desktop-bundle', async original => ({
  ...await original<typeof import('@/app/lib/desktop-bundle')>(),
  get isDesktopBundle() { return calls.desktop },
}))
vi.mock('@/app/lib/ios-store', async (original) => ({
  ...await original<typeof import('@/app/lib/ios-store')>(),
  get isIOSStore() { return calls.ios },
}))
vi.mock('@/app/lib/hosted-caldav/settings', () => ({ ConnectedCalendarsSetting: () => <div>Connected calendars</div> }))
vi.mock('@/app/lib/birthday-calendar/trigger', () => ({ requestBirthdayReconcile: calls.reconcile }))
vi.mock('next/navigation', () => ({ usePathname: () => '/settings/experimental', useRouter: () => calls.router }))
vi.mock('@/app/stores/use-auth-store', async () => {
  const { create } = await import('zustand')
  return { useAuthStore: create(() => ({ canWrite: calls.canWrite })) }
})
vi.mock('@/app/stores/use-etebase-store', async () => {
  const { create } = await import('zustand')
  return { useEtebaseStore: create(() => ({
    account: {}, accountFingerprint: 'account-a', isInitialized: true, restoreBlocked: false,
    domainLoadState: { notes: 'loaded' }, collections: { notes: [] }, createCollection: calls.create,
    reconcileCollections: calls.refreshNotebooks,
  })) }
})

function renderSettings(locale: AppLocale = 'en') {
  return renderWithIntl(<><ExperimentalSettingsPage /><AndroidDrawer close={vi.fn()} signOut={vi.fn()} /></>, { locale })
}

beforeEach(() => {
  calls.ios = calls.desktop = calls.android = false
  vi.restoreAllMocks()
  useEtebaseStore.setState({ account: {} as NonNullable<ReturnType<typeof useEtebaseStore.getState>['account']> })
  localStorage.clear()
  usePreferencesStore.setState({ showCalendarControls: false, holidayCountry: null, holidayRegion: null })
  useExperimentalStore.setState({ hydrated: false, planningAccounts: [], planningDispositions: {}, planningDurations: {}, contactsMapModes: {} })
  calls.reconcile.mockReset()
  calls.refreshNotebooks.mockReset().mockResolvedValue(undefined)
  useEtebaseStore.setState({ accountFingerprint: 'account-a', isInitialized: true, restoreBlocked: false, collections: { calendar: [], tasks: [], contacts: [], notes: [], preferences: [] }, domainLoadState: { calendar: 'loaded', tasks: 'loaded', contacts: 'loaded', notes: 'loaded', preferences: 'unknown' } })
  calls.canWrite.mockReturnValue(true)
  calls.create.mockReset().mockImplementation(async () => {
    useEtebaseStore.setState({ collections: { ...useEtebaseStore.getState().collections, notes: [{ uid: 'notebook' }] } })
    return 'notebook'
  })
})

it('keeps the language preference off the Experimental page', () => {
  renderSettings()
  expect(screen.getByRole('heading', { name: 'Experimental' })).toBeVisible()
  expect(screen.queryByText('Language')).toBeNull()
})

it.each([
  ['#caldav-connections', '/settings/import#caldav-connections'],
  ['#connected-calendars', '/settings/import#caldav-connections'],
  ['#external-calendar-sharing', '/settings/external-sharing?mode=dav'],
  ['#enable-planning', '/settings/extras#enable-planning'],
  ['#appearance-title', '/settings/appearance#appearance-title'],
  ['#offline-copy', null],
])('forwards the older link %s to %s', (hash, target) => {
  calls.router.replace.mockReset()
  window.location.hash = hash
  try {
    renderSettings()
    if (target) expect(calls.router.replace).toHaveBeenCalledExactlyOnceWith(target)
    else expect(calls.router.replace).not.toHaveBeenCalled()
    expect(screen.queryByText('Connected calendars')).toBeNull()
    expect(screen.queryByText('External sharing')).toBeNull()
  } finally {
    window.location.hash = ''
  }
})

it('forwards the old Android management bookmark to the packaged settings page', () => {
  calls.android = true
  calls.router.replace.mockReset()
  window.history.replaceState(null, '', '/settings/experimental/#caldav-connections')
  try {
    renderWithIntl(<ExperimentalSettingsPage />)
    expect(calls.router.replace).toHaveBeenCalledWith('/settings/android/#caldav-connections')
  } finally {
    window.history.replaceState(null, '', '/')
  }
})

it.each([false, true])('offers native app lock only on iOS (iOS = %s)', (ios) => {
  calls.ios = ios
  renderSettings()
  const link = screen.queryByRole('link', { name: 'App lock' })
  if (ios) {
    expect(link).toHaveAttribute('href', 'silentsuite-desktop://app/native/app-lock')
    expect(link).toHaveAccessibleDescription(/Face ID, Touch ID or your passcode/)
  } else {
    expect(link).toBeNull()
  }
})

describe('Experimental 2FA', () => {
  beforeEach(() => {
    useEtebaseStore.setState({ account: { authToken: 'test', serverUrl: 'https://server.test' } as NonNullable<ReturnType<typeof useEtebaseStore.getState>['account']> })
    vi.spyOn(mfa, 'fetchMfaStatus').mockResolvedValue({ enabled: false, methods: [], recoveryCodesRemaining: 0, enrollmentAvailable: true })
  })

  it('leaves authenticator settings to Security', () => {
    renderSettings()
    expect(screen.queryByRole('switch', { name: /Two-factor authentication/ })).not.toBeInTheDocument()
    expect(mfa.fetchMfaStatus).not.toHaveBeenCalled()
  })
})

describe('Notes is no longer experimental', () => {
  const OLD_SWITCH_KEY = 'silentsuite-experimental-v1'

  it.each<[string, string | null]>([
    ['never set', null],
    ['off', '[]'],
    ['on for another account', '["account-b"]'],
    ['on', '["account-a"]'],
  ])('shows no Notes switch, keeps Notes in the navigation and creates nothing (old switch %s)', (_case, stored) => {
    if (stored !== null) localStorage.setItem(OLD_SWITCH_KEY, stored)
    renderSettings()
    expect(screen.queryByRole('switch', { name: 'Enable Notes' })).toBeNull()
    expect(screen.queryByText(/Enable Notes|End-to-end encrypted Markdown notes|The Android app has its own switch for Notes/)).toBeNull()
    expect(screen.getByRole('link', { name: 'Notes' })).toBeInTheDocument()
    expect(calls.create).not.toHaveBeenCalled()
    // Never written or removed, so a revert brings back each browser's earlier choice.
    expect(localStorage.getItem(OLD_SWITCH_KEY)).toBe(stored)
  })

  it('shows no Notes switch in the iOS build either', () => {
    calls.ios = true
    renderSettings()
    expect(screen.queryByRole('switch', { name: 'Enable Notes' })).toBeNull()
    expect(screen.queryByText(/This choice is saved for this account on this iPhone/)).toBeNull()
    expect(screen.getByRole('link', { name: 'Notes' })).toBeInTheDocument()
  })

  it.each<[AppLocale, string]>([
    ['de', 'Notizen aktivieren'],
    ['it', 'Attiva Note'],
  ])('shows no Notes switch in %s', (locale, label) => {
    renderSettings(locale)
    expect(screen.queryByRole('switch', { name: label })).toBeNull()
  })

  it('keeps Notes in the navigation across account switches without touching the old switch', () => {
    localStorage.setItem(OLD_SWITCH_KEY, '["account-a"]')
    renderSettings()
    act(() => { bumpAccountEpoch(); useEtebaseStore.setState({ accountFingerprint: null }) })
    expect(screen.queryByRole('link', { name: 'Notes' })).toBeNull()
    act(() => useEtebaseStore.setState({ accountFingerprint: 'account-b' }))
    expect(screen.getByRole('link', { name: 'Notes' })).toBeInTheDocument()
    act(() => useEtebaseStore.setState({ accountFingerprint: 'account-a' }))
    expect(screen.getByRole('link', { name: 'Notes' })).toBeInTheDocument()
    expect(calls.create).not.toHaveBeenCalled()
    expect(localStorage.getItem(OLD_SWITCH_KEY)).toBe('["account-a"]')
  })

  it.each(['en', 'de', 'it'] as const)('has no Notes switch text left in %s', (locale) => {
    const messages = getMessagesForLocale(locale)
    const experiments = Object.keys(messages.Experiments as Record<string, string>)
    expect(experiments.filter((key) => /notes/i.test(key))).toEqual([])
    expect((messages.Notes as Record<string, string>).disabledDescription).toBeUndefined()
  })
})

describe('Birthdays calendar is no longer experimental', () => {
  it('shows no Birthdays switch or text and never asks for a run, even with the old flag stored', () => {
    localStorage.setItem('silentsuite-experimental-birthdays-v1', '["account-a"]')
    renderSettings()
    expect(screen.queryByRole('switch', { name: /birthdays/i })).toBeNull()
    expect(screen.queryByText(/birthdays/i)).toBeNull()
    expect(calls.reconcile).not.toHaveBeenCalled()
    expect(localStorage.getItem('silentsuite-experimental-birthdays-v1')).toBe('["account-a"]')
  })
})

it.each([false, true])('puts calendar extras in one place (desktop = %s)', desktop => {
  calls.desktop = desktop
  renderWithIntl(<ExtrasPage />)
  expect(!!screen.queryByText('Connected calendars')).toBe(desktop)
  expect(screen.getByText('Planning view')).toBeVisible()
  expect(screen.getByText('Custom calendar views')).toBeVisible()
  expect(!!screen.queryByText('Contacts map')).toBe(!desktop)
  expect(!!screen.queryByText('Birthdays calendar')).toBe(!desktop)
})

it('keeps appearance and custom views on iPhone', () => {
  calls.ios = true
  renderSettings()
  expect(screen.getByText('Custom calendar views')).toBeVisible()
  expect(screen.getByText('Increase contrast')).toBeVisible()
})

describe('Planning view in Extras', () => {
  it('is off by default; enabling offers the three task choices with label as default and warns before deleting', async () => {
    renderWithIntl(<ExtrasPage />)
    const toggle = screen.getByRole('switch', { name: 'Planning view' })
    await waitFor(() => expect(toggle).not.toBeDisabled())
    expect(toggle).not.toBeChecked()
    expect(screen.queryByRole('radio', { name: 'Delete the task' })).not.toBeInTheDocument()
    fireEvent.click(toggle)
    await waitFor(() => expect(toggle).toBeChecked())
    expect(screen.getByRole('radio', { name: /label .Scheduled./ })).toBeChecked()
    expect(screen.queryByText(/Deleting cannot be undone/)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('radio', { name: 'Delete the task' }))
    expect(screen.getByText(/Deleting cannot be undone/)).toBeInTheDocument()
    expect(useExperimentalStore.getState()).toMatchObject({ planningAccounts: ['account-a'], planningDispositions: { 'account-a': 'delete' } })
    fireEvent.click(screen.getByRole('radio', { name: 'Mark it completed' }))
    expect(useExperimentalStore.getState().planningDispositions['account-a']).toBe('complete')
  })

  it('offers 10, 30 and 60 minutes or a custom length, 30 by default', async () => {
    useExperimentalStore.setState({ hydrated: true, planningAccounts: ['account-a'] })
    renderWithIntl(<ExtrasPage />)
    const length = (name: string) => screen.getByRole('radio', { name })
    await waitFor(() => expect(length('30 minutes')).toBeChecked())
    fireEvent.click(length('60 minutes'))
    expect(useExperimentalStore.getState().planningDurations['account-a']).toBe(60)
    fireEvent.click(length('Custom'))
    const input = screen.getByRole('spinbutton', { name: 'Custom event length in minutes' })
    expect(input).toHaveAttribute('step', '1')
    fireEvent.change(input, { target: { value: '47' } })
    expect(input).toBeValid()
    fireEvent.change(input, { target: { value: '45' } })
    expect(useExperimentalStore.getState().planningDurations['account-a']).toBe(45)
    fireEvent.change(input, { target: { value: '0' } })
    expect(screen.getByRole('alert')).toHaveTextContent('from 5 to 1440')
    expect(useExperimentalStore.getState().planningDurations['account-a']).toBe(45)
    fireEvent.click(length('10 minutes'))
    expect(useExperimentalStore.getState().planningDurations['account-a']).toBe(10)
    expect(screen.queryByRole('spinbutton')).not.toBeInTheDocument()
  })

  it('shows a saved custom length as Custom', async () => {
    useExperimentalStore.setState({ hydrated: true, planningAccounts: ['account-a'], planningDurations: { 'account-a': 90 } })
    renderWithIntl(<ExtrasPage />)
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Custom' })).toBeChecked())
    expect(screen.getByRole('spinbutton', { name: 'Custom event length in minutes' })).toHaveValue(90)
  })
})

it('leaves the contacts map out of Experimental', () => {
  renderSettings()
  expect(screen.queryByRole('switch', { name: 'Contacts map' })).not.toBeInTheDocument()
})

it('keeps named views off by default, scoped to this account and removable', () => {
  sessionStorage.clear()
  const page = renderWithIntl(<ExtrasPage />)
  const toggle = screen.getByRole('switch', { name: 'Custom calendar views' })
  expect(toggle).not.toBeChecked()
  fireEvent.click(toggle)
  fireEvent.change(screen.getByLabelText('View name'), { target: { value: 'Sprint' } })
  const days = screen.getByLabelText('Number of days')
  fireEvent.change(days, { target: { value: '32' } })
  expect(screen.getByRole('button', { name: 'Add view' })).toBeDisabled()
  fireEvent.change(days, { target: { value: '14' } })
  fireEvent.click(screen.getByRole('button', { name: 'Add view' }))
  expect(screen.getByText('Sprint')).toBeVisible()
  expect(JSON.stringify(localStorage)).not.toContain('Sprint')
  page.unmount()
  renderWithIntl(<ExtrasPage />)
  expect(screen.getByText('Sprint')).toBeVisible()
  fireEvent.change(screen.getByLabelText('View name'), { target: { value: 'Draft' } })
  act(() => useEtebaseStore.setState({ accountFingerprint: 'account-b' }))
  expect(screen.queryByText('Sprint')).toBeNull()
  expect(screen.getByRole('switch', { name: 'Custom calendar views' })).not.toBeChecked()
  act(() => useEtebaseStore.setState({ accountFingerprint: 'account-a' }))
  expect(screen.getByLabelText('View name')).toHaveValue('')
  fireEvent.click(screen.getByRole('button', { name: 'Remove Sprint' }))
  expect(screen.queryByText('Sprint')).toBeNull()
})

it('offers live default calendar updates only in the browser, off by default per account', () => {
  renderSettings()
  const toggle = screen.getByRole('switch', { name: 'Live calendar updates' })
  expect(toggle).not.toBeChecked()
  expect(toggle).toHaveAccessibleDescription(/default calendar.*visible.*regular sync/i)
  fireEvent.click(toggle)
  expect(toggle).toBeChecked()
  expect(screen.getByText("Using regular sync until live updates connect.")).toBeVisible()
  act(() => useEtebaseStore.setState({ accountFingerprint: 'account-b' }))
  expect(screen.getByRole('switch', { name: 'Live calendar updates' })).not.toBeChecked()
  act(() => useEtebaseStore.setState({ accountFingerprint: 'account-a' }))
  expect(screen.getByRole('switch', { name: 'Live calendar updates' })).toBeChecked()
  act(() => {
    localStorage.clear()
    window.dispatchEvent(new StorageEvent('storage', { key: null }))
  })
  expect(screen.getByRole('switch', { name: 'Live calendar updates' })).not.toBeChecked()
})

it('leaves live updates off if the browser cannot save the choice', () => {
  renderSettings()
  const toggle = screen.getByRole('switch', { name: 'Live calendar updates' })
  vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => { throw new Error('blocked') })
  fireEvent.click(toggle)
  expect(toggle).not.toBeChecked()
  expect(screen.getByText(/Could not save this setting/)).toBeVisible()
})

it('omits live calendar updates on iOS', () => {
  calls.ios = true
  renderSettings()
  expect(screen.queryByRole('switch', { name: 'Live calendar updates' })).toBeNull()
})

describe('Experimental invitation card', () => {
  it('is left out for a custom server and on iOS', async () => {
    localStorage.setItem('silentsuite-server-url', 'https://dav.example.test')
    const { unmount } = renderSettings()
    await act(async () => {})
    expect(screen.queryByRole('switch', { name: 'Invite a friend' })).toBeNull()
    unmount()
    localStorage.clear()
    calls.ios = true
    renderSettings()
    await act(async () => {})
    expect(screen.queryByRole('switch', { name: 'Invite a friend' })).toBeNull()
  })
})

it('offers public holidays in Experimental and starts with no country selected', async () => {
  vi.setSystemTime(new Date(2027, 0, 1))
  renderSettings('ru')
  fireEvent.click(screen.getByRole('combobox', { name: /Праздничные дни/ }))
  fireEvent.click(screen.getByRole('option', { name: 'Германия' }))
  expect(screen.getByRole('combobox', { name: 'Праздничные дни Германия' })).toBeInTheDocument()
  expect(screen.queryByText(/^Ближайший праздник:/)).toBeNull()
  const region = screen.getByRole('combobox', { name: 'Штат или регион' })
  fireEvent.change(region, { target: { value: 'BE' } })
  expect(await screen.findByText(/^Ближайший праздник:/)).toBeVisible()
  vi.useRealTimers()
  fireEvent.click(screen.getByRole('combobox', { name: 'Праздничные дни Германия' }))
  fireEvent.click(screen.getByRole('option', { name: 'Соединенные Штаты' }))
  expect(screen.getByRole('combobox', { name: 'Штат или регион' })).toHaveValue('')
  fireEvent.click(screen.getByRole('combobox', { name: 'Праздничные дни Соединенные Штаты' }))
  fireEvent.click(screen.getByRole('option', { name: 'Франция' }))
  expect(screen.getByRole('option', { name: 'Метрополия без Эльзаса и Мозеля' })).toBeVisible()
  fireEvent.click(screen.getByRole('combobox', { name: 'Праздничные дни Франция' }))
  fireEvent.click(screen.getByRole('option', { name: 'Не показывать' }))
  expect(screen.queryByText(/^Ближайший праздник:/)).toBeNull()
})

it('keeps the holiday picker in Experimental and display choices in Calendar', () => {
  const experimental = renderSettings('en')
  expect(screen.queryByRole('switch', { name: /Show view buttons|Highlight holidays|Import Markdown notes/ })).toBeNull()
  fireEvent.click(screen.getByRole('combobox', { name: 'Public holidays None' }))
  fireEvent.click(screen.getByRole('option', { name: 'Germany' }))
  expect(screen.getByText('Choose a state or region to show holidays.')).toBeVisible()
  experimental.unmount()
  renderWithIntl(<CalendarPage />)
  expect(screen.queryByRole('switch', { name: /Highlight holidays/ })).toBeNull()
  act(() => usePreferencesStore.getState().setHolidayCountry('DE', 'BE'))
  const highlight = screen.getByRole('switch', { name: 'Highlight holidays in Agenda on phones' })
  expect(highlight).not.toBeChecked()
  fireEvent.click(highlight)
  expect(usePreferencesStore.getState().highlightHolidays).toBe(true)
  fireEvent.click(highlight)
  const toggle = screen.getByRole('switch', { name: 'Show view buttons on Calendar' })
  expect(toggle).not.toBeChecked()
  fireEvent.click(toggle)
  expect(toggle).toBeChecked()
  expect(usePreferencesStore.getState().showCalendarControls).toBe(true)
  fireEvent.click(toggle)
  expect(toggle).not.toBeChecked()
  expect(usePreferencesStore.getState().showCalendarControls).toBe(false)
})

it('shows the end of published dates and clears it on a country change', async () => {
  renderSettings('en')
  fireEvent.click(screen.getByRole('combobox', { name: 'Public holidays None' }))
  fireEvent.click(screen.getByRole('option', { name: 'Spain' }))
  expect(screen.queryByText(/not published here yet/)).toBeNull()
  fireEvent.change(screen.getByRole('combobox', { name: 'State or region' }), { target: { value: 'MD' } })
  expect(await screen.findByText('Public holidays for 2028 not published here yet')).toBeVisible()
  expect(screen.getByText(/^2026–2027 ·/)).toBeVisible()
  fireEvent.click(screen.getByRole('combobox', { name: 'Public holidays Spain' }))
  fireEvent.click(screen.getByRole('option', { name: 'United States' }))
  expect(screen.queryByText(/not published here yet/)).toBeNull()
  fireEvent.change(screen.getByRole('combobox', { name: 'State or region' }), { target: { value: 'WA' } })
  expect(await screen.findByText(/^2026–2028 ·/)).toBeVisible()
  fireEvent.click(screen.getByRole('combobox', { name: 'Public holidays United States' }))
  fireEvent.click(screen.getByRole('option', { name: 'None' }))
})

it.each(['web', 'android', 'desktop', 'ios'] as const)('keeps private links off until this account opts in on %s', platform => {
  if (platform !== 'web') calls[platform] = true
  renderSettings()
  const toggle = () => screen.getByRole('switch', { name: 'Link events, tasks, notes and contacts' })
  expect(toggle()).not.toBeChecked()
  fireEvent.click(toggle())
  expect(toggle()).toBeChecked()
  act(() => useEtebaseStore.setState({ accountFingerprint: 'account-b' }))
  expect(toggle()).not.toBeChecked()
  act(() => useEtebaseStore.setState({ accountFingerprint: 'account-a' }))
  expect(toggle()).toBeChecked()
  fireEvent.click(toggle())
  expect(toggle()).not.toBeChecked()
})

it('turns subtasks and time tracking on separately, for this account only', () => {
  useExperimentalStore.setState({ subtasksAccounts: [], timeTrackingAccounts: [] })
  renderSettings()
  const subtasks = screen.getByRole('switch', { name: 'Subtasks' })
  const time = screen.getByRole('switch', { name: 'Time tracking for tasks' })
  expect(subtasks).not.toBeChecked()
  expect(time).not.toBeChecked()
  fireEvent.click(subtasks)
  expect(subtasks).toBeChecked()
  expect(time).not.toBeChecked()
  expect(useExperimentalStore.getState()).toMatchObject({ subtasksAccounts: ['account-a'], timeTrackingAccounts: [] })
  fireEvent.click(time)
  fireEvent.click(subtasks)
  expect(useExperimentalStore.getState()).toMatchObject({ subtasksAccounts: [], timeTrackingAccounts: ['account-a'] })
})
