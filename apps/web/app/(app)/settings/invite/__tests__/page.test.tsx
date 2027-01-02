import { fireEvent, screen, act } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { fetchInvite } from '@/app/lib/hosted-referrals'
import SettingsLayout from '../../layout'
import OldInvitePage from '../../affiliate/page'
import { ApplyInvitation } from '../../subscription/apply-invitation'
import InvitePage from '../page'

const state = vi.hoisted(() => ({ user: { id: 'alice' } as { id: string; isAdmin?: boolean }, pathname: '/settings/invite', epoch: 1 }))
const redirect = vi.hoisted(() => vi.fn())
vi.mock('@/app/stores/use-auth-store', () => ({
  useAuthStore: Object.assign((select: (value: typeof state) => unknown) => select(state), { getState: () => state }),
}))
vi.mock('@/app/lib/account-epoch', () => ({ getAccountEpoch: () => state.epoch }))
vi.mock('next/navigation', () => ({ usePathname: () => state.pathname, useRouter: () => ({}), redirect }))

const initial = {
  reward: null, code: null, termsVersion: 2, percent: 35, months: 3, payoutEnabled: false,
  availableMinor: 0, pendingMinor: 0, reservedMinor: 0, paidMinor: 0, earnedMonths: 0,
}
const member = { ...initial, reward: 'time', code: 'ABCDEFGHIJ', availableMinor: 3600, pendingMinor: 1080, earnedMonths: 6 }
const page = <SettingsLayout><InvitePage /></SettingsLayout>
const apply = <SettingsLayout><ApplyInvitation account="alice" epoch={1} /></SettingsLayout>
const fetcher = vi.fn()

beforeEach(() => {
  state.pathname = '/settings/invite'
  state.user = { id: 'alice' }
  localStorage.clear()
  vi.stubGlobal('fetch', fetcher.mockReset().mockResolvedValueOnce(Response.json({ enabled: true })))
})
afterEach(() => vi.unstubAllGlobals())

it('sends the old address to the new one', () => {
  OldInvitePage()
  expect(redirect).toHaveBeenCalledWith('/settings/invite')
})

it.each(['own server', 'administrator'])('never asks for an account on %s', async kind => {
  if (kind === 'own server') localStorage.setItem('silentsuite-server-url', 'https://dav.example.test')
  else state.user = { id: 'alice', isAdmin: true }
  renderWithIntl(page)
  expect(await screen.findByText('Invitations are unavailable.')).toBeVisible()
  expect(screen.queryByRole('link', { name: 'Invite a friend' })).toBeNull()
  expect(fetcher).not.toHaveBeenCalled()
})

it('shows nothing and asks for no account data while invitations are closed', async () => {
  fetcher.mockReset().mockResolvedValue(Response.json({ enabled: false }))
  renderWithIntl(<SettingsLayout><InvitePage /><ApplyInvitation account="alice" epoch={1} /></SettingsLayout>)
  expect(await screen.findByText('Invitations are unavailable.')).toBeVisible()
  expect(screen.queryByRole('link', { name: 'Invite a friend' })).toBeNull()
  expect(fetcher).toHaveBeenCalledTimes(1)
  expect(fetcher).toHaveBeenCalledWith(expect.stringMatching(/\/referrals\/affiliate-availability$/),
    expect.objectContaining({ credentials: 'omit', cache: 'no-store' }))
})

it('is open to every member, asks for consent, and copies a link that keeps the code out of requests', async () => {
  fetcher.mockResolvedValueOnce(Response.json(initial)).mockResolvedValueOnce(Response.json(member))
  renderWithIntl(page)
  const join = await screen.findByRole('button', { name: 'Get my link' })
  expect(screen.getByRole('link', { name: /Invite a friend/ })).toHaveAttribute('href', '/settings/invite')
  expect(join).toBeDisabled()
  expect(screen.getByText(/both get 3 extra months/)).toBeVisible()
  expect(screen.getByRole('link', { name: 'invitation rules' })).toHaveAttribute('href', 'https://silentsuite.io/terms')
  fireEvent.click(screen.getByRole('checkbox', { name: /accept/ }))
  expect(fetcher).toHaveBeenCalledTimes(2)
  fireEvent.click(join)
  const link = `${window.location.origin}/invite#${member.code}`
  expect(await screen.findByLabelText('Your link')).toHaveValue(link)
  expect(fetcher).toHaveBeenLastCalledWith(expect.stringMatching(/\/subscription\/affiliate$/),
    expect.objectContaining({ method: 'POST', credentials: 'include', cache: 'no-store',
      body: JSON.stringify({ reward: 'time', termsVersion: 2 }) }))
  expect(screen.getByText(member.code)).toBeVisible()
  expect(screen.getByText('6 months')).toBeVisible()
  const writeText = vi.fn().mockResolvedValue(undefined)
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
  fireEvent.click(screen.getByRole('button', { name: 'Copy link' }))
  expect(await screen.findByText('Link copied.')).toBeVisible()
  expect(writeText).toHaveBeenCalledWith(link)
  expect(JSON.stringify([localStorage, sessionStorage])).not.toContain(member.code)
  expect(document.body.textContent).not.toMatch(/affiliate|cash|payout|€|%/i)
})

