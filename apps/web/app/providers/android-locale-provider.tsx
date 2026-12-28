'use client'

import { useEffect, useState, type ReactNode } from 'react'
import { NextIntlClientProvider } from 'next-intl'
import { DEFAULT_LOCALE, resolveLocale } from '@/i18n/locale'
import { getMessagesForLocale } from '@/i18n/messages'

const languageMarker = 'android-web-language:'

export function AndroidLocaleProvider({ children }: { children: ReactNode }) {
  const [locale, setLocale] = useState(DEFAULT_LOCALE)

  useEffect(() => {
    // The Android web screens prepend this comment to local HTML, including restored pages. A language
    // changed while the page stays open is written there too, so an open form keeps its text.
    const read = () => {
      const marker = Array.from(document.childNodes).find(
        node => node.nodeType === Node.COMMENT_NODE && node.nodeValue?.startsWith(languageMarker),
      )
      const next = resolveLocale(marker?.nodeValue?.slice(languageMarker.length))
      document.documentElement.lang = next
      setLocale(next)
    }
    read()
    window.addEventListener('androidlanguagechange', read)
    return () => window.removeEventListener('androidlanguagechange', read)
  }, [])

  return (
    <NextIntlClientProvider locale={locale} messages={getMessagesForLocale(locale)}>
      {children}
    </NextIntlClientProvider>
  )
}
