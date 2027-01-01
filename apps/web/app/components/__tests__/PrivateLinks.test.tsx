import { useState } from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { useAndroidOverlayBack } from '@/app/lib/use-android-overlay-back'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useExperimentalStore } from '@/app/stores/use-experimental-store'
import { useContactListStore } from '@/app/stores/use-contact-list-store'
import { useNotebookStore } from '@/app/stores/use-notebook-store'
import * as links from '@/app/stores/use-note-contact-link-store'
import { PrivateLinks } from '../PrivateLinks'

const push = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }))
vi.mock('next-intl', () => ({ useLocale: () => 'en', useTranslations: () => (key: string) => key }))
vi.mock('@/app/lib/android-bundle', () => ({ isAndroidBundle: true }))

function Editor({ kind }: { kind: 'calendar' | 'tasks' }) {
  const [open, setOpen] = useState(true)
  const close = () => setOpen(false)
  useAndroidOverlayBack(open, close)
  return open && <PrivateLinks kind={kind} id="source" collection="list" beforeOpen={close} />
}

it('explains unreadable changes in the picker and keeps retry available', async () => {
  const history = window.history.state
  useExperimentalStore.setState({ hydrated: true, privateLinksAccounts: ['account'] })
  useEtebaseStore.setState({
    accountFingerprint: 'account', itemCollectionMap: new Map([['source', 'list']]),
    itemTypeMap: new Map([['source', 'tasks']]),
  })
  const store = links.useNoteContactLinkStore
  const previous = store.getState()
  const refresh = vi.fn(async () => store.setState({ unreadableChanges: false, status: 'ready' }))
  store.setState({ status: 'error', unreadableChanges: true, refresh })
  const view = render(<PrivateLinks kind="tasks" id="source" collection="list" />)
  try {
    fireEvent.click(screen.getByText('link'))
    expect(screen.getByRole('alert').textContent).toBe('unreadableChanges')
    fireEvent.click(screen.getByText('reloadLinks'))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(refresh).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByRole('button', { name: 'done' }))
    await waitFor(() => expect(window.history.state).toEqual(history))
  } finally {
    view.unmount()
    store.setState(previous, true)
  }
})

it.each([['calendar', 'contacts'], ['tasks', 'notes']] as const)(
  'rewinds the Android %s editor before navigating to %s', async (kind, destination) => {
    window.history.replaceState({ page: kind }, '')
    push.mockReset()
    useExperimentalStore.setState({ hydrated: true, privateLinksAccounts: ['account'] })
    useEtebaseStore.setState({
      accountFingerprint: 'account', itemCollectionMap: new Map([['source', 'list']]),
      itemTypeMap: new Map([['source', kind]]),
    })
    const list = { id: 'target', name: 'Personal', visible: true, color: '#000000' }
    useContactListStore.setState({ lists: [list] })
    useNotebookStore.setState({ lists: [list] })
    vi.spyOn(links, 'privateLinkTimeline').mockReturnValue([{
      kind: destination, title: 'Linked item', date: new Date(), ref: { collectionUid: 'target', itemUid: 'item' },
    }])
    render(<Editor kind={kind} />)
    await waitFor(() => expect(window.history.state.silentsuiteAndroidOverlays).toHaveLength(1))
    fireEvent.click(screen.getByText('Linked item'))
    expect(push).not.toHaveBeenCalled()
    await waitFor(() => expect(push).toHaveBeenCalledExactlyOnceWith('/' + destination))
    expect(window.history.state).toEqual({ page: kind })
  },
)
