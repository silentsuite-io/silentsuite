import { act, fireEvent, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { fetchAffiliate, writeReferralExperiment } from '@/app/lib/hosted-referrals'
import SettingsLayout from '../../layout'
import { ReferralSetting } from '../../experimental/referral-setting'
import AffiliatePage from '../page'

const state = vi.hoisted(() => ({ user: { id: 'alice' }, pathname: '/settings/affiliate', epoch: 1 }))
vi.mock('@/app/stores/use-auth-store', () => ({
  useAuthStore: Object.assign((select: (value: typeof state) => unknown) => select(state), { getState: () => state }),
}))
vi.mock('@/app/lib/account-epoch', () => ({ getAccountEpoch: () => state.epoch }))
vi.mock('next/navigation', () => ({ usePathname: () => state.pathname, useRouter: () => ({}) }))

const initial = {
  reward: null, code: null, termsVersion: 1, percent: 35, months: 6, payoutEnabled: false,
  availableMinor: 0, pendingMinor: 0, reservedMinor: 0, paidMinor: 0, earnedMonths: 0,
}
const member = { ...initial, reward: 'time', code: 'ABCDEFGHIJKLMNOP', availableMinor: 3600, pendingMinor: 1080, earnedMonths: 6 }
const page = <SettingsLayout><AffiliatePage /></SettingsLayout>
const fetcher = vi.fn()

beforeEach(() => {
  state.pathname = '/settings/affiliate'
  state.epoch = 1
  localStorage.clear()
  vi.stubGlobal('fetch', fetcher.mockReset().mockResolvedValueOnce(Response.json({ enabled: true })))
})
afterEach(() => vi.unstubAllGlobals())

it('requires local opt-in and a hosted account even on a direct visit', async () => {
  const view = renderWithIntl(page)
  expect(screen.queryByRole('link', { name: 'Affiliate' })).toBeNull()
  view.unmount()
  localStorage.setItem('silentsuite-server-url', 'https://dav.example.test')
  writeReferralExperiment(true)
  renderWithIntl(page)
  await act(async () => {})
  expect(fetcher).not.toHaveBeenCalled()
})

it('does not request account data when the affiliate program is closed', async () => {
  writeReferralExperiment(true)
  fetcher.mockReset().mockResolvedValueOnce(Response.json({ enabled: false }))
  renderWithIntl(page)
  expect(await screen.findByText('Affiliate is unavailable.')).toBeVisible()
  expect(fetcher).toHaveBeenCalledTimes(1)
  expect(fetcher).toHaveBeenCalledWith(expect.stringMatching(/\/referrals\/affiliate-availability$/),
    expect.objectContaining({ credentials: 'omit', cache: 'no-store' }))
})

it('opens from Experimental, requires consent, saves the chosen reward and copies a fragment link', async () => {
  state.pathname = '/settings/experimental'
  fetcher.mockResolvedValueOnce(Response.json(initial)).mockResolvedValueOnce(Response.json(member))
  const view = renderWithIntl(<SettingsLayout><ReferralSetting /></SettingsLayout>)
  const toggle = await screen.findByRole('switch', { name: 'Affiliate' })
  expect(toggle).not.toBeChecked()
  expect(screen.queryByRole('link', { name: 'Affiliate' })).toBeNull()
  fireEvent.click(toggle)
  expect(screen.getByRole('link', { name: 'Affiliate' })).toHaveAttribute('href', '/settings/affiliate')
  state.pathname = '/settings/affiliate'
  view.rerender(page)
  const join = await screen.findByRole('button', { name: 'Get my link' })
  expect(join).toBeDisabled()
  expect(screen.getByRole('radio', { name: /35% in cash/ })).toBeChecked()
  expect(screen.getByText(/Every payment, including renewals/)).toBeVisible()
  fireEvent.click(screen.getByRole('radio', { name: /6 months/ }))
  fireEvent.click(screen.getByRole('checkbox', { name: /accept/ }))
  expect(fetcher).toHaveBeenCalledTimes(2)
  fireEvent.click(join)
  const link = `${window.location.origin}/invite#${member.code}`
  expect(await screen.findByLabelText('Your link')).toHaveValue(link)
  expect(fetcher).toHaveBeenLastCalledWith(expect.stringMatching(/\/subscription\/affiliate$/),
    expect.objectContaining({ method: 'POST', credentials: 'include', cache: 'no-store',
      body: JSON.stringify({ reward: 'time', termsVersion: 1 }) }))
  expect(screen.getByText('€10.80')).toBeVisible()
  expect(screen.getByText(/€14 more/)).toBeVisible()
  expect(screen.getByText('6 months')).toBeVisible()
  const writeText = vi.fn().mockResolvedValue(undefined)
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
  fireEvent.click(screen.getByRole('button', { name: 'Copy link' }))
  expect(await screen.findByText('Link copied.')).toBeVisible()
  expect(writeText).toHaveBeenCalledWith(link)
  expect(JSON.stringify([localStorage, sessionStorage])).not.toContain(member.code)
  act(() => writeReferralExperiment(false))
  expect(screen.queryByLabelText('Your link')).toBeNull()
})

it('keeps payouts unavailable above €50 and ignores a save response after an account change', async () => {
  writeReferralExperiment(true)
  let finish!: (response: Response) => void
  fetcher.mockResolvedValueOnce(Response.json({ ...member, availableMinor: 5400 }))
    .mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  renderWithIntl(page)
  expect(await screen.findByText('€54')).toBeVisible()
  expect(screen.getByText(/Payouts are currently unavailable/)).toBeVisible()
  expect(screen.queryByRole('button', { name: /payout/i })).toBeNull()
  fireEvent.click(screen.getByRole('radio', { name: /cash/ }))
  fireEvent.click(screen.getByRole('button', { name: 'Save reward' }))
  expect(JSON.parse(fetcher.mock.calls[2][1].body)).toEqual({ reward: 'cash', termsVersion: 1 })
  state.epoch++
  await act(async () => finish(Response.json({ ...member, reward: 'cash' })))
  expect(screen.queryByText('Reward saved.')).toBeNull()
})

it('rejects unknown rules, malformed links and invalid amounts', async () => {
  for (const change of [{ termsVersion: 2 }, { code: 'bad' }, { reward: null }, { pendingMinor: 0.1 }, { earnedMonths: -1 }]) {
    expect(await fetchAffiliate(async () => Response.json({ ...member, ...change }))).toBeNull()
  }
})
