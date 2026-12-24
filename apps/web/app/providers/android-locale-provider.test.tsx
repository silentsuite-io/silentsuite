import { render, screen } from '@testing-library/react'
import { useLocale, useTranslations } from 'next-intl'
import { afterEach, describe, expect, it, vi } from 'vitest'
import AuthLayout from '../(auth)/layout'
import { AndroidLocaleProvider } from './android-locale-provider'

vi.mock('next/navigation', () => ({ usePathname: () => '/login/' }))
vi.mock('next-themes', () => ({ useTheme: () => ({ resolvedTheme: 'light', setTheme: vi.fn() }) }))

function SettingsTitle() {
  const locale = useLocale()
  const t = useTranslations('AndroidSettings')
  return <h1 lang={locale}>{t('title')}</h1>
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
    ['de', 'de', 'Android-Einstellungen'],
    ['it', 'it', 'Impostazioni Android'],
    ['en', 'en', 'Android settings'],
    ['fr', 'en', 'Android settings'],
    ['de-DE', 'en', 'Android settings'],
    [undefined, 'en', 'Android settings'],
  ])('uses the supported language from the local document (%s)', (language, locale, title) => {
    if (language !== undefined) {
      marker = document.createComment(`android-web-language:${language}`)
      document.prepend(marker)
    }

    render(<AndroidLocaleProvider><SettingsTitle /></AndroidLocaleProvider>)

    expect(screen.getByRole('heading', { name: title })).toHaveAttribute('lang', locale)
    expect(document.documentElement).toHaveAttribute('lang', locale)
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
