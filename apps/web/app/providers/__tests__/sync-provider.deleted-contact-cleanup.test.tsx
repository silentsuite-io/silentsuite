import { act, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { getAccountEpoch } from '@/app/lib/account-epoch'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useSyncStore } from '@/app/stores/use-sync-store'
import { SyncProvider } from '../sync-provider'

const cleanUp = vi.hoisted(() => vi.fn(async () => {}))
const rollout = vi.hoisted(() => ({ enabled: false }))
vi.mock('@/app/lib/deleted-contact-cleanup', () => ({
  cleanUpDeletedContacts: cleanUp,
  get AUTOMATIC_CONTACT_CLEANUP() { return rollout.enabled },
}))
vi.mock('@/app/stores/connected-calendars', () => ({ refreshConnectedCalendars: vi.fn() }))
vi.mock('@/app/stores/use-preferences-sync-store', () => ({
  usePreferencesSyncStore: { getState: () => ({ initialize: async () => {}, loadFromRemote: async () => {}, status: 'loaded' }) },
}))
vi.mock('@/app/stores/use-label-suggestions-store', () => ({
  useLabelSuggestionsStore: { getState: () => ({ initialize: async () => {}, seedFromVisibleItems: vi.fn() }) },
}))

let onSuccessfulPoll: (() => void) | undefined
let unmount: (() => void) | undefined
let duringStartup: () => void

/** Starts the provider with an engine whose first poll ended as `status`; no engine when null. */
function start(status: 'synced' | 'error' | null) {
  const engine = status && {
    getStatus: () => status, onChange: () => () => {}, onStatusChange: () => () => {}, options: { pollIntervalMs: 30_000 }, stop: () => {},
  }
  useEtebaseStore.setState({
    account: {}, accountFingerprint: 'test', isInitialized: true, syncEngine: null,
    initialize: async (options?: { onSuccessfulPoll?: () => void }) => {
      onSuccessfulPoll = options?.onSuccessfulPoll
      duringStartup()
      useEtebaseStore.setState({ syncEngine: engine } as never)
    },
    reconcileCollections: async () => {},
  } as never)
  useSyncStore.setState({ replayOfflineQueue: async () => 0, simulateSyncCycle: vi.fn(() => true), isOnline: true } as never)
  unmount = render(<SyncProvider><div /></SyncProvider>).unmount
}
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)) })

beforeEach(() => {
  rollout.enabled = true
  cleanUp.mockClear()
  onSuccessfulPoll = undefined
  duringStartup = () => {}
})
afterEach(() => {
  unmount?.()
  useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
  useSyncStore.setState(useSyncStore.getInitialState(), true)
})

it('does not request cleanup on startup or poll while automatic cleanup is off', async () => {
  rollout.enabled = false
  start('synced')
  await settle()
  expect(onSuccessfulPoll).toBeTypeOf('function')
  act(() => onSuccessfulPoll!())
  expect(cleanUp).not.toHaveBeenCalled()
})

it('starts the deleted-contact cleanup after a successful startup, without waiting for a poll', async () => {
  start('synced')
  await waitFor(() => expect(cleanUp).toHaveBeenCalledExactlyOnceWith(getAccountEpoch()))
})

it('offers it again at each successful poll, but not once the provider is gone', async () => {
  start('synced')
  await waitFor(() => expect(cleanUp).toHaveBeenCalledOnce())
  act(() => onSuccessfulPoll!())
  expect(cleanUp).toHaveBeenCalledTimes(2)
  unmount!()
  act(() => onSuccessfulPoll!())
  expect(cleanUp).toHaveBeenCalledTimes(2)
})

it.each([['the first poll fails', 'error'], ['no engine starts', null]] as const)('does not start it when %s', async (_label, status) => {
  start(status)
  await settle()
  expect(onSuccessfulPoll).toBeTypeOf('function')
  expect(cleanUp).not.toHaveBeenCalled()
})

it('starts it at the first poll that succeeds after a failed startup, never during startup', async () => {
  duringStartup = () => onSuccessfulPoll!()
  start('error')
  await settle()
  expect(cleanUp).not.toHaveBeenCalled()
  act(() => onSuccessfulPoll!())
  expect(cleanUp).toHaveBeenCalledOnce()
})
