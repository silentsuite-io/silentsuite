import type { ComponentType } from 'react'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import AccountPage from '../page'
import RegionPage from '../../region/page'
import CalendarPage from '../../calendar/page'
import AppearancePage from '../../appearance/page'
import LanguagePage from '../../language/page'
import { DesktopLocaleContext } from '@/i18n/desktop-locale-context'
import { getMessagesForLocale } from '@/i18n/messages'
import type { AppLocale } from '@/i18n/locale'

const build = vi.hoisted(() => ({ android: false }))
const refresh = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }))
vi.mock('@/app/lib/self-hosted', async (original) => ({ ...await original<object>(), isSelfHosted: true }))
vi.mock('@/app/lib/android-bundle', async (original) => ({
  ...await original<object>(),
  get isAndroidBundle() { return build.android },
}))

const cookieWrites: string[] = []

function renderSettings(Page: ComponentType, locale: AppLocale = 'en') {
  return render(
    <NextIntlClientProvider locale={locale} messages={getMessagesForLocale(locale)}>
      <Page />
    </NextIntlClientProvider>,
  )
}

beforeEach(() => {
  refresh.mockClear()
  build.android = false
  cookieWrites.length = 0
  Object.defineProperty(document, 'cookie', {
    configurable: true,
    get: () => '',
    set: (value: string) => { cookieWrites.push(value) },
  })
})

afterEach(() => {
  delete (document as unknown as Record<string, unknown>).cookie
})

it('keeps the web account page focused on the profile', () => {
  renderSettings(AccountPage)
  expect(screen.getByRole('heading', { name: 'Profile' })).toBeVisible()
  expect(screen.queryByRole('group', { name: 'Language' })).toBeNull()
  expect(screen.queryByText('First day of week')).toBeNull()
  expect(screen.queryByText('Notification sound')).toBeNull()
  expect(screen.queryByText('Contacts map')).toBeNull()
  expect(screen.queryByText('Birthdays calendar')).toBeNull()
})

it('groups week, visible hours and reminder defaults on Calendar', () => {
  renderSettings(CalendarPage)
  expect(screen.getByRole('button', { name: 'Monday' })).toBeVisible()
  expect(screen.getByRole('combobox', { name: 'Start' })).toBeVisible()
  expect(screen.getByRole('combobox', { name: 'End' })).toBeVisible()
  expect(screen.getByRole('combobox', { name: 'Default reminder for new events' })).toBeVisible()
})

it('groups reminder sound with contrast and accent on Appearance', () => {
  renderSettings(AppearancePage)
  expect(screen.getByRole('switch', { name: 'Increase contrast' })).toBeVisible()
  expect(screen.getByRole('radiogroup', { name: 'Accent colour' })).toBeVisible()
  expect(screen.getByRole('checkbox', { name: 'Play sound when reminders fire' })).toBeVisible()
})

describe('Language and time', () => {
  it('shows language buttons before the time, date, time zone and sync controls', () => {
    renderSettings(RegionPage)
    const group = screen.getByRole('group', { name: 'Language' })
    const timeFormat = screen.getByText('Time format')
    expect(screen.getByRole('combobox', { name: 'Date format' })).toBeVisible()
    expect(screen.getByRole('combobox', { name: 'Default timezone' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Sync account preferences' })).toBeVisible()
    expect(group.compareDocumentPosition(timeFormat) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(group).toHaveAccessibleDescription('Some screens are still in English. Saved in this browser.')
    const buttons = within(group).getAllByRole('button')
    expect(buttons.map(button => button.textContent)).toEqual(['English', 'Deutsch', 'Italiano', 'Русский'])
    for (const [index, locale] of ['en', 'de', 'it', 'ru'].entries()) {
      expect(buttons[index]).toHaveAttribute('lang', locale)
      expect(buttons[index]).toHaveAttribute('aria-pressed', String(locale === 'en'))
      const flag = buttons[index].querySelector('svg')
      expect(flag).toHaveAttribute('aria-hidden', 'true')
      expect(flag).toHaveAttribute('width', '20')
      expect(flag).toHaveAttribute('height', '14')
      expect(flag).toHaveAttribute('preserveAspectRatio', 'xMidYMid slice')
    }
    fireEvent.click(buttons[0])
    expect(cookieWrites).toEqual([])
    expect(refresh).not.toHaveBeenCalled()
  })

  it('asks the service worker to fetch its kept pages again in the new language', () => {
    const postMessage = vi.fn()
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: { controller: { postMessage } } })
    try {
      renderSettings(RegionPage)
      const group = within(screen.getByRole('group', { name: 'Language' }))
      fireEvent.click(group.getByRole('button', { name: 'English' }))
      expect(postMessage).not.toHaveBeenCalled()
      fireEvent.click(group.getByRole('button', { name: 'Deutsch' }))
      expect(cookieWrites).toHaveLength(1)
      expect(postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'REFRESH_APP_SHELL' })
    } finally {
      delete (navigator as unknown as Record<string, unknown>).serviceWorker
    }
  })

  it('changes the language without a service worker', () => {
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: { controller: null } })
    try {
      renderSettings(RegionPage)
      fireEvent.click(within(screen.getByRole('group', { name: 'Language' })).getByRole('button', { name: 'Deutsch' }))
      expect(cookieWrites).toHaveLength(1)
      expect(refresh).toHaveBeenCalledTimes(1)
    } finally {
      delete (navigator as unknown as Record<string, unknown>).serviceWorker
    }
  })

  it.each([
    ['en', 'Language', 'English', 'Deutsch', 'de'],
    ['en', 'Language', 'English', 'Italiano', 'it'],
    ['en', 'Language', 'English', 'Русский', 'ru'],
    ['ru', 'Язык', 'Русский', 'English', 'en'],
    ['it', 'Lingua', 'Italiano', 'English', 'en'],
    ['de', 'Sprache', 'Deutsch', 'English', 'en'],
  ] as const)('shows %s and saves the selected language (%s, %s → %s)', (locale, title, selected, choice, next) => {
    renderSettings(RegionPage, locale)
    const group = within(screen.getByRole('group', { name: title }))
    expect(group.getByRole('button', { name: selected, pressed: true })).toBeVisible()
    fireEvent.click(group.getByRole('button', { name: choice }))
    expect(cookieWrites).toEqual([`silentsuite-locale=${next}; Path=/; Max-Age=31536000; SameSite=Lax`])
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('shows all languages on the desktop Language page and saves the choice in the app', () => {
    const choose = vi.fn()
    render(
      <NextIntlClientProvider locale="en" messages={getMessagesForLocale('en')}>
        <DesktopLocaleContext.Provider value={choose}>
          <LanguagePage />
        </DesktopLocaleContext.Provider>
      </NextIntlClientProvider>,
    )
    expect(screen.getByRole('heading', { name: 'Language' })).toBeVisible()
    const group = screen.getByRole('group', { name: 'Language' })
    expect(group).toHaveAccessibleDescription(/Saved in this app\./)
    expect(within(group).getAllByRole('button').map(button => button.textContent)).toEqual(['English', 'Deutsch', 'Italiano', 'Русский'])
    fireEvent.click(screen.getByRole('button', { name: 'Deutsch' }))
    expect(choose).toHaveBeenCalledExactlyOnceWith('de')
    expect(cookieWrites).toEqual([])
    expect(refresh).not.toHaveBeenCalled()
  })

  it('leaves language selection to Android in the bundled Account page', () => {
    build.android = true
    renderSettings(AccountPage)
    expect(screen.getByText('Member since')).toBeVisible()
    expect(screen.queryByText('Language')).toBeNull()
  })
})
