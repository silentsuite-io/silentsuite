import { fireEvent, screen } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { markNewSignup, readGuide } from '@/app/lib/import-guide'
import { getAccountEpoch } from '@/app/lib/account-epoch'
import { ImportGuideEntry } from '../import-guide-entry'

const state = {
  user: { id: 'alice' }, hostedPlan: 'free', canWrite: () => true,
  accountFingerprint: 'owner', isInitialized: true,
  domainLoadState: { calendar: 'loaded', tasks: 'loaded', notes: 'loaded', contacts: 'loaded' },
  itemTypeMap: new Map<string,string>(),
}
vi.mock('@/app/stores/use-auth-store', () => ({ useAuthStore: Object.assign((select: (s: typeof state) => unknown) => select(state), { getState: () => state }) }))
vi.mock('@/app/stores/use-etebase-store', () => ({ useEtebaseStore: (select: (s: typeof state) => unknown) => select(state) }))
vi.mock('../first-calendar', () => ({ default: ({ close }: { close: () => void }) => <button onClick={close}>First calendar</button> }))
vi.mock('../import-guide', () => ({ ImportGuide: ({initial,onExit}: {initial:string;onExit:(status: string) => void}) =>
  <button onClick={() => onExit('pending')}>{initial}</button> }))
const page = <ImportGuideEntry>Calendar</ImportGuideEntry>
beforeEach(() => {
  localStorage.clear()
  state.domainLoadState.contacts = 'loaded'
  state.itemTypeMap.clear()
})
it('waits for the last domain and opens only once on signup', async () => {
  markNewSignup('alice', getAccountEpoch())
  state.domainLoadState.contacts = 'unknown'
  const first = renderWithIntl(page)
  expect(screen.getByText('Calendar')).toBeVisible()
  first.unmount()
  state.domainLoadState.contacts = 'loaded'
  renderWithIntl(page)
  fireEvent.click(await screen.findByText('First calendar'))
  expect(readGuide('owner')).toBe('closed')
  expect(screen.getByText('Calendar')).toBeVisible()
})
it('never prompts an existing or populated account', () => {
  const existing = renderWithIntl(page)
  expect(screen.getByText('Calendar')).toBeVisible()
  existing.unmount()
  markNewSignup('alice', getAccountEpoch())
  state.itemTypeMap.set('item','tasks')
  renderWithIntl(page)
  expect(screen.getByText('Calendar')).toBeVisible()
  expect(readGuide('owner')).toBeNull()
})
it('offers a manual entry to returning accounts', async () => {
  renderWithIntl(<ImportGuideEntry manual>Settings</ImportGuideEntry>)
  fireEvent.click(screen.getByText('Guide me through importing my data'))
  expect(await screen.findByText('source')).toBeVisible()
})
