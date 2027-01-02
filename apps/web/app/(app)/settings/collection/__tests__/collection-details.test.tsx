import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { takeImportTarget } from '@/app/lib/collection-link'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { CollectionDetailsPage } from '../collection-details'

vi.mock('@/app/lib/android-bundle', async original => ({ ...await original<object>(), isAndroidBundle: true }))
const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => router, usePathname: () => '/settings/collection/' }))
const request = vi.hoisted(() => vi.fn())
vi.mock('@/app/lib/android-settings-channel', async original => ({
  ...await original<object>(), connectAndroidSettings: () => ({ request, close: vi.fn() }),
}))
const entriesMock = vi.hoisted(() => ({ list: vi.fn(), versions: vi.fn(), restore: vi.fn() }))
vi.mock('@/app/lib/collection-entries', async original => ({
  ...await original<object>(), listCollectionEntries: entriesMock.list, listEntryVersions: entriesMock.versions, restoreEntryVersion: entriesMock.restore,
}))

const collection = (uid: string, name: string, accessLevel = 1) => ({ uid, accessLevel, getMeta: () => ({ name, color: '#112233', description: 'About' }) })
const live = { uid: 'e1', title: 'Dinner', changedAt: 2000, deleted: false, item: { etag: 'v2' } }
const gone = { uid: 'e2', title: '', changedAt: 1000, deleted: true, item: { etag: 'g2' } }
const card = (name: string) => `BEGIN:VCARD\r\nVERSION:4.0\r\nFN:${name}\r\nEND:VCARD\r\n`
const version = (etag: string, name: string, changedAt: number) => ({ etag, changedAt, content: card(name), meta: {} })

function open(hash: string, contacts = [collection('b1', 'Friends'), collection('b2', 'Work')]) {
  window.location.hash = hash
  useEtebaseStore.setState({ isInitialized: true, account: {} as never, collections: { calendar: [], tasks: [], contacts, notes: [], preferences: [] } as never })
  return renderWithIntl(<CollectionDetailsPage />)
}

beforeEach(() => {
  // jsdom has no modal dialogs.
  HTMLDialogElement.prototype.showModal = function () { this.open = true }
  HTMLDialogElement.prototype.close = function () { this.open = false }
  vi.stubGlobal('scrollTo', vi.fn())
  vi.stubEnv('__NEXT_TRAILING_SLASH', 'true')
  entriesMock.list.mockReset().mockImplementation(async (_type, _collection, onPage) => onPage([live, gone]))
  entriesMock.versions.mockReset().mockResolvedValue([version('v2', 'Dinner', 2000), version('v1', 'Lunch', 1000)])
  entriesMock.restore.mockReset().mockResolvedValue('restored')
  router.push.mockReset(); router.replace.mockReset()
  useAuthStore.setState({ hostedPlan: null, canWrite: () => true } as never)
})
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); window.location.hash = '' })

it('sends only the edited description after another device renames the open collection', async () => {
  const updateCollectionMeta = vi.fn(async () => true)
  useEtebaseStore.setState({ updateCollectionMeta })
  open('#contacts/b1')
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
  fireEvent.change(screen.getByRole('textbox', { name: 'Description' }), { target: { value: 'New' } })
  act(() => useEtebaseStore.setState(state => ({
    collections: { ...state.collections, contacts: [collection('b1', 'Renamed')] as never },
  })))
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Name' })).toBeNull())
  expect(updateCollectionMeta).toHaveBeenCalledWith('contacts', 'b1', { description: 'New' })
})

it('edits, shares, imports into and deletes the exact collection', async () => {
  const updateCollectionMeta = vi.fn(async () => true)
  const deleteCollection = vi.fn(async () => true)
  useEtebaseStore.setState({ updateCollectionMeta, deleteCollection })
  open('#contacts/b1')
  expect(screen.getByText('Friends')).toBeInTheDocument()
  expect(screen.getByRole('link', { name: 'Sharing' })).toHaveAttribute('href', '/settings/sharing/#collection=b1')
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
  fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), { target: { value: ' Family ' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Name' })).toBeNull())
  expect(updateCollectionMeta).toHaveBeenCalledWith('contacts', 'b1', { name: 'Family' })
  fireEvent.click(screen.getByRole('button', { name: 'Import' }))
  expect(router.push).toHaveBeenCalledWith('/settings/android/#transfers')
  expect(takeImportTarget()).toEqual({ type: 'contacts', uid: 'b1', name: 'Friends' })
  expect(takeImportTarget()).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Delete address book' }))
  expect(deleteCollection).not.toHaveBeenCalled()
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }))
  await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/contacts/'))
  expect(deleteCollection.mock.calls[0]).toEqual(['contacts', 'b1', expect.anything()])
})

