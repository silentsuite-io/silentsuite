import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import en from '@/messages/en.json'
import it_ from '@/messages/it.json'
import { useCollectionMenu } from '../collection-menu'
import { Header } from '../header'

const nav = vi.hoisted(() => ({ pathname: '/tasks', android: false, plan: null as 'free' | 'premium' | null }))

vi.mock('next/navigation', () => ({ usePathname: () => nav.pathname, useRouter: () => ({ push: vi.fn() }) }))
vi.mock('@/app/lib/android-bundle', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/app/lib/android-bundle')>(),
  get isAndroidBundle() { return nav.android },
}))
vi.mock('@/app/components/SyncIndicator', () => ({ SyncIndicator: () => null }))
vi.mock('@/app/components/SignOutDialog', () => ({ SignOutDialog: () => null }))
vi.mock('@/app/stores/use-auth-store', () => ({ useAuthStore: (select?: (state: object) => unknown) => {
  const state = { user: { email: 'long.address@example.test' }, logout: vi.fn(), hostedPlan: nav.plan }
  return select ? select(state) : state
} }))
vi.mock('@/app/lib/local-only-changes', () => ({
  captureSignOutAccount: vi.fn(),
  isSignOutAccountCurrent: vi.fn(),
  readLocalOnlyChanges: vi.fn(),
}))

function renderHeader(locale: 'en' | 'it') {
  return render(
    <NextIntlClientProvider locale={locale} messages={locale === 'it' ? it_ : en}>
      <Header />
    </NextIntlClientProvider>,
  )
}

