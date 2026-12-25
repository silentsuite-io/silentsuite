import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithIntl as render } from '@/src/__tests__/render-with-intl'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FreePlanDetails, FreePlanSync } from '../free-plan'
import { getAccountEpoch } from '@/app/lib/account-epoch'
import { ETEBASE_SERVER_URL } from '@/app/lib/config'
import { collectionPaused, parseFreeUsage, useFreeSelection } from '@/app/lib/hosted-plan'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useSyncStore } from '@/app/stores/use-sync-store'

const usage = {
  revision: 1, plan: 'free', storagePercent: 32, ownedCollections: ['a', 'b'],
  incomingCollections: ['c'], editableCollections: ['a', 'c'],
}

function setup() {
  useSyncStore.setState({ isOnline: true })
  useAuthStore.setState({ hostedPlan: 'free' })
  useEtebaseStore.setState({
    account: { authToken: 'sample', serverUrl: ETEBASE_SERVER_URL },
    collections: { calendar: [], tasks: ['a', 'b'].map(uid => ({ uid, accessLevel: 1, meta: { name: uid } })), contacts: [], preferences: [], notes: [] },
  })
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  useAuthStore.setState({ hostedPlan: null })
  useEtebaseStore.setState(useEtebaseStore.getInitialState())
  useFreeSelection.setState(useFreeSelection.getInitialState())
})

describe('Hosted Free', () => {
  it('only accepts complete Free usage, scoped to this account', () => {
    expect(parseFreeUsage({ ...usage, storagePercent: 101 })).toBeNull()
    expect(parseFreeUsage({ ...usage, plan: 'legacy' })).toBeNull()
    useFreeSelection.setState({ epoch: getAccountEpoch() - 1, usage })
    expect(collectionPaused('b')).toBe(false)
  })

  it('does not request usage on the legacy contract', () => {
    setup()
    useAuthStore.setState({ hostedPlan: null })
    vi.stubGlobal('fetch', vi.fn())
    render(<FreePlanSync />)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('sends only the chosen UID, confirms the new choice and keeps it when connectivity fails', async () => {
    setup()
    const requests = vi.fn()
      .mockResolvedValueOnce(Response.json(usage))
      .mockResolvedValueOnce(Response.json(usage))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(Response.json(usage))
      .mockResolvedValueOnce(Response.json({ ...usage, revision: 2, editableCollections: ['b', 'c'] }))
      .mockRejectedValueOnce(new Error('offline'))
    vi.stubGlobal('fetch', requests)
    render(<FreePlanDetails />)
    const list = await screen.findByRole('combobox', { name: /task list/i })
    expect(collectionPaused('b')).toBe(true)
    fireEvent.change(list, { target: { value: 'b' } })
    await waitFor(() => expect(list).toHaveValue('b'))
    expect(requests.mock.calls[2][1]).toMatchObject({
      method: 'POST', credentials: 'omit', redirect: 'error', body: JSON.stringify({ editableCollection: 'b', revision: 1 }),
    })
    expect(collectionPaused('a')).toBe(true)
    fireEvent.change(list, { target: { value: 'a' } })
    expect(await screen.findByRole('alert')).toHaveTextContent('Check your connection')
    expect(list).toHaveValue('b')
  })

  it('refreshes the choices on a stale revision without resubmitting', async () => {
    setup()
    const requests = vi.fn()
      .mockResolvedValueOnce(Response.json(usage))
      .mockResolvedValueOnce(Response.json(usage))
      .mockResolvedValueOnce(new Response(null, { status: 409 }))
      .mockResolvedValueOnce(Response.json(usage))
      .mockResolvedValueOnce(Response.json({ ...usage, revision: 3 }))
    vi.stubGlobal('fetch', requests)
    render(<FreePlanDetails />)
    const list = await screen.findByRole('combobox', { name: /task list/i })
    fireEvent.change(list, { target: { value: 'b' } })
    await screen.findByRole('alert')
    expect(useFreeSelection.getState().usage?.revision).toBe(3)
    expect(requests.mock.calls.filter(call => call[1].method === 'POST')).toHaveLength(1)
    expect(list).toHaveValue('a')
  })

  it('refuses another owned list, incoming share and outgoing invitation before any SDK dispatch', async () => {
    setup()
    useFreeSelection.setState({ epoch: getAccountEpoch(), usage })
    const store = useEtebaseStore.getState()
    await expect(store.createCollection('tasks', 'Another')).resolves.toBeNull()
    await expect(store.acceptInvitation({} as never, 'sample')).resolves.toBe(false)
    await expect(store.prepareCollectionInvite('tasks', 'a', 'recipient', 0)).resolves.toBeNull()
  })
})
