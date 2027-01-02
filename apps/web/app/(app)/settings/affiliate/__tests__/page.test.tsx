import { act, fireEvent, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { fetchAffiliate, readReferralExperiment, writeReferralExperiment } from '@/app/lib/hosted-referrals'
import SettingsLayout from '../../layout'
import { ReferralSetting } from '../../experimental/referral-setting'
import { ReferralSettings } from '../../subscription/referral-settings'
import AffiliatePage from '../page'

const state = vi.hoisted(() => ({ user: { id: 'alice' }, pathname: '/settings/affiliate', epoch: 1 }))
vi.mock('@/app/stores/use-auth-store', () => ({
  useAuthStore: Object.assign((select: (value: typeof state) => unknown) => select(state), { getState: () => state }),
}))
vi.mock('@/app/lib/account-epoch', () => ({ getAccountEpoch: () => state.epoch }))
vi.mock('next/navigation', () => ({ usePathname: () => state.pathname, useRouter: () => ({}) }))

const initial = {
  reward: null, code: null, termsVersion: 2, percent: 35, months: 3, payoutEnabled: false,
  availableMinor: 0, pendingMinor: 0, reservedMinor: 0, paidMinor: 0, earnedMonths: 0,
}
const member = { ...initial, reward: 'time', code: 'ABCDEFGHIJ', availableMinor: 3600, pendingMinor: 1080, earnedMonths: 6 }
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
  expect(screen.queryByRole('link', { name: 'Invite a friend' })).toBeNull()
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
  expect(await screen.findByText('Invitations are unavailable.')).toBeVisible()
  expect(fetcher).toHaveBeenCalledTimes(1)
  expect(fetcher).toHaveBeenCalledWith(expect.stringMatching(/\/referrals\/affiliate-availability$/),
    expect.objectContaining({ credentials: 'omit', cache: 'no-store' }))
})

it('hides both closed programs even with an earlier opt-in', async () => {
  state.pathname = '/settings/experimental'
  writeReferralExperiment(true)
  fetcher.mockReset().mockImplementation(async () => Response.json({ enabled: false }))
  renderWithIntl(<SettingsLayout><ReferralSetting /><ReferralSettings account="alice" epoch={1} /></SettingsLayout>)
  await act(async () => {})
  expect(screen.queryByRole('switch', { name: /Invite a friend|Affiliate/ })).toBeNull()
  expect(fetcher).toHaveBeenCalledTimes(2)
  expect(fetcher).toHaveBeenLastCalledWith(expect.stringMatching(/\/referrals\/availability$/), expect.anything())
})

it('keeps the invitation choice when only invitations are open', async () => {
  state.pathname = '/settings/experimental'
  fetcher.mockReset().mockResolvedValueOnce(Response.json({ enabled: false })).mockResolvedValueOnce(Response.json({ enabled: true }))
  renderWithIntl(<SettingsLayout><ReferralSetting /></SettingsLayout>)
  const toggle = await screen.findByRole('switch', { name: 'Invite a friend' })
  expect(toggle).not.toBeChecked()
  fireEvent.click(toggle)
  expect(toggle).toBeChecked()
  expect(readReferralExperiment()).toBe(true)
  fireEvent.click(toggle)
  expect(readReferralExperiment()).toBe(false)
})

it('keeps earlier invitation totals visible without offering old codes when Affiliate opens', async () => {
  state.pathname = '/settings/subscription'
  writeReferralExperiment(true)
  fetcher.mockResolvedValueOnce(Response.json({ eligible: false, code: null, pendingCount: 2, earnedCount: 1 }))
  renderWithIntl(<SettingsLayout><ReferralSettings account="alice" epoch={1} /></SettingsLayout>)
  expect(await screen.findByText('2 pending · 1 earned')).toBeVisible()
  expect(screen.queryByText(/30 extra days/)).toBeNull()
  expect(screen.queryByRole('button', { name: 'Get invitation code' })).toBeNull()
})

