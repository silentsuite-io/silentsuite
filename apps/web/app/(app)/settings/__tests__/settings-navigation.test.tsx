import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { act, fireEvent, screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { androidCollectionRoute, androidSettingsTopic } from '../android/settings-list'
import SettingsLayout, { metadata } from '../layout'
import SettingsPage from '../page'

const state = vi.hoisted(() => ({
  pathname: '/settings',
  android: false,
  desktop: false,
  ios: false,
  selfHosted: false,
  isAdmin: false,
  userId: 'account-1',
  redirect: vi.fn(),
  replace: vi.fn(),
  wide: false,
  listeners: new Set<() => void>(),
}))

vi.mock('@/app/lib/android-bundle', async importOriginal => ({
  ...await importOriginal<typeof import('@/app/lib/android-bundle')>(),
  get isAndroidBundle() { return state.android },
  appPageHref: (path: string) => state.android ? `${path}/` : path,
}))

vi.mock('@/app/lib/desktop-bundle', async importOriginal => ({
  ...await importOriginal<typeof import('@/app/lib/desktop-bundle')>(),
  get isDesktopBundle() { return state.desktop },
}))

vi.mock('@/app/lib/ios-store', async importOriginal => ({
  ...await importOriginal<typeof import('@/app/lib/ios-store')>(),
  get isIOSStore() { return state.ios },
}))

vi.mock('next/navigation', () => ({
  usePathname: () => state.pathname,
  redirect: state.redirect,
  useRouter: () => ({ replace: state.replace }),
}))

function setViewportWide(wide: boolean) {
  state.wide = wide
  state.listeners.forEach((listener) => listener())
}
vi.mock('@/app/lib/self-hosted', () => ({
  get isSelfHosted() {
    return state.selfHosted
  },
}))

vi.mock('@/app/stores/use-auth-store', () => ({
  useAuthStore: (selector: (value: { user: { id: string; isAdmin: boolean } }) => unknown) => selector({ user: { id: state.userId, isAdmin: state.isAdmin } }),
}))

vi.mock('@/app/components/OnboardingChecklist', () => ({
  OnboardingChecklistAt: ({ width }: { width: string }) => <div data-testid="onboarding-checklist">{width}</div>,
}))

const hostedLinks = [
  ['Account', '/settings/account', 'Profile'],
  ['Security', '/settings/security', 'Password & account fingerprint'],
  ['Subscription', '/settings/subscription', 'Plan & billing'],
  ['Language and time', '/settings/region', 'Date, time zone and formats'],
  ['Calendar', '/settings/calendar', 'Day hours and reminders'],
  ['Appearance', '/settings/appearance', 'Contrast, colour and sound'],
  ['Extras', '/settings/extras', 'Map, birthdays and planning'],
  ['Sharing', '/settings/sharing', 'Invitations & members'],
  ['Import', '/settings/import', 'Calendars, tasks & contacts'],
  ['Export', '/settings/export', 'Download your data'],
  ['Mobile app', '/settings/mobile', 'Android install options'],
  ['Desktop bridge', '/settings/desktop', 'Use desktop calendar clients'],
  ['Experimental', '/settings/experimental', 'Optional features in development'],
  ['Report a problem', '/settings/report', 'Problems & feature requests'],
]

function settingsNav() {
  return screen.getByRole('navigation', { name: 'Settings' })
}

function navLinks() {
  return within(settingsNav()).getAllByRole('link')
}

function renderDetail(pathname: string) {
  state.pathname = pathname
  return renderWithIntl(
    <SettingsLayout>
      <p>detail content</p>
    </SettingsLayout>,
  )
}

describe('settings navigation', () => {
  beforeEach(() => {
    state.pathname = '/settings'
    state.desktop = false
    state.ios = false
    state.android = false
    state.selfHosted = false
    state.isAdmin = false
    state.userId = 'account-1'
    state.redirect.mockClear()
    state.replace.mockClear()
    state.wide = false
    state.listeners.clear()
    window.matchMedia = vi.fn((query: string) => ({
      get matches() {
        return query === '(min-width: 1024px)' && state.wide
      },
      media: query,
      addEventListener: (_: string, listener: () => void) => state.listeners.add(listener),
      removeEventListener: (_: string, listener: () => void) => state.listeners.delete(listener),
    })) as unknown as typeof window.matchMedia
  })

  it('limits the iOS settings to packaged pages and keeps deletion discoverable', () => {
    state.desktop = state.ios = state.isAdmin = true
    renderWithIntl(<SettingsPage />)
    const links = navLinks()
    expect(links.map(link => link.getAttribute('href'))).toEqual([
      '/settings/language', '/settings/security', '/settings/experimental',
    ])
    expect(links[1]).toHaveTextContent('Account fingerprint')
    expect(screen.queryByTestId('onboarding-checklist')).not.toBeInTheDocument()
  })

  it('shows only shipped Settings sections in Android, even for an admin', () => {
    state.android = true
    state.wide = true
    vi.stubEnv('__NEXT_TRAILING_SLASH', 'true')
    onTestFinished(() => { vi.unstubAllEnvs() })
    state.isAdmin = true
    state.pathname = '/settings/'
    renderWithIntl(<SettingsLayout><SettingsPage /></SettingsLayout>)
    expect(navLinks().map(link => link.getAttribute('href'))).toEqual([
      '/settings/account/', '/settings/security/', '/settings/sharing/',
      '/settings/android/#system-sync', '/settings/android/#date-time', '/settings/android/#calendar',
      '/settings/android/#appearance', '/settings/android/#extras', '/settings/android/#notes', '/settings/android/#transfers',
      '/settings/android/#help', '/settings/android/#network', '/settings/android/#diagnostics', '/settings/android/#android-home', '/settings/experimental/',
    ])
    expect(state.replace).not.toHaveBeenCalled()
    expect(settingsNav().parentElement).not.toHaveClass('lg:hidden')
    expect(screen.queryByTestId('onboarding-checklist')).not.toBeInTheDocument()
  })

  it('resolves every address Android can open', () => {
    for (const type of ['calendar', 'contacts', 'tasks']) expect(androidSettingsTopic(`#${type}-sync`)).toBe('sync')
    expect(androidCollectionRoute('#collection/notes/abc_-1')).toEqual({ type: 'notes', uid: 'abc_-1' })
    expect(androidSettingsTopic('#collection/tasks/abc')).toBe('sync')
    for (const hash of ['#collection/other/abc', '#collection/tasks/', '#collection/tasks/a/b', '#collection/tasks/a?b']) {
      expect(androidCollectionRoute(hash)).toBeNull()
    }
  })

  it('names the open Android topic and leads back to the list', () => {
    state.android = true
    vi.stubEnv('__NEXT_TRAILING_SLASH', 'true')
    const navigation = new EventTarget()
    vi.stubGlobal('navigation', navigation)
    window.history.replaceState(null, '', '/settings/android/#contacts-sync')
    onTestFinished(() => {
      vi.unstubAllEnvs()
      vi.unstubAllGlobals()
      window.history.replaceState(null, '', '/')
    })
    const view = renderDetail('/settings/android/')
    expect(screen.getByRole('heading', { level: 2, name: 'Sync' })).toBeVisible()
    expect(screen.getByRole('link', { name: 'Settings' })).toHaveAttribute('href', '/settings/')
    // The router changes the address without hashchange or popstate; the browser's own event reports it.
    expect(within(settingsNav()).getByRole('link', { name: 'Help' })).toHaveAttribute('href', '/settings/android/#help')
    act(() => {
      window.history.pushState(null, '', '/settings/android/#help')
      navigation.dispatchEvent(new Event('currententrychange'))
    })
    expect(screen.getByRole('heading', { level: 2, name: 'Help' })).toBeVisible()
    view.unmount()

    renderDetail('/settings/security/')
    expect(screen.getByRole('heading', { level: 2, name: 'Security' })).toBeVisible()
    expect(screen.getByRole('link', { name: 'Settings' })).toHaveAttribute('href', '/settings/')
  })

  it.each(['#caldav-connections', '#connected-calendars'])('keeps Extras bookmarks for %s', (hash) => {
    window.history.replaceState(null, '', '/settings/extras' + hash)
    onTestFinished(() => { window.history.replaceState(null, '', '/') })
    renderDetail('/settings/extras')
    expect(state.replace).toHaveBeenCalledWith('/settings/import#caldav-connections')
  })

  it.each(['#birthdays-calendar', '#enable-contacts-map'])('keeps Account bookmarks for %s', (hash) => {
    window.history.replaceState(null, '', '/settings/account' + hash)
    onTestFinished(() => { window.history.replaceState(null, '', '/') })
    renderDetail('/settings/account')
    expect(state.replace).toHaveBeenCalledWith('/settings/extras' + hash)
  })

  it('opens Language inside the desktop app directly after the browser Account link', () => {
    state.desktop = true
    renderWithIntl(<SettingsPage />)
    const [account, language] = navLinks()
    const links = within(settingsNav())
    for (const name of [/^Language and time/, /^Calendar/]) expect(links.getByRole('link', { name })).toHaveAttribute('target', '_blank')
    for (const name of [/^Extras/, /^Appearance/]) expect(links.getByRole('link', { name })).not.toHaveAttribute('target')
    expect(account).toHaveTextContent('Profile')
    expect(account).toHaveAttribute('target', '_blank')
    expect(language).toHaveAccessibleName(/^Language/)
    expect(language).toHaveTextContent('Language of this app')
    expect(language).toHaveAttribute('href', '/settings/language')
    expect(language).not.toHaveAttribute('target')
  })

  it('opens Account straight away when the settings rail is visible', () => {
    state.wide = true
    renderWithIntl(
      <SettingsLayout>
        <SettingsPage />
      </SettingsLayout>,
    )

    expect(state.replace).toHaveBeenCalledWith('/settings/account')
    expect(settingsNav().parentElement).toHaveClass('lg:hidden')
  })

  it('keeps the overview list below lg and opens Account if the window widens', () => {
    const view = renderWithIntl(
      <SettingsLayout>
        <SettingsPage />
      </SettingsLayout>,
    )
    expect(state.replace).not.toHaveBeenCalled()

    act(() => setViewportWide(true))
    expect(state.replace).toHaveBeenCalledWith('/settings/account')

    view.unmount()
    expect(state.listeners.size).toBe(0)
  })

  it('renders /settings as a grouped overview on narrow screens', () => {
    renderWithIntl(
      <SettingsLayout>
        <SettingsPage />
      </SettingsLayout>,
    )

    expect(state.redirect).not.toHaveBeenCalled()
    expect(within(settingsNav()).getAllByRole('heading').map((h) => h.textContent)).toEqual([
      'Account',
      'Preferences',
      'Data',
      'Get the apps',
      'Advanced',
      'Help',
    ])
    const links = navLinks()
    expect(links.map((link) => link.getAttribute('href'))).toEqual(hostedLinks.map(([, href]) => href))
    links.forEach((link, i) => {
      const [label, , hint] = hostedLinks[i]
      expect(link).toHaveAccessibleName(new RegExp(`^${label}`))
      expect(link).toHaveTextContent(hint)
      expect(link).toHaveClass('min-h-11', 'focus-visible:ring-2')
      expect(link).not.toHaveAttribute('aria-current')
      expect(link).not.toHaveAttribute('role', 'tab')
    })
  })

  it('opens the overview with the phone-width onboarding checklist', () => {
    renderWithIntl(<SettingsPage />)
    const checklist = screen.getByTestId('onboarding-checklist')
    expect(checklist).toHaveTextContent('below-md')
    expect(checklist.parentElement).toBe(settingsNav().parentElement)
    expect(checklist.parentElement?.firstElementChild).toBe(checklist)
  })

  it('leaves the onboarding checklist off settings detail routes', () => {
    renderDetail('/settings/account')
    expect(screen.queryByTestId('onboarding-checklist')).toBeNull()
  })

  it('does not duplicate a rail or back link on the overview', () => {
    renderWithIntl(
      <SettingsLayout>
        <SettingsPage />
      </SettingsLayout>,
    )

    expect(screen.getAllByRole('navigation', { name: 'Settings' })).toHaveLength(1)
    // The app header holds the page's one h1; the settings title is an h2.
    expect(screen.queryByRole('heading', { level: 1 })).toBeNull()
    expect(screen.getByRole('heading', { level: 2, name: 'Settings' })).not.toHaveClass('sr-only')
    expect(document.querySelector('a[href="/settings"]')).toBeNull()
  })

  it('gives every settings route the Settings document title', () => {
    expect(metadata.title).toBe('Settings | SilentSuite')
  })

  it('adds no h1 on detail routes', () => {
    renderDetail('/settings/account')
    expect(screen.queryByRole('heading', { level: 1 })).toBeNull()
  })

  it('omits Subscription from the overview and the rail when self-hosted', () => {
    state.selfHosted = true
    const view = renderWithIntl(<SettingsPage />)
    expect(navLinks().map((link) => link.getAttribute('href'))).not.toContain('/settings/subscription')
    // Self-hosted users are admins, so the overview adds the Admin link.
    expect(navLinks()).toHaveLength(hostedLinks.length)
    view.unmount()

    renderDetail('/settings/account')
    expect(navLinks().map((link) => link.getAttribute('href'))).not.toContain('/settings/subscription')
    expect(navLinks()).toHaveLength(hostedLinks.length - 1)
  })

  // The desktop sidebar holds the Admin link; below md the sidebar is hidden, so the
  // phone-width settings overview carries it instead.
  it('lists Admin last in the overview for hosted admins only', () => {
    const view = renderWithIntl(<SettingsPage />)
    expect(within(settingsNav()).queryByRole('link', { name: /^Admin/ })).toBeNull()
    view.unmount()

    state.isAdmin = true
    renderWithIntl(<SettingsPage />)
    const admin = within(settingsNav()).getByRole('link', { name: /^Admin/ })
    expect(admin).toHaveAttribute('href', '/admin')
    expect(admin).toHaveClass('min-h-11')
    expect(navLinks().at(-1)).toBe(admin)
    expect(settingsNav().parentElement).toHaveClass('lg:hidden')
  })

  it('lists Admin in the overview for self-hosted users', () => {
    state.selfHosted = true
    renderWithIntl(<SettingsPage />)
    expect(within(settingsNav()).getByRole('link', { name: /^Admin/ })).toHaveAttribute('href', '/admin')
  })

  it('lists neither Admin nor Subscription for an own server in the hosted app', () => {
    state.isAdmin = true
    state.userId = 'self-hosted'
    renderWithIntl(<SettingsPage />)
    const hrefs = navLinks().map((link) => link.getAttribute('href'))
    expect(hrefs).not.toContain('/admin')
    expect(hrefs).not.toContain('/settings/subscription')
  })

  it('keeps Admin out of the desktop rail, where the sidebar already links it', () => {
    state.isAdmin = true
    renderDetail('/settings/account')
    expect(navLinks().map((link) => link.getAttribute('href'))).not.toContain('/admin')
  })

  it('keeps Sharing marked on the external sharing tab', () => {
    renderDetail('/settings/external-sharing')
    expect(within(settingsNav()).getByRole('link', { name: 'Sharing' })).toHaveAttribute('aria-current', 'page')
  })

  it('shows a desktop-only grouped rail with the current page marked on detail routes', () => {
    renderDetail('/settings/security')

    const nav = settingsNav()
    expect(nav.closest('.hidden.lg\\:block')).not.toBeNull()
    expect(navLinks().map((link) => link.getAttribute('href'))).toEqual(hostedLinks.map(([, href]) => href))
    expect(within(nav).getByRole('link', { name: 'Security' })).toHaveAttribute('aria-current', 'page')
    expect(within(nav).getAllByRole('link').filter((link) => link.hasAttribute('aria-current'))).toHaveLength(1)
    expect(screen.queryByRole('tab')).not.toBeInTheDocument()
  })

  it('offers Report a problem in the overview and the rail, also when self-hosted', () => {
    state.selfHosted = true
    const view = renderWithIntl(<SettingsPage />)
    expect(within(settingsNav()).getByRole('link', { name: /^Report a problem/ })).toHaveAttribute('href', '/settings/report')
    view.unmount()

    renderDetail('/settings/report')
    const report = within(settingsNav()).getByRole('link', { name: 'Report a problem' })
    expect(report).toHaveAttribute('href', '/settings/report')
    expect(report).toHaveAttribute('aria-current', 'page')
  })

  it('marks nested paths active only on whole path segments', () => {
    const view = renderDetail('/settings/sharing/invite')
    expect(within(settingsNav()).getByRole('link', { name: 'Sharing' })).toHaveAttribute('aria-current', 'page')
    view.unmount()

    renderDetail('/settings/exporter')
    expect(within(settingsNav()).getByRole('link', { name: 'Export' })).not.toHaveAttribute('aria-current')
  })

  it('links back to the overview below lg and keeps detail content shrinkable', () => {
    renderDetail('/settings/export')

    const back = screen.getByRole('link', { name: 'Settings' })
    expect(back).toHaveAttribute('href', '/settings')
    expect(back).toHaveClass('lg:hidden', 'min-h-11')
    expect(screen.getByText('detail content').parentElement).toHaveClass('min-w-0')
    expect(document.querySelector('.max-w-4xl')).not.toBeNull()
    expect(document.querySelector('.overflow-x-auto, .scrollbar-hide')).toBeNull()
  })
})
