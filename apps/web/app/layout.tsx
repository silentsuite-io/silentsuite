import type { Metadata, Viewport } from 'next'
import { interVariables } from '@/app/fonts/inter-font'
import { ThemeProvider } from 'next-themes'
import { NextIntlClientProvider as WebLocaleProvider } from 'next-intl'
import { DesktopLocaleProvider } from '@/app/providers/desktop-locale-provider'
import { AndroidLocaleProvider } from '@/app/providers/android-locale-provider'
import { isDesktopBundle } from '@/app/lib/desktop-bundle'
import { getLocale, getMessages } from 'next-intl/server'
import { HoverText } from '@/app/components/hover-text'
import { RootAuth } from '@/app/providers/root-auth'
import { ANDROID_APPEARANCE_INIT_SCRIPT } from '@/app/lib/android-accent'
import { APPEARANCE_INIT_SCRIPT } from '@/app/lib/appearance'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import './globals.css'

const NextIntlClientProvider = isAndroidBundle ? AndroidLocaleProvider : isDesktopBundle ? DesktopLocaleProvider : WebLocaleProvider

export const metadata: Metadata = {
  title: 'SilentSuite',
  description: 'End-to-end encrypted productivity suite',
  manifest: '/manifest.json',
  icons: {
    icon: [
      { url: '/favicon.ico' },
      { url: '/favicon-16.png', sizes: '16x16', type: 'image/png' },
      { url: '/favicon-32.png', sizes: '32x32', type: 'image/png' },
      { url: '/favicon-48.png', sizes: '48x48', type: 'image/png' },
    ],
    apple: [
      { url: '/apple-touch-icon.png', sizes: '180x180', type: 'image/png' },
    ],
  },
  appleWebApp: {
    capable: true,
    statusBarStyle: 'default',
    title: 'SilentSuite',
  },
}

export const viewport: Viewport = {
  viewportFit: 'cover',
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: '#fcfdff' },
    { media: '(prefers-color-scheme: dark)', color: '#0a1018' },
  ],
  width: 'device-width',
  initialScale: 1,
}

export default async function RootLayout({
  children,
}: {
  children: React.ReactNode
}) {
  const [locale, messages] = await Promise.all([getLocale(), isAndroidBundle || isDesktopBundle ? undefined : getMessages()])

  return (
    <html lang={locale} className={interVariables} suppressHydrationWarning>
      <head>
        {/* Turns off DNS prefetching. A tag, because headers in next.config.js do not reach the static builds. */}
        <meta httpEquiv="x-dns-prefetch-control" content="off" />
      </head>
      <body className="font-sans">
        {/* Stored appearance (Settings > Appearance) before the first paint. */}
        <script dangerouslySetInnerHTML={{ __html: isAndroidBundle ? ANDROID_APPEARANCE_INIT_SCRIPT : APPEARANCE_INIT_SCRIPT }} />
        <NextIntlClientProvider messages={messages}>
          <ThemeProvider attribute="class" defaultTheme="system" enableSystem>
            <RootAuth>{children}</RootAuth>
            <HoverText />
          </ThemeProvider>
        </NextIntlClientProvider>
      </body>
    </html>
  )
}
