import { fireEvent, screen } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import CalendarPage from '@/app/(app)/calendar/page'

vi.mock('next/dynamic', () => ({ default: () => () => <div>Calendar workspace</div> }))

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  useAuthStore.setState({
    pendingSignup: {
      email: 'new@example.test', billingSessionUserId: 'new',
      provisionedUser: { id: 'new', planId: 'early_annual', isAdmin: false },
      provisionedSubscriptionStatus: 'active',
    },
    fetchSubscription: vi.fn(),
  })
  useEtebaseStore.setState({
    accountFingerprint: 'new-vault', isInitialized: true, itemTypeMap: new Map(),
    domainLoadState: { calendar: 'loaded', tasks: 'loaded', contacts: 'loaded', notes: 'loaded', preferences: 'loaded' },
  })
})

it('opens the guide on the first web workspace after confirmed signup', async () => {
  useAuthStore.getState().completeSignup(true)
  renderWithIntl(<CalendarPage />)
  expect(await screen.findByText('Where is your calendar now?')).toBeVisible()
  fireEvent.click(screen.getByText('Not now'))
  expect(screen.getByText('Calendar workspace')).toBeVisible()
})
it('leaves signup with an app return link to the app', () => {
  useAuthStore.getState().completeSignup(false)
  renderWithIntl(<CalendarPage />)
  expect(screen.getByText('Calendar workspace')).toBeVisible()
})
