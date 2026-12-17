import { fireEvent, render, screen } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import en from '@/messages/en.json'
import it_ from '@/messages/it.json'
import { Header } from '../header'

const nav = vi.hoisted(() => ({ pathname: '/tasks', android: false }))

vi.mock('next/navigation', () => ({ usePathname: () => nav.pathname }))
vi.mock('@/app/lib/android-bundle', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/app/lib/android-bundle')>(),
  get isAndroidBundle() { return nav.android },
}))
vi.mock('@/app/components/theme-toggle', () => ({ ThemeToggle: () => null }))
vi.mock('@/app/components/SyncIndicator', () => ({ SyncIndicator: () => null }))
vi.mock('@/app/components/SignOutDialog', () => ({ SignOutDialog: () => null }))
vi.mock('@/app/stores/use-auth-store', () => ({ useAuthStore: () => ({ user: { email: 'long.address@example.test' }, logout: vi.fn() }) }))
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

  it('sizes optional labels against the space between the sidebars and keeps the menu available', () => {
    nav.android = true
    renderHeader('en')
    expect(screen.getByRole('banner')).toHaveClass('[container-type:inline-size]')
    expect(screen.getByText('long.address@example.test')).toHaveClass('hidden', '[@container(min-width:38rem)]:inline')
    expect(screen.queryByText(en.SharedChrome.e2eEncrypted)).toBeNull()
    const lock = screen.getByRole('img', { name: en.SharedChrome.e2eEncrypted })
    expect(screen.getByRole('heading', { level: 1 }).nextElementSibling).toBe(lock)
    expect(lock).toHaveAttribute('title', en.SharedChrome.e2eEncrypted)
    expect(lock).toHaveClass('hidden', '[@container(min-width:38rem)]:flex')
    fireEvent.click(screen.getByRole('button', { name: 'User menu' }))
    expect(screen.getByRole('menu')).toHaveTextContent('long.address@example.test')
  })

  it('opens the native overview only in the Android header', async () => {
    const browser = renderHeader('en')
    fireEvent.click(screen.getByRole('button', { name: 'User menu' }))
    expect(screen.queryByRole('menuitem', { name: en.AndroidSettings.openSyncOverview })).toBeNull()
    browser.unmount()

    nav.android = true
    const port = Object.assign(new EventTarget(), { postMessage: vi.fn() })
    vi.stubGlobal('silentSuiteAndroidSettings', port)
    try {
      renderHeader('en')
      fireEvent.click(screen.getByRole('button', { name: 'User menu' }))
      fireEvent.click(screen.getByRole('menuitem', { name: en.AndroidSettings.openSyncOverview }))
      const request = JSON.parse(port.postMessage.mock.calls[0]![0])
      expect(request).toMatchObject({ operation: 'openSyncOverview', args: {} })
      port.dispatchEvent(new MessageEvent('message', {
        data: JSON.stringify({ version: 1, id: request.id, ok: true, result: null }),
      }))
      expect(screen.queryByRole('menu')).toBeNull()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it.each([['/tasks/', 'Tasks'], ['/contacts/', 'Contacts']])('shows %s with the bundled header actions', (path, title) => {
    nav.android = true
    nav.pathname = path
    renderHeader('en')
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(title)
    fireEvent.click(screen.getByRole('button', { name: 'User menu' }))
    expect(screen.getByRole('menuitem', { name: 'Sign out of web app' })).toBeVisible()
    expect(screen.queryByRole('link', { name: 'Account settings' })).toBeNull()
  })
})
