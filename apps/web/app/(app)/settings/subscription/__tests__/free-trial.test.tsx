import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { FreeTrialButton } from '../free-trial'

const state = vi.hoisted(() => ({ user: { id: 'alice' }, epoch: 1 }))
vi.mock('@/app/stores/use-auth-store', () => ({ useAuthStore: { getState: () => state } }))
vi.mock('@/app/lib/account-epoch', () => ({ getAccountEpoch: () => state.epoch }))

beforeEach(() => {
  state.user = { id: 'alice' }
  state.epoch = 1
})
afterEach(() => { vi.unstubAllGlobals() })

const success = () => Response.json({ trialEndsAt: '2027-01-01T12:00:00.000Z' })

it('starts only on click and refreshes once after confirmation', async () => {
  const request = vi.fn().mockResolvedValue(success())
  vi.stubGlobal('fetch', request)
  const started = vi.fn()
  renderWithIntl(<FreeTrialButton onStarted={started} />)
  expect(request).not.toHaveBeenCalled()
  const button = screen.getByRole('button', { name: 'Try Premium for 7 days' })
  fireEvent.click(button)
  fireEvent.click(button)
  await waitFor(() => expect(started).toHaveBeenCalledTimes(1))
  expect(request).toHaveBeenCalledTimes(1)
  expect(request).toHaveBeenCalledWith(expect.stringMatching(/\/subscription\/start-free-trial$/), {
    method: 'POST', credentials: 'include', headers: { 'X-Account-Id': 'alice' },
  })
})

it.each(['account', 'epoch', 'unmount'])('ignores a late response after %s changes', async change => {
  let reply!: (response: Response) => void
  vi.stubGlobal('fetch', () => new Promise<Response>(resolve => { reply = resolve }))
  const started = vi.fn()
  const view = renderWithIntl(<FreeTrialButton onStarted={started} />)
  fireEvent.click(screen.getByRole('button'))
  if (change === 'account') state.user = { id: 'bob' }
  if (change === 'epoch') state.epoch++
  if (change === 'unmount') view.unmount()
  await act(async () => reply(success()))
  expect(started).not.toHaveBeenCalled()
})

it('allows retry after an ambiguous response and stops on a conflict', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({})).mockResolvedValueOnce(new Response(null, { status: 409 })))
  const started = vi.fn()
  renderWithIntl(<FreeTrialButton onStarted={started} />)
  fireEvent.click(screen.getByRole('button'))
  expect(await screen.findByText(/Couldn’t confirm/)).toBeVisible()
  fireEvent.click(screen.getByRole('button'))
  expect(await screen.findByText(/trial is unavailable/)).toBeVisible()
  expect(screen.getByRole('button')).toBeDisabled()
  expect(started).not.toHaveBeenCalled()
})
