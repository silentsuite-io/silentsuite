import { act, fireEvent, screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { useCollectionMenu } from '../collection-menu'
import { AndroidDrawer } from '../android-drawer'
import * as syncStatus from '../android-sync-status'
import { systemTone, worseTone } from '../android-sync-status'
import { BottomNav } from '../bottom-nav'
import { AndroidDomainRoute } from '../android-home-policy'
import { publishAndroidPresentation } from '@/app/lib/android-presentation'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'

const nav = vi.hoisted(() => ({ pathname: '/calendar', android: false, replace: vi.fn(), fingerprint: 'nav-account' as string | null }))

vi.mock('@/app/stores/use-etebase-store', () => ({
  useEtebaseStore: (selector: (state: { accountFingerprint: string | null }) => unknown) => selector({ accountFingerprint: nav.fingerprint }),
}))

vi.mock('next/navigation', () => ({ usePathname: () => nav.pathname, useRouter: () => ({ replace: nav.replace }) }))
vi.mock('@/app/lib/android-bundle', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/app/lib/android-bundle')>(),
  get isAndroidBundle() { return nav.android },
}))

// Real en.json messages are used on purpose so a missing `Navigation.notes`
// key (or any other tab label) fails here instead of rendering a raw key.
const drawer = <AndroidDrawer close={vi.fn()} signOut={vi.fn()} />

function renderNav(pathname: string) {
  nav.pathname = pathname
  renderWithIntl(nav.android ? drawer : <BottomNav />)
  return screen.getByRole('navigation', { name: 'Mobile navigation' })
}