describe('Header route title', () => {
  beforeEach(() => {
    document.title = ''
    nav.android = false
    nav.plan = null
  })

  it('opens the browser drawer on phones and returns focus on Back without changing the route', async () => {
    nav.pathname = '/tasks'
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.includes('767'), addEventListener: vi.fn(), removeEventListener: vi.fn(),
    }))
    onTestFinished(() => vi.unstubAllGlobals())
    window.history.replaceState({}, '', '/tasks?view=today#list')
    renderHeader('en')
    const trigger = screen.getByRole('button', { name: 'User menu' })
    fireEvent.click(trigger)
    const dialog = screen.getByRole('dialog', { name: 'Mobile navigation' })
    expect(within(dialog).getByRole('link', { name: 'Tasks' })).toHaveAttribute('aria-current', 'page')
    expect(dialog).toHaveClass('overscroll-contain')
    expect(within(dialog).getByRole('button', { name: 'Close menu' })).toHaveFocus()
    await waitFor(() => expect(window.history.state.silentsuiteAndroidOverlays).toHaveLength(1))
    window.history.back()
    await waitFor(() => expect(trigger).toHaveFocus())
    expect(dialog).not.toBeInTheDocument()
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(window.location.href).toMatch(/\/tasks\?view=today#list$/)
  })

  it('lets the Settings title and Free controls wrap on narrow screens', () => {
    nav.plan = 'free'
    nav.pathname = '/settings'
    renderHeader('en')
    const header = screen.getByRole('banner')
    const userMenu = screen.getByRole('button', { name: 'User menu' })
    const group = Array.from(header.children).find(child => child.contains(userMenu))
    expect(header).toHaveClass('max-md:h-auto', 'max-md:flex-wrap')
    expect(group).toHaveClass('max-md:flex-wrap')
  })

  it('offers Premium only to Free accounts outside the store apps', () => {
    nav.plan = 'free'
    const free = renderHeader('en')
    expect(screen.getByRole('button', { name: 'Get more with Premium' })).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByText('Premium')).toHaveClass('hidden', '[@container(min-width:24rem)]:inline', '[@container(min-width:38rem)]:hidden')
    free.unmount()

    for (const plan of ['premium', null] as const) {
      nav.plan = plan
      const view = renderHeader('en')
      expect(screen.getByRole('heading', { level: 1 })).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /premium/i })).toBeNull()
      view.unmount()
    }
    nav.plan = 'free'
    nav.android = true
    renderHeader('en')
    expect(screen.queryByRole('button', { name: /premium/i })).toBeNull()
  })

  it.each([
    ['/calendar', 'Calendario'],
    ['/tasks', 'Attività'],
    ['/notes', 'Note'],
    ['/contacts', 'Contatti'],
    ['/settings/account', 'Impostazioni'],
  ])('uses the sidebar navigation name for %s in Italian', (pathname, name) => {
    nav.pathname = pathname
    renderHeader('it')
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(name)
    expect(document.title).toBe(`${name} | SilentSuite`)
  })

  it('keeps the English names and the plain fallback', () => {
    nav.pathname = '/tasks'
    const view = renderHeader('en')
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Tasks')
    expect(document.title).toBe('Tasks | SilentSuite')
    view.unmount()

    nav.pathname = '/admin'
    renderHeader('en')
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('SilentSuite')
    expect(document.title).toBe('SilentSuite')
  })

  it.each([false, true])('shows an accessible lock beside the title (Android: %s)', (android) => {
    nav.android = android
    renderHeader('en')
    const label = en.SharedChrome.e2eEncrypted
    const lock = screen.getByRole('img', { name: label })
    expect(screen.getByRole('heading', { level: 1 }).nextElementSibling).toBe(lock)
    expect(lock).toHaveAttribute('aria-label', label)
    expect(screen.queryByText(label)).toBeNull()
  })

  it('keeps the email in the Android menu and out of the header', () => {
    nav.android = true
    renderHeader('en')
    expect(screen.getByRole('banner')).toHaveClass('[container-type:inline-size]')
    expect(screen.queryByText('long.address@example.test')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'User menu' }))
    expect(screen.getByRole('dialog')).toHaveTextContent('long.address@example.test')
  })

  it('links the Android drawer to the bundled sync settings', async () => {
    const browser = renderHeader('en')
    fireEvent.click(screen.getByRole('button', { name: 'User menu' }))
    expect(screen.queryByText(en.Navigation.syncOverview)).toBeNull()
    browser.unmount()

    nav.android = true
    const port = Object.assign(new EventTarget(), { postMessage: vi.fn() })
    vi.stubGlobal('silentSuiteAndroidSettings', port)
    try {
      renderHeader('en')
      fireEvent.click(screen.getByRole('button', { name: 'User menu' }))
      const read = JSON.parse(port.postMessage.mock.calls[0]![0])
      expect(read.operation).toBe('readNavigation')
      const result = {
        calendar: { mode: 'webOnly' }, tasks: { mode: 'both', label: 'PERMISSION_NEEDED' },
        contacts: { mode: 'androidOnly', label: 'SYNCED' },
      }
      port.dispatchEvent(new MessageEvent('message', {
        data: JSON.stringify({ version: 1, id: read.id, ok: true, result }),
      }))
      const contacts = screen.getByRole('link', { name: 'Contacts' })
      await waitFor(() => expect(contacts).toHaveAccessibleDescription('External app · Synced'))
      expect(contacts.querySelector('[data-tone]')).toHaveAttribute('data-tone', 'synced')
      const tasks = screen.getByRole('link', { name: 'Tasks' })
      expect(tasks).toHaveAccessibleDescription('In app · Not synced yet, External app · Permission required')
      expect(tasks.querySelector('[data-tone]')).toHaveAttribute('data-tone', 'attention')
      expect(screen.getByText('External app · Synced')).toHaveClass('sr-only')
      expect(screen.getByRole('link', { name: en.Navigation.syncOverview }))
        .toHaveAttribute('href', '/settings/android/#system-sync')
      expect(port.postMessage).toHaveBeenCalledTimes(1)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it.each([['/tasks/', 'Tasks'], ['/contacts/', 'Contacts']])('shows %s with the bundled header actions', (path, title) => {
    nav.android = true
    nav.pathname = path
    vi.stubEnv('__NEXT_TRAILING_SLASH', 'true')
    onTestFinished(() => { vi.unstubAllEnvs() })
    renderHeader('en')
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(title)
    fireEvent.click(screen.getByRole('button', { name: 'User menu' }))
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeVisible()
    expect(screen.getByRole('link', { name: 'Settings' })).toHaveAttribute('href', '/settings/')
    expect(screen.queryByRole('link', { name: 'Account settings' })).toBeNull()
  })
})

/** A pointer click with the focus change a browser makes on mouse down, which jsdom leaves out. */
function pointerClick(target: HTMLElement) {
  if (fireEvent.mouseDown(target)) {
    const focusable = target.closest<HTMLElement>('a[href], button, [tabindex]')
    act(() => focusable ? focusable.focus() : (document.activeElement as HTMLElement).blur())
  }
  fireEvent.mouseUp(target)
  fireEvent.click(target)
}

describe.each(['Toggle theme', 'User menu'])('%s dismissal', (name) => {
  async function openMenu() {
    nav.android = false
    renderHeader('en')
    const button = screen.getByRole('button', { name })
    button.focus()
    fireEvent.click(button)
    const first = screen.getAllByRole('menuitem')[0]!
    await waitFor(() => expect(first).toHaveFocus())
    return { button, first }
  }

  it('closes on Escape and returns focus to the button', async () => {
    const { button, first } = await openMenu()
    fireEvent.keyDown(first, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(button).toHaveFocus()
  })

  it('closes when Tab moves focus out of the menu', async () => {
    const { first } = await openMenu()
    const next = render(<button>Next control</button>).getByText('Next control')
    expect(fireEvent.keyDown(first, { key: 'Tab' })).toBe(true)
    // jsdom does not perform native Tab traversal.
    act(() => next.focus())
    expect(next).toHaveFocus()
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('closes and stays closed when its button is clicked again', async () => {
    const { button } = await openMenu()
    pointerClick(button)
    expect(screen.queryByRole('menu')).toBeNull()
    expect(button).toHaveAttribute('aria-expanded', 'false')
  })
})

it('keeps the user menu open and usable after a click on the email address', async () => {
  nav.android = false
  renderHeader('en')
  fireEvent.click(screen.getByRole('button', { name: 'User menu' }))
  const menu = screen.getByRole('menu')
  const [first] = screen.getAllByRole('menuitem')
  await waitFor(() => expect(first).toHaveFocus())
  pointerClick(within(menu).getByText('long.address@example.test'))
  expect(menu).toBeInTheDocument()
  fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' })
  expect(first).toHaveFocus()
  pointerClick(within(menu).getByText('long.address@example.test'))
  fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' })
  expect(screen.getAllByRole('menuitem').at(-1)).toHaveFocus()
  pointerClick(screen.getByRole('heading', { level: 1 }))
  expect(screen.queryByRole('menu')).toBeNull()
})

it.each([true, false])('opens collections at the right of the phone header (Android %s)', (android) => {
  nav.android = android
  const open = vi.fn()
  function Tasks() {
    useCollectionMenu('tasks', open)
    return null
  }
  renderHeader('en')
  const page = render(<Tasks />)
  const button = screen.getByRole('button', { name: 'Manage task lists' })
  expect(button).toHaveClass('md:hidden')
  expect(button.nextElementSibling).toBeNull()
  expect(button.parentElement).toHaveClass('max-md:flex-wrap')
  expect(screen.getByRole('banner')).toHaveClass('max-md:h-auto')
  fireEvent.click(button)
  expect(open).toHaveBeenCalledOnce()
  expect(screen.getByRole('button', { name: 'User menu' })).toBeVisible()
  page.unmount()
  expect(button).not.toBeInTheDocument()
})