it('lets a member check rewards on request with the switch off, without joining or showing a link', async () => {
  state.pathname = '/settings/experimental'
  fetcher.mockResolvedValueOnce(Response.json(member))
  renderWithIntl(<SettingsLayout><ReferralSetting /></SettingsLayout>)
  const rewards = await screen.findByRole('button', { name: 'Rewards' })
  expect(fetcher).toHaveBeenCalledTimes(1)
  fireEvent.click(rewards)
  expect(await screen.findByText('6 months')).toBeVisible()
  expect(screen.getByText('6 months')).toBeVisible()
  expect(screen.getByRole('switch', { name: 'Invite a friend' })).not.toBeChecked()
  expect(screen.queryByLabelText('Your link')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Get my link' })).toBeNull()
  expect(fetcher).toHaveBeenLastCalledWith(expect.stringMatching(/\/subscription\/affiliate$/), expect.objectContaining({ method: 'GET' }))
})

it('opens from Experimental, requires consent, issues a time-only code and copies a fragment link', async () => {
  state.pathname = '/settings/experimental'
  fetcher.mockResolvedValueOnce(Response.json(initial)).mockResolvedValueOnce(Response.json(member))
  const view = renderWithIntl(<SettingsLayout><ReferralSetting /></SettingsLayout>)
  const toggle = await screen.findByRole('switch', { name: 'Invite a friend' })
  expect(toggle).not.toBeChecked()
  expect(screen.queryByRole('link', { name: 'Invite a friend' })).toBeNull()
  fireEvent.click(toggle)
  expect(screen.getByRole('link', { name: 'Invite a friend' })).toHaveAttribute('href', '/settings/affiliate')
  state.pathname = '/settings/affiliate'
  view.rerender(page)
  const join = await screen.findByRole('button', { name: 'Get my link' })
  expect(join).toBeDisabled()
  expect(screen.queryByRole('radio')).toBeNull()
  expect(screen.getByText(/both get 3 extra months/)).toBeVisible()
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
  act(() => writeReferralExperiment(false))
  expect(screen.queryByLabelText('Your link')).toBeNull()
})

it('checks a code privately and applies it to the signed-in account', async () => {
  state.pathname = '/settings/subscription'
  writeReferralExperiment(true)
  fetcher.mockResolvedValueOnce(Response.json({ eligible: false, canApply: true, code: null, pendingCount: 0, earnedCount: 0 }))
    .mockResolvedValueOnce(Response.json({ months: 3 })).mockResolvedValueOnce(Response.json({ months: 3 }))
  renderWithIntl(<SettingsLayout><ReferralSettings account="alice" epoch={1} /></SettingsLayout>)
  fireEvent.click(await screen.findByText('Have a code?'))
  fireEvent.change(screen.getByLabelText('Invitation code (optional)'), { target: { value: 'abcdefghij' } })
  expect(await screen.findByText('3 months extra with your first year')).toBeVisible()
  expect(fetcher).toHaveBeenLastCalledWith(expect.stringMatching(/referrals\/check$/), expect.objectContaining({ credentials: 'omit' }))
  fireEvent.click(screen.getByText('Apply code'))
  expect(await screen.findByText('Code applied.')).toBeVisible()
  expect(fetcher).toHaveBeenLastCalledWith(expect.stringMatching(/subscription\/invitation$/),
    expect.objectContaining({ credentials: 'include', body: JSON.stringify({ code: member.code }) }))
})

it('rejects unknown rules, malformed links and invalid amounts', async () => {
  for (const change of [{ termsVersion: 1 }, { reward: 'cash' }, { code: 'bad' }, { reward: null }, { pendingMinor: 0.1 }, { earnedMonths: -1 }]) {
    expect(await fetchAffiliate(async () => Response.json({ ...member, ...change }))).toBeNull()
  }
})

it('shows existing rewards without a link or enrollment controls after membership lapses', async () => {
  writeReferralExperiment(true)
  fetcher.mockResolvedValueOnce(Response.json({ ...member, code: null }))
  renderWithIntl(page)
  expect(await screen.findByText('6 months')).toBeVisible()
  expect(screen.queryByLabelText('Your link')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Get my link' })).toBeNull()
  expect(screen.queryByRole('radio')).toBeNull()
})