describe('BottomNav', () => {
  beforeEach(() => {
    nav.fingerprint = 'nav-account'
    localStorage.clear()
    nav.pathname = '/calendar'
    nav.android = false
  })

  it('exposes Notes as a top-level tab, in the same order as the desktop sidebar', () => {
    const mobileNav = renderNav('/calendar')
    const links = within(mobileNav).getAllByRole('link')

    expect(links.map((link) => link.textContent)).toEqual(['Calendar', 'Tasks', 'Notes', 'Contacts', 'Settings'])
    expect(links.map((link) => link.getAttribute('href'))).toEqual(['/calendar', '/tasks', '/notes', '/contacts', '/settings'])

    const notes = within(mobileNav).getByRole('link', { name: 'Notes' })
    expect(notes).toHaveAttribute('href', '/notes')
    // Exactly one Notes tab: guards against a duplicate entry being added later.
    expect(within(mobileNav).getAllByRole('link', { name: 'Notes' })).toHaveLength(1)
  })

  it('shows Notes for a signed-in account where the old Notes choice was off', () => {
    localStorage.setItem('silentsuite-experimental-v1', '[]')
    const mobileNav = renderNav('/calendar')
    expect(within(mobileNav).getByRole('link', { name: 'Notes' })).toHaveAttribute('href', '/notes')
  })

  it('hides Notes before the account is known without removing other navigation', () => {
    nav.fingerprint = null
    const mobileNav = renderNav('/calendar')
    expect(within(mobileNav).getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual(['/calendar', '/tasks', '/contacts', '/settings'])
  })

  it('marks Notes as the current page on /notes and nested notes routes only', () => {
    const mobileNav = renderNav('/notes')
    const notes = within(mobileNav).getByRole('link', { name: 'Notes' })
    expect(notes).toHaveAttribute('aria-current', 'page')

    const current = within(mobileNav).getAllByRole('link').filter((link) => link.getAttribute('aria-current') === 'page')
    expect(current).toEqual([notes])
  })

  it('keeps Notes active on nested notes routes and inactive elsewhere', () => {
    const nested = renderNav('/notes/some-note-id')
    expect(within(nested).getByRole('link', { name: 'Notes' })).toHaveAttribute('aria-current', 'page')
    expect(within(nested).getByRole('link', { name: 'Calendar' })).not.toHaveAttribute('aria-current')
  })

  it('is not active on other pages', () => {
    const mobileNav = renderNav('/tasks')
    expect(within(mobileNav).getByRole('link', { name: 'Notes' })).not.toHaveAttribute('aria-current')
    expect(within(mobileNav).getByRole('link', { name: 'Tasks' })).toHaveAttribute('aria-current', 'page')
  })

  it('keeps the mobile-only, fixed-bottom layout contract that the app layout relies on', () => {
    // jsdom does not evaluate media queries, so assert the Tailwind classes the
    // (app)/layout.tsx `pb-20 md:pb-4` main padding is paired with.
    const mobileNav = renderNav('/notes')
    expect(mobileNav).not.toHaveClass('border-t')
    expect(mobileNav).toHaveClass('fixed', 'bottom-0', 'md:hidden', 'bottom-nav-safe')
  })

  it('publishes the height it takes for the toast stack, and follows it', () => {
    const height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(96)
    let resized = () => {}
    const observed: ResizeObserverOptions[] = []
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: () => void) { resized = callback }
      observe(_target: Element, options: ResizeObserverOptions) { observed.push(options) }
      disconnect() {}
    })
    onTestFinished(() => { height.mockRestore(); vi.unstubAllGlobals() })
    const published = () => document.documentElement.style.getPropertyValue('--bottom-nav-height')

    const { unmount } = renderWithIntl(<BottomNav />)
    expect(published()).toBe('96px')
    // The safe-area padding counts too.
    expect(observed).toEqual([{ box: 'border-box' }])

    height.mockReturnValue(0) // md and up: display none
    resized()
    expect(published()).toBe('0px')

    unmount()
    expect(published()).toBe('')
  })

  it('shows four Android drawer destinations and Settings with Notes pointing to its experimental control', () => {
    nav.android = true
    vi.stubEnv('__NEXT_TRAILING_SLASH', 'true')
    onTestFinished(() => { vi.unstubAllEnvs() })
    const mobileNav = renderNav('/contacts/')
    expect(within(mobileNav).getAllByRole('link').map((link) => link.getAttribute('href')))
      .toEqual(['/calendar/', '/tasks/', '/contacts/', '/settings/android/#notes', '/settings/'])
    expect(within(mobileNav).getByRole('link', { name: 'Contacts' })).toHaveAttribute('aria-current', 'page')
    expect(mobileNav.closest('dialog')).toBeVisible()
  })

  it('dismisses the drawer on a left swipe but allows vertical scrolling', () => {
    nav.android = true
    const close = vi.fn()
    renderWithIntl(<AndroidDrawer close={close} signOut={vi.fn()} />)
    const dialog = screen.getByRole('dialog')
    function swipe(x: number, y: number) {
      fireEvent.touchStart(dialog, { touches: [{ clientX: 200, clientY: 300 }] })
      fireEvent.touchEnd(dialog, { changedTouches: [{ clientX: x, clientY: y }] })
    }
    swipe(130, 120)
    swipe(285, 300)
    expect(close).not.toHaveBeenCalled()
    swipe(70, 315)
    expect(close).toHaveBeenCalledOnce()
  })

  it.each([false, true])('only signs out after a live drawer exits (unmounted: %s)', async (unmounted) => {
    nav.android = true
    const calls: string[] = []
    const view = renderWithIntl(<AndroidDrawer close={() => calls.push('close')} signOut={() => calls.push('sign out')} />)
    const dialog = screen.getByRole('dialog')
    let finish!: () => void
    const finished = new Promise<void>(resolve => { finish = resolve })
    Object.defineProperty(dialog, 'getAnimations', { value: () => [{ transitionProperty: 'transform', finished }] })
    const button = screen.getByRole('button', { name: 'Sign out' })
    fireEvent.click(button)
    fireEvent.click(button)
    expect(calls).toEqual([])
    if (unmounted) view.unmount()
    await act(async () => { finish(); await finished })
    expect(calls).toEqual(unmounted ? [] : ['close', 'sign out'])
  })

  it('rewinds the Android drawer before opening the current collection panel', async () => {
    nav.android = true
    const calls: string[] = []
    function Calendar() {
      useCollectionMenu('calendar', () => calls.push('panel'))
      return null
    }
    const back = vi.spyOn(window.history, 'back').mockImplementation(() => {})
    onTestFinished(() => { back.mockRestore() })
    renderWithIntl(<><Calendar /><AndroidDrawer close={() => calls.push('close')} signOut={vi.fn()} /></>)
    await act(async () => {})
    fireEvent.click(screen.getByRole('button', { name: 'Manage calendars' }))
    expect(back).toHaveBeenCalledOnce()
    expect(calls).toEqual([])
    fireEvent.popState(window, { state: {} })
    expect(calls).toEqual(['close', 'panel'])
  })

  it('keeps task lists available until Android can take over Tasks', () => {
    nav.android = true
    nav.pathname = '/tasks/'
    const status = vi.spyOn(syncStatus, 'useNavigationStatus').mockReturnValue({
      tasks: { mode: 'androidOnly', label: 'PERMISSION_NEEDED' },
      calendar: { mode: 'webOnly' }, contacts: { mode: 'webOnly' },
    })
    onTestFinished(() => { status.mockRestore() })
    function Tasks() {
      useCollectionMenu('tasks', vi.fn())
      return null
    }
    publishAndroidPresentation({ calendar: true, tasks: true, contacts: true })
    renderWithIntl(<>{drawer}<AndroidDomainRoute><Tasks /></AndroidDomainRoute></>)
    expect(screen.getByRole('button', { name: 'Manage task lists' })).toBeVisible()
    act(() => publishAndroidPresentation({ calendar: true, tasks: false, contacts: true }))
    expect(screen.queryByRole('button', { name: 'Manage task lists' })).toBeNull()
  })

  it('keeps system tabs without mounting their web data or redirecting', () => {
    nav.android = true
    nav.pathname = '/calendar/'
    vi.stubEnv('__NEXT_TRAILING_SLASH', 'true')
    onTestFinished(() => { vi.unstubAllEnvs() })
    publishAndroidPresentation({ calendar: false, tasks: true, contacts: false })
    renderWithIntl(<>{drawer}<AndroidDomainRoute><h1>Calendar data</h1></AndroidDomainRoute></>)

    expect(screen.getAllByRole('link').map(link => link.getAttribute('href')))
      .toEqual(['/calendar/', '/tasks/', '/contacts/', '/settings/android/#notes', '/settings/', '/settings/android/#system-sync'])
    expect(screen.queryByRole('heading', { name: 'Calendar data' })).toBeNull()
    expect(nav.replace).not.toHaveBeenCalled()
  })
})

it('shows every page, also one hidden with the former menu editor', () => {
  nav.android = true
  localStorage.setItem('silentsuite-hidden-tabs', 'tasks')
  renderWithIntl(<AndroidDrawer email="person@example.test" close={vi.fn()} signOut={vi.fn()} />)
  expect(screen.getByText('SilentSuite.io')).toBeVisible()
  expect(screen.getByText('person@example.test')).toBeVisible()
  expect(screen.getByRole('link', { name: 'Tasks' })).toHaveAttribute('href', '/tasks/')
  expect(screen.queryByRole('checkbox')).toBeNull()
})

it.each([
  ['SYNCED', 'SETTLING', 'busy'],
  ['SYNCED', 'NEVER_SYNCED', 'off'],
  ['SYNCED', 'MANUAL', 'off'],
  ['SYNCED', 'CONFIGURATION', 'attention'],
  ['NETWORK', 'SYNCING', 'attention'],
] as const)('ranks %s and %s as %s', (a, b, worse) => {
  expect(worseTone(systemTone(a), systemTone(b))).toBe(worse)
  expect(worseTone(systemTone(b), systemTone(a))).toBe(worse)
})
