import { act, fireEvent, render, screen } from '@testing-library/react'
import { useLocale, useTranslations } from 'next-intl'
import { afterEach, describe, expect, it, vi } from 'vitest'
import AuthLayout from '../(auth)/layout'
import { AndroidLocaleProvider } from './android-locale-provider'

vi.mock('next/navigation', () => ({ usePathname: () => '/login/' }))
vi.mock('next-themes', () => ({ useTheme: () => ({ resolvedTheme: 'light', setTheme: vi.fn() }) }))

function SettingsTitle() {
  const locale = useLocale()
  const t = useTranslations('AndroidSettings')
  return <h1 lang={locale}>{t('signOut')}</h1>
}

describe('Android bundle language', () => {
  let marker: Comment | undefined
  const originalLang = document.documentElement.lang

  afterEach(() => {
    marker?.remove()
    marker = undefined
    document.documentElement.lang = originalLang
  })

  it.each([
    ['de', 'de', 'Abmelden'],
    ['it', 'it', 'Esci'],
    ['ru', 'ru', 'Выйти'],
    ['en', 'en', 'Sign out'],
    ['fr', 'en', 'Sign out'],
    ['de-DE', 'en', 'Sign out'],
    [undefined, 'en', 'Sign out'],
  ])('uses the supported language from the local document (%s)', (language, locale, title) => {
    if (language !== undefined) {
      marker = document.createComment(`android-web-language:${language}`)
      document.prepend(marker)
    }

    render(<AndroidLocaleProvider><SettingsTitle /></AndroidLocaleProvider>)

    expect(screen.getByRole('heading', { name: title })).toHaveAttribute('lang', locale)
    expect(document.documentElement).toHaveAttribute('lang', locale)
  })

  it('follows a new language in the open page and keeps the text of a form', () => {
    marker = document.createComment('android-web-language:en')
    document.prepend(marker)
    render(<AndroidLocaleProvider><SettingsTitle /><input aria-label="Title" /></AndroidLocaleProvider>)
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Not saved yet' } })

    marker.data = 'android-web-language:de'
    act(() => { window.dispatchEvent(new Event('androidlanguagechange')) })

    expect(screen.getByRole('heading', { name: 'Abmelden' })).toHaveAttribute('lang', 'de')
    expect(document.documentElement).toHaveAttribute('lang', 'de')
    expect(screen.getByLabelText('Title')).toHaveValue('Not saved yet')
  })

  it.each([
    ['de', 'Ende-zu-Ende-verschlüsselte Produktivität', 'Deine Daten, deine Kontrolle', 'Zum dunklen Design wechseln'],
    ['it', 'Produttività crittografata end-to-end', 'I tuoi dati, sotto il tuo controllo', 'Passa al tema scuro'],
    ['en', 'End-to-End Encrypted Productivity', 'Your Data, Your Control', 'Switch to dark mode'],
  ])('shows the frame of the sign-in page in the app language (%s)', (language, tagline, control, toggle) => {
    // The Android sign-in screen adds its own comment behind the language.
    marker = document.createComment(`android-web-language:${language}`)
    const setup = document.createComment('android-setup-test')
    document.prepend(marker, setup)
    try {
      render(<AndroidLocaleProvider><AuthLayout>{null}</AuthLayout></AndroidLocaleProvider>)
      expect(screen.getByText(tagline)).toBeInTheDocument()
      expect(screen.getByText(control)).toBeInTheDocument()
      expect(screen.getByRole('button', { name: toggle })).toBeInTheDocument()
    } finally {
      setup.remove()
    }
  })
})
