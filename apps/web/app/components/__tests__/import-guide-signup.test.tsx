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
  expect(await screen.findByText('On this computer', {}, { timeout: 5000 })).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Close guide' }))
  expect(screen.getByText('Calendar workspace')).toBeVisible()
})
it('leaves signup with an app return link to the app', () => {
  useAuthStore.getState().completeSignup(false)
  renderWithIntl(<CalendarPage />)
  expect(screen.getByText('Calendar workspace')).toBeVisible()
})

it('starts with sources after desktop signup, even after navigation clears the hint', async () => {
  history.replaceState(null, '', '/signup/#desktop')
  useAuthStore.getState().completeSignup(true)
  history.replaceState(null, '', '/calendar/')
  renderWithIntl(<CalendarPage />)
  expect(await screen.findByText('Start a new calendar')).toBeVisible()
  expect(screen.queryByText('On your Android phone')).toBeNull()
})

it('does not treat a desktop hint as signup proof', () => {
  history.replaceState(null, '', '/signup/#desktop')
  useAuthStore.getState().completeSignup(false)
  history.replaceState(null, '', '/calendar/')
  renderWithIntl(<CalendarPage />)
  expect(screen.getByText('Calendar workspace')).toBeVisible()
})

it('retains the desktop choice through a payment redirect without a fragment', async () => {
  history.replaceState(null, '', '/signup/')
  const auth = useAuthStore.getState()
  auth.prepareSignupDraft('new@example.test', false, false, true)
  useAuthStore.setState({ pendingSignup: { ...useAuthStore.getState().pendingSignup!, paymentSessionToken: 'test-payment' } })
  auth.saveSignupStateForRedirect('annual')
  const restored = auth.restoreSignupStateFromRedirect()
  expect(restored?.pendingSignup.paymentSessionToken).toBe('test-payment')
  useAuthStore.setState({ pendingSignup: { ...auth.pendingSignup!, ...restored!.pendingSignup } })
  auth.completeSignup(true)
  renderWithIntl(<CalendarPage />)
  expect(await screen.findByText('Start a new calendar')).toBeVisible()
})
