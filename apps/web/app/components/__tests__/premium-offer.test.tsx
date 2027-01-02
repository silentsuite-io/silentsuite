import { act, fireEvent, render, screen } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import en from '@/messages/en.json'
import { offerPremium, usePremiumStore } from '@/app/stores/use-premium-store'
import { fetchAuthenticatedAccountOffer } from '@/app/lib/billing-v2'
import { PremiumButton, PremiumDialog, SettingsPremiumCard } from '../premium-offer'

const env = vi.hoisted(() => ({ android: false, ios: false, userId: 'hosted', status: 'active', plan: 'free' as 'free' | 'premium' | null }))
vi.mock('@/app/lib/android-bundle', async (original) => ({
  ...await original<typeof import('@/app/lib/android-bundle')>(),
  get isAndroidBundle() { return env.android },
}))
vi.mock('@/app/lib/ios-store', async (original) => ({
  ...await original<typeof import('@/app/lib/ios-store')>(),
  get isIOSStore() { return env.ios },
}))
vi.mock('@/app/stores/use-auth-store', () => ({ useAuthStore: (select: (state: object) => unknown) => select({ hostedPlan: env.plan, subscriptionStatus: env.status, user: env.userId ? { id: env.userId } : null }) }))
vi.mock('@/app/lib/billing-v2', () => ({
  fetchAuthenticatedAccountOffer: vi.fn(async () => ({ offer: { partnerBonus: env.userId === 'partner' ? { months: 3, partner: 'Example' } : undefined, friendMonths: env.userId === 'friend' ? 3 : undefined, offer: { monthlyEquivalentMinor: 300, currency: 'EUR' } } })),
}))

const show = (ui: React.ReactNode) => render(<NextIntlClientProvider locale="en" messages={en}>{ui}</NextIntlClientProvider>)
const opener = () => screen.getByRole('button', { name: 'Get more with Premium' })

beforeEach(() => {
  Object.assign(env, { android: false, ios: false, userId: 'hosted', status: 'active', plan: 'free' })
  localStorage.clear()
  usePremiumStore.setState({ feature: null, checkoutRequested: false })
})
afterEach(() => vi.clearAllMocks())

describe('Settings Premium card', () => {
  it('uses the existing subscription checkout from web Settings', () => {
    show(<SettingsPremiumCard />)
    const link = screen.getByRole('link', { name: /Upgrade to Premium/ })
    expect(link).toHaveAttribute('href', '/settings/subscription')
    expect(link).toHaveTextContent(en.Premium.benefits.collections)
    fireEvent.click(link)
    expect(usePremiumStore.getState().checkoutRequested).toBe(true)
  })

  it('expands locally on Android without links, price or checkout', () => {
    env.android = true
    show(<SettingsPremiumCard />)
    const label = screen.getByText('Upgrade to Premium')
    fireEvent.click(label)
    expect(screen.getByText(en.Premium.benefits.moreNotes)).toBeVisible()
    expect(screen.getByText(en.Premium.benefits.webCalendars)).toBeVisible()
    expect(screen.queryByRole('link')).toBeNull()
    expect(fetchAuthenticatedAccountOffer).not.toHaveBeenCalled()
    expect(usePremiumStore.getState().checkoutRequested).toBe(false)
    fireEvent.click(label)
    expect(label.closest('details')).not.toHaveAttribute('open')
  })

  it.each([{ plan: 'premium' }, { plan: null }, { status: 'billing_unavailable' }, { userId: 'self-hosted' }, { userId: '' }, { ios: true }])(
    'hides the offer for %j', state => {
      Object.assign(env, state)
      expect(show(<SettingsPremiumCard />).container).toBeEmptyDOMElement()
    },
  )
})

describe('Premium button', () => {
  it('explains Premium with the quoted price and requests the checkout', async () => {
    show(<PremiumButton />)
    fireEvent.click(opener())
    expect(await screen.findByText('€3 a month, billed yearly')).toBeInTheDocument()
    expect(screen.getAllByRole('listitem')).toHaveLength(5)
    expect(screen.getByText('Connect external calendars')).toBeInTheDocument()
    expect(screen.queryByText(/Thunderbird|Apple Calendar/)).toBeNull()
    const link = screen.getByRole('link', { name: 'Get Premium' })
    expect(link).toHaveAttribute('href', '/settings/subscription')
    fireEvent.click(link)
    expect(usePremiumStore.getState().checkoutRequested).toBe(true)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('names the months of a friend\'s code', async () => {
    env.userId = 'friend'
    render(<NextIntlClientProvider locale="en" messages={en}><PremiumButton /></NextIntlClientProvider>)
    fireEvent.click(opener())
    expect(await screen.findByText('3 months extra with your first year')).toBeVisible()
  })

  it('discards the open bonus when switching Free accounts', async () => {
    env.userId = 'partner'
    const ui = () => <NextIntlClientProvider locale="en" messages={en}><PremiumButton /></NextIntlClientProvider>
    const view = render(ui())
    const copy = "Get 3 months extra because you used Example's link."
    expect(screen.queryByText(copy)).toBeNull()
    fireEvent.click(opener())
    expect(await screen.findByText(copy)).toBeVisible()
    env.userId = 'second'
    view.rerender(ui())
    expect(screen.queryByText(copy)).toBeNull()
    expect(await screen.findByText('€3 a month, billed yearly')).toBeVisible()
    expect(screen.queryByText(copy)).toBeNull()
  })

  it('shrinks to the crown on "Don’t show again" and stays small', () => {
    const first = show(<PremiumButton />)
    fireEvent.click(opener())
    fireEvent.click(screen.getByRole('button', { name: 'Don’t show again' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(opener()).toHaveTextContent('')
    expect(opener()).toHaveFocus()
    first.unmount()
    show(<PremiumButton />)
    expect(opener()).toHaveTextContent('')
    fireEvent.click(opener())
    expect(screen.getByRole('link', { name: 'Get Premium' })).toBeInTheDocument()
  })

  it('closes on Escape and returns focus', () => {
    show(<PremiumButton />)
    fireEvent.click(opener())
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(opener()).toHaveFocus()
  })
})

describe('Premium dialog', () => {
  it('names the feature that was tried', async () => {
    show(<PremiumDialog />)
    expect(screen.queryByRole('dialog')).toBeNull()
    act(() => { expect(offerPremium('calendar')).toBe(true) })
    expect(screen.getByRole('dialog', { name: 'Add another calendar with Premium' })).toBeInTheDocument()
    expect(await screen.findByText('€3 a month, billed yearly')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Not now' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(usePremiumStore.getState().checkoutRequested).toBe(false)
  })

  it.each(['android', 'ios'] as const)('never links to payment in the %s store build', (build) => {
    env[build] = true
    expect(offerPremium('calendar')).toBe(false)
    expect(usePremiumStore.getState().feature).toBeNull()
    show(<PremiumButton />)
    expect(screen.queryByRole('button')).toBeNull()
  })
})