it('shows a read-only collection without anything that changes it', async () => {
  open('#contacts/b1', [collection('b1', 'Friends', 0), collection('b2', 'Work')])
  expect(await screen.findByText('Dinner')).toBeInTheDocument()
  expect(screen.getByText('Read only')).toBeInTheDocument()
  for (const name of ['Edit', 'Import', 'Delete address book']) expect(screen.queryByRole('button', { name })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: /Dinner/ }))
  await screen.findByRole('button', { name: 'Version' })
  fireEvent.click(screen.getByRole('button', { name: 'Version' }))
  fireEvent.click(within(screen.getByRole('dialog', { name: 'Version' })).getAllByRole('button')[2]!)
  expect(await screen.findByText('Lunch')).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Restore' })).toBeNull()
})

it('restores an earlier version only after asking', async () => {
  open('#contacts/b1')
  expect(await screen.findByText(/^Changed Jan 1, 1970/)).toBeInTheDocument()
  fireEvent.click(await screen.findByRole('button', { name: /Dinner/ }))
  await screen.findByRole('button', { name: 'Version' })
  // The version shown first is the current one.
  expect(screen.queryByRole('button', { name: 'Restore' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Version' }))
  fireEvent.click(within(screen.getByRole('dialog', { name: 'Version' })).getAllByRole('button')[2]!)
  fireEvent.click(await screen.findByRole('button', { name: 'Restore' }))
  expect(entriesMock.restore).not.toHaveBeenCalled()
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Restore' }))
  expect(await screen.findByText('Restored.')).toBeInTheDocument()
  expect(entriesMock.restore).toHaveBeenCalledWith('contacts', 'b1', live, expect.objectContaining({ etag: 'v1' }))
  // The list reloads in an effect, which can run after the message shows.
  await waitFor(() => expect(entriesMock.list).toHaveBeenCalledTimes(2))
})

it('asks which address book, then names web deletions from the version before', async () => {
  const view = open('#contacts/deleted')
  expect(screen.getAllByRole('link').map(link => link.getAttribute('href'))).toEqual(['/settings/collection/#contacts/b1/deleted', '/settings/collection/#contacts/b2/deleted'])
  view.unmount()
  entriesMock.versions.mockResolvedValue([version('g1', 'Lost friend', 500)])
  open('#contacts/deleted', [collection('b1', 'Friends')])
  expect(await screen.findByText(/^Deleted Jan 1, 1970/)).toBeInTheDocument()
  fireEvent.click(await screen.findByRole('button', { name: /Lost friend/ }))
  expect(await screen.findByRole('button', { name: 'Restore' })).toBeInTheDocument()
  expect(screen.queryByText('Dinner')).toBeNull()
})

it('says when the collection is gone and offers a retry after a failed read', async () => {
  entriesMock.list.mockRejectedValueOnce(new Error('offline'))
  open('#contacts/b1')
  fireEvent.click(await screen.findByRole('button', { name: 'Retry' }))
  expect(await screen.findByText('Dinner')).toBeInTheDocument()
  act(() => { useEtebaseStore.setState({ collections: { calendar: [], tasks: [], contacts: [], notes: [], preferences: [] } as never }) })
  expect(screen.getByText('This collection is no longer available.')).toBeInTheDocument()
})

it('lets Android write to the guests of an event as it last synced', async () => {
  const event = (extra = '') => `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:e1\r\nDTSTART:20270101T100000Z\r\nDTEND:20270101T110000Z\r\nSUMMARY:Dinner\r\nATTENDEE:mailto:guest@example.com\r\n${extra}END:VEVENT\r\nEND:VCALENDAR\r\n`
  entriesMock.versions.mockResolvedValue([{ etag: 'v2', changedAt: 2000, content: event(), meta: {} }])
  request.mockReset().mockResolvedValueOnce(null).mockRejectedValueOnce(new Error())
  window.location.hash = '#calendar/c1'
  useEtebaseStore.setState({ isInitialized: true, account: {} as never, collections: { calendar: [collection('c1', 'Family')], tasks: [], contacts: [], notes: [], preferences: [] } as never })
  renderWithIntl(<CollectionDetailsPage />)
  fireEvent.click(await screen.findByRole('button', { name: /Dinner/ }))
  fireEvent.click(await screen.findByRole('button', { name: 'Email guests' }))
  expect(request).toHaveBeenCalledWith({ operation: 'emailEventGuests', args: { uid: 'c1', item: 'e1' } })
  expect(screen.queryByRole('alert')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Email guests' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('No email opened')
})