it('shows earned months without a link once Premium has ended', async () => {
  fetcher.mockResolvedValueOnce(Response.json({ ...member, code: null }))
  renderWithIntl(page)
  expect(await screen.findByText('6 months')).toBeVisible()
  expect(screen.queryByLabelText('Your link')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Get my link' })).toBeNull()
})

it('checks a code privately and applies it to the signed-in account', async () => {
  fetcher.mockResolvedValueOnce(Response.json({ canApply: true }))
    .mockResolvedValueOnce(Response.json({ months: 3 })).mockResolvedValueOnce(Response.json({ months: 3 }))
  renderWithIntl(apply)
  fireEvent.click(await screen.findByText('Have a code?'))
  fireEvent.change(screen.getByLabelText('Invitation code (optional)'), { target: { value: 'abcdefghij' } })
  expect(await screen.findByText('3 months extra with your first year')).toBeVisible()
  expect(fetcher).toHaveBeenLastCalledWith(expect.stringMatching(/referrals\/check$/), expect.objectContaining({ credentials: 'omit' }))
  fireEvent.click(screen.getByText('Apply code'))
  expect(await screen.findByText(/Code applied\./)).toBeVisible()
  expect(fetcher).toHaveBeenLastCalledWith(expect.stringMatching(/subscription\/invitation$/),
    expect.objectContaining({ credentials: 'include', body: JSON.stringify({ code: member.code }) }))
})

it('says under the field that a code does not exist, and keeps Apply off', async () => {
  fetcher.mockResolvedValueOnce(Response.json({ canApply: true })).mockResolvedValueOnce(new Response(null, { status: 404 }))
  renderWithIntl(apply)
  fireEvent.click(await screen.findByText('Have a code?'))
  const field = screen.getByLabelText('Invitation code (optional)')
  fireEvent.change(field, { target: { value: 'some-name' } })
  expect(field).toBeValid()
  expect(await screen.findByText(/doesn’t exist/)).toHaveClass('text-red-600')
  expect(field).toBeInvalid()
  expect(screen.getByText('Apply code')).toBeDisabled()
})

it.each([[200, /Code applied\. 3 months extra/], [404, /doesn’t exist/]] as const)('lets Apply try again after a failed check (%i)', async (status, text) => {
  fetcher.mockResolvedValueOnce(Response.json({ canApply: true })).mockResolvedValueOnce(new Response(null, { status: 429 }))
    .mockResolvedValueOnce(status === 200 ? Response.json({ months: 3 }) : new Response(null, { status }))
  renderWithIntl(apply)
  fireEvent.click(await screen.findByText('Have a code?'))
  fireEvent.change(screen.getByLabelText('Invitation code (optional)'), { target: { value: 'abcdefghij' } })
  expect(await screen.findByText(/Couldn’t check the code/)).toBeVisible()
  fireEvent.click(screen.getByText('Apply code'))
  expect(await screen.findByText(text)).toBeVisible()
})

it('asks to cancel an open card payment first, cancels that one and then offers the field', async () => {
  const payment = '6d1f0a94-8c52-4b7e-9f31-2a5d6e8b0c47'
  fetcher.mockResolvedValueOnce(Response.json({ canApply: false, cancelFirst: payment }))
    .mockResolvedValueOnce(Response.json({ type: 'provider-cancellation-failed' }, { status: 502 }))
    .mockResolvedValueOnce(Response.json({ cancelled: true, flowKind: 'stripe_pay_now' }))
    .mockResolvedValueOnce(Response.json({ canApply: true }))
  renderWithIntl(apply)
  fireEvent.click(await screen.findByText('Have a code?'))
  expect(screen.getByText('Cancel your open card payment first.')).toBeVisible()
  expect(screen.queryByLabelText('Invitation code (optional)')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Cancel card payment' }))
  expect(await screen.findByRole('alert')).toHaveTextContent(/would not cancel this payment/)
  fireEvent.click(screen.getByRole('button', { name: 'Cancel card payment' }))
  expect(await screen.findByLabelText('Invitation code (optional)')).toHaveFocus()
  expect(fetcher).toHaveBeenCalledWith(expect.stringMatching(/payment-flows\/cancel$/),
    expect.objectContaining({ method: 'POST', body: JSON.stringify({ expectedAuthorityId: payment }) }))
  expect(fetcher).toHaveBeenCalledTimes(5)
})

it.each([
  ['an open payment', { canApply: false, cancelFirst: '6d1f0a94-8c52-4b7e-9f31-2a5d6e8b0c47' }, 'Cancel your open card payment first.'],
  ['anything else', { canApply: false }, 'You can’t use this code on this account.'],
] as const)('asks Billing again when a code is refused because of %s', async (_, answer, text) => {
  fetcher.mockResolvedValueOnce(Response.json({ canApply: true })).mockResolvedValueOnce(Response.json({ months: 3 }))
    .mockResolvedValueOnce(new Response(null, { status: 409 })).mockResolvedValueOnce(Response.json(answer))
  renderWithIntl(apply)
  fireEvent.click(await screen.findByText('Have a code?'))
  fireEvent.change(screen.getByLabelText('Invitation code (optional)'), { target: { value: 'abcdefghij' } })
  await screen.findByText('3 months extra with your first year')
  fireEvent.click(screen.getByText('Apply code'))
  expect(await screen.findByText(text)).toBeVisible()
  await act(async () => {})
  expect(screen.getByText(text)).toBeVisible()
  expect(fetcher).toHaveBeenCalledTimes(5)
})

it('offers no field to an account that may not use a code', async () => {
  fetcher.mockResolvedValueOnce(Response.json({ canApply: false }))
  renderWithIntl(apply)
  await act(async () => {})
  expect(fetcher).toHaveBeenCalledTimes(2)
  expect(screen.queryByText('Have a code?')).toBeNull()
})

it('rejects unknown rules, malformed codes and invalid amounts', async () => {
  for (const change of [{ termsVersion: 1 }, { reward: 'cash' }, { code: 'bad' }, { reward: null }, { pendingMinor: 0.1 }, { earnedMonths: -1 }]) {
    expect(await fetchInvite(async () => Response.json({ ...member, ...change }))).toBeNull()
  }
})
