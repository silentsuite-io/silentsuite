import { act, cleanup, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { logIn, signUp } from '@silentsuite/core'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { etebaseLogIn, etebaseSignUp } from '@/app/lib/etebase-auth'
import { SlowKeyNote } from '../slow-key-note'

vi.mock('@silentsuite/core', () => ({
  logIn: vi.fn(), signUp: vi.fn(), saveSession: async () => 'saved', getAccountFingerprint: () => 'fp',
}))
vi.mock('@/app/lib/mfa', () => ({ captureMfaAttempt: () => ({}), completeMfaLogin: () => new Promise(() => {}) }))

const NOTE = /still calculating your key/
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

it('explains a slow sign-up after five seconds, until the account is there', async () => {
  let finish = (_: unknown) => {}
  vi.mocked(signUp).mockReturnValue(new Promise((resolve) => { finish = resolve }) as never)
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Linux; Android 10; K)')
  renderWithIntl(<SlowKeyNote signIn={false} />)
  const signup = etebaseSignUp('a@example.com', 'pw')
  await wait(4_900)
  expect(screen.queryByText(NOTE)).toBeNull()
  await wait(200)
  expect(screen.getByText(NOTE)).not.toHaveTextContent('Android app')
  await act(async () => { finish({ authToken: 't' }); await signup })
  expect(screen.queryByText(NOTE)).toBeNull()
})

it('names the Android app for a slow sign-in on an Android phone and stops for the 2FA code', async () => {
  let askForCode = () => {}
  vi.mocked(logIn).mockImplementation(((_s: string, _e: string, _p: string, options: { onMfaRequired: (c: unknown) => Promise<unknown> }) =>
    new Promise((_resolve, reject) => { askForCode = () => { options.onMfaRequired({}).catch(reject) } })) as never)
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Linux; Android 10; K)')
  renderWithIntl(<SlowKeyNote signIn />)
  void etebaseLogIn('a@example.com', 'pw')
  await wait(5_200)
  expect(screen.getByText(NOTE)).toHaveTextContent('faster in our Android app')
  act(() => askForCode())
  expect(screen.queryByText(NOTE)).toBeNull()
})

it('goes away when the calculation fails', async () => {
  let fail = (_: Error) => {}
  vi.mocked(signUp).mockReturnValue(new Promise((_resolve, reject) => { fail = reject }) as never)
  renderWithIntl(<SlowKeyNote signIn={false} />)
  const signup = etebaseSignUp('a@example.com', 'pw').catch(() => {})
  await wait(5_200)
  expect(screen.getByText(NOTE)).toBeVisible()
  await act(async () => { fail(new Error('offline')); await signup })
  expect(screen.queryByText(NOTE)).toBeNull()
})
