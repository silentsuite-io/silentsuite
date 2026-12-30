import { act, cleanup, fireEvent, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { AuthProvider } from '@/app/providers/auth-provider'
import { LoadedPage } from '../android-add-intent'
import { MobileAddButton } from '../MobileAddButton'

const app = vi.hoisted(() => ({
  path: '/login/', account: 'qa@example.invalid', replace: vi.fn(),
  restore: vi.fn(), subscription: vi.fn(), add: vi.fn(),
}))
vi.mock('next/navigation', () => ({ usePathname: () => app.path, useRouter: () => ({ replace: app.replace }) }))
vi.mock('@/app/lib/android-bundle', async importOriginal => ({
  ...await importOriginal<typeof import('@/app/lib/android-bundle')>(),
  isAndroidBundle: true, androidBoundAccount: () => app.account,
  checkAndroidSession: (email: string, bound: string) => email === bound ? 'allowed' : 'mismatch',
}))
vi.mock('@/app/stores/use-auth-store', async () => {
  const { create } = await import('zustand')
  return { watchSignedOutElsewhere: () => () => {}, useAuthStore: create(() => ({
    isAuthenticated: false, user: null, restoreSession: app.restore, fetchSubscription: app.subscription,
    isDegraded: () => false, canWrite: () => true,
  })) }
})
import { useAuthStore } from '@/app/stores/use-auth-store'

afterEach(() => {
  cleanup()
  useAuthStore.setState({ isAuthenticated: false, user: null })
  useAuthStore.setState({ isDegraded: () => false })
  app.path = '/login/'
  app.account = 'qa@example.invalid'
  vi.clearAllMocks()
})

it.each(['same', 'changed', 'logout', 'dialog', 'manual'])('keeps the first add behind both checks and the loaded page (%s)', async mode => {
  let restore!: () => void
  let subscribe!: () => void
  app.restore.mockReturnValue(new Promise<void>(resolve => { restore = resolve }))
  app.subscription.mockReturnValue(new Promise<void>(resolve => { subscribe = resolve }))
  const tree = (loaded: boolean) => <AuthProvider>
    <LoadedPage.Provider value={loaded ? '/tasks/' : null}>
      <MobileAddButton label="Real editor" onClick={app.add} />
    </LoadedPage.Provider>
  </AuthProvider>
  const view = renderWithIntl(tree(false))
  expect(screen.getByRole('status')).toHaveTextContent('Decrypting your workspace')
  expect(document.querySelector('[data-opening]')?.children).toHaveLength(4)
  fireEvent.click(screen.getByRole('button', { name: 'User menu' }))
  fireEvent.click(screen.getByText('Tasks'))
  fireEvent.click(screen.getByRole('button', { name: 'New task' }))
  expect(app.add).not.toHaveBeenCalled()
  await act(async () => {
    useAuthStore.setState({ isAuthenticated: true, user: { id: 'one', email: app.account, planId: 'standard', isAdmin: false, onboardedAt: null } })
    restore()
  })
  expect(app.replace).toHaveBeenCalledWith('/tasks/')
  expect(screen.queryByLabelText('Real editor')).toBeNull()
  app.path = '/tasks/'
  await act(async () => subscribe())
  expect(screen.queryByRole('status')).toBeNull()
  expect(app.add).not.toHaveBeenCalled()
  if (mode === 'manual') fireEvent.click(screen.getByLabelText('Real editor'))
  if (mode === 'changed') app.account = 'other@example.invalid'
  if (mode === 'logout') act(() => useAuthStore.setState({ isAuthenticated: false, user: null }))
  if (mode === 'dialog') {
    const modal = document.createElement('div')
    modal.setAttribute('role', 'dialog')
    document.body.append(modal)
    view.rerender(tree(true))
    expect(app.add).not.toHaveBeenCalled()
    await act(async () => modal.remove())
  }
  view.rerender(tree(true))
  view.rerender(tree(true))
  expect(app.add).toHaveBeenCalledTimes(mode === 'same' || mode === 'dialog' || mode === 'manual' ? 1 : 0)
})

it('keeps the selected destination through native adoption after an empty restore', async () => {
  let finish!: () => void
  app.restore.mockReturnValue(new Promise<void>(resolve => { finish = resolve }))
  renderWithIntl(<AuthProvider>Sign in</AuthProvider>)
  fireEvent.click(screen.getByRole('button', { name: 'User menu' }))
  fireEvent.click(screen.getByText('Contacts'))
  await act(async () => finish())
  expect(app.replace).toHaveBeenCalledWith('/login/?returnTo=%2Fcontacts%2F')
  expect(app.subscription).not.toHaveBeenCalled()
})

it('keeps offline admission until a retry confirms identity and plan together', async () => {
  app.path = '/calendar/'
  app.restore.mockImplementationOnce(async () => {
    useAuthStore.setState({
      isAuthenticated: true, isDegraded: () => true,
      user: { id: 'one', email: '', planId: 'unknown', isAdmin: false, onboardedAt: null },
    })
  })
  renderWithIntl(<AuthProvider>Offline workspace</AuthProvider>)
  expect(await screen.findByText('Offline workspace')).toBeInTheDocument()
  expect(app.subscription).not.toHaveBeenCalled()
})
