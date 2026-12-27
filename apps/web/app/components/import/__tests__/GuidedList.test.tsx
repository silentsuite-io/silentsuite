import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, screen } from '@testing-library/react'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { useFreeSelection } from '@/app/lib/hosted-plan'
import { getAccountEpoch } from '@/app/lib/account-epoch'
import { GuidedList } from '../GuidedList'

const auth = vi.hoisted(() => ({
  user: { id: 'alice' }, hostedPlan: 'free' as string | null, canWrite: () => true,
}))
vi.mock('@/app/stores/use-auth-store', () => ({
  useAuthStore: Object.assign((select: (s: typeof auth) => unknown) => select(auth), { getState: () => auth }),
}))
vi.mock('@/app/lib/self-hosted', () => ({ isSelfHosted: false }))

const lists = [
  { id: 'shared', name: 'Shared', accessLevel: 2 },
  { id: 'paused', name: 'Paused', accessLevel: 1 },
  { id: 'mine', name: 'Mine', accessLevel: 1 },
  { id: 'readonly', name: 'Read only', accessLevel: 0 },
]
const usage = {
  revision: 1, storagePercent: 10, ownedCollections: ['mine', 'paused', 'readonly'],
  incomingCollections: ['shared'], editableCollections: ['shared', 'mine', 'readonly'],
}

function show() {
  let check = () => false
  renderWithIntl(<GuidedList lists={lists} readLists={() => lists}>
    {destination => {
      check = destination.current
      return destination.selector
    }}
  </GuidedList>)
  return () => check()
}

describe('guided import destination', () => {
  beforeEach(() => {
    Object.assign(auth, { subscriptionStatus: 'active', legacyPlanConfirmed: false })
    auth.hostedPlan = 'free'
    auth.user.id = 'alice'
    useFreeSelection.setState({ epoch: getAccountEpoch(), usage })
  })

  it('only offers the editable owned list and rechecks pauses before commit', () => {
    const current = show()
    expect(screen.getByText('Mine')).toBeTruthy()
    expect(screen.queryByText('Shared')).toBeNull()
    expect(screen.queryByText('Paused')).toBeNull()
    expect(current()).toBe(true)
    act(() => useFreeSelection.setState({ usage: { ...usage, editableCollections: ['shared'] } }))
    expect(current()).toBe(false)
  })

  it('accepts a confirmed active legacy account without a plan field', () => {
    Object.assign(auth, { hostedPlan: null, legacyPlanConfirmed: true })
    useFreeSelection.setState({ usage: null })
    expect(show()()).toBe(true)
  })

  it('waits for a known hosted plan', () => {
    auth.hostedPlan = null
    show()
    expect(screen.getByRole('status')).toBeTruthy()
  })

  it('rejects a failed refresh even if the cached plan is Free', () => {
    Object.assign(auth, { subscriptionStatus: 'billing_unavailable' })
    show()
    expect(screen.getByRole('status')).toBeTruthy()
  })

  it('rejects stale Free usage', () => {
    useFreeSelection.setState({ epoch: -1 })
    show()
    expect(screen.getByRole('status')).toBeTruthy()
  })

  it('requires fresh confirmation after a change of plan', () => {
    const current = show()
    auth.hostedPlan = 'premium'
    expect(current()).toBe(false)
  })

  it.each(['premium', 'self-hosted'])('excludes shared lists for %s', plan => {
    useFreeSelection.setState({ usage: null })
    if (plan === 'premium') auth.hostedPlan = plan
    else { auth.user.id = plan; auth.hostedPlan = null }
    const current = show()
    expect(screen.queryByText('Shared')).toBeNull()
    expect(screen.getAllByRole('option')).toHaveLength(2)
    expect(current()).toBe(true)
    auth.user.id = 'bob'
    expect(current()).toBe(false)
  })
})
