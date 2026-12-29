import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { publishReminderProblems } from '@/app/lib/android-reminder-problem'
import { NotificationPrompt } from '../notification-prompt'

const bridge = vi.hoisted(() => ({ request: vi.fn(), close: vi.fn() }))
vi.mock('@/app/lib/android-bundle', async original => ({ ...await original<object>(), isAndroidBundle: true }))
vi.mock('@/app/lib/android-settings-channel', async original => ({ ...await original<object>(), connectAndroidSettings: () => bridge }))

const ready = { enabled: true, exact: true, permitted: true, limited: false, retrying: false, calendar: 'v1', tasks: 'v1', kept: ['calendar' as const] }

beforeEach(() => {
  bridge.request.mockReset().mockResolvedValue(null)
  window.history.replaceState(null, '', '/calendar/')
})

it.each([
  [{ ...ready, enabled: false }, 'Turn on', { operation: 'setReminders', args: { enabled: true } }],
  [{ ...ready, permitted: false }, 'Turn on', { operation: 'openNotificationSettings', args: {} }],
  [{ ...ready, calendar: '' }, 'Remove copies', { operation: 'removePhoneCopies', args: { type: 'calendar' } }],
])('says beside the reminder that it stays silent and repairs it in place', async (status, action, command) => {
  const focus = vi.fn()
  window.addEventListener('focus', focus)
  renderWithIntl(<NotificationPrompt />)
  expect(screen.queryByRole('button')).toBeNull()
  act(() => publishReminderProblems(status))
  fireEvent.click(screen.getByRole('button', { name: action }))
  await waitFor(() => expect(focus).toHaveBeenCalled())
  window.removeEventListener('focus', focus)
  expect(bridge.request).toHaveBeenCalledExactlyOnceWith(command)
  act(() => publishReminderProblems(ready))
  expect(screen.queryByRole('button')).toBeNull()
})

it('is silent about types that Android rings for', () => {
  act(() => publishReminderProblems({ ...ready, enabled: false, calendar: '', tasks: '', kept: [] }))
  renderWithIntl(<NotificationPrompt />)
  expect(screen.queryByRole('button')).toBeNull()
})
