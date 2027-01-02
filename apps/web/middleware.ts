import { NextResponse } from 'next/server'
import type { NextRequest } from 'next/server'
import { DEFAULT_LOCALE, LOCALE_COOKIE, LOCALE_COOKIE_MAX_AGE, resolveLocale } from './i18n/locale'

export function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl
  const isSelfHostedBuild = process.env.NEXT_PUBLIC_SELF_HOSTED === 'true'

  // The service worker re-fetches navigations with destination "empty".
  // The HTML Accept header survives that fetch in all supported browsers.
  const destination = request.headers.get('sec-fetch-dest')
  if (!isSelfHostedBuild && (pathname === '/signup' || pathname === '/login') && request.method === 'GET'
    && (!destination || destination === 'document' || destination === 'empty')
    && request.headers.get('accept')?.includes('text/html')
    && !request.headers.get('sec-purpose')?.includes('prefetch')
    && request.headers.get('purpose') !== 'prefetch' && !request.cookies.has(LOCALE_COOKIE)) {
    const hints = request.nextUrl.searchParams.getAll('lang')
    const locale = resolveLocale(hints.length === 1 ? hints[0] : undefined)
    if (locale !== DEFAULT_LOCALE) {
      const response = NextResponse.next()
      // The service worker cannot read Set-Cookie. Signal only a newly adopted language.
      response.headers.set('X-SilentSuite-Refresh-Shell', '1')
      response.cookies.set(LOCALE_COOKIE, locale, {
        path: '/', maxAge: LOCALE_COOKIE_MAX_AGE, sameSite: 'lax', secure: true,
      })
      return response
    }
  }

  // Hosted builds render /admin as a redirect to the private SaaS dashboard.
  // Self-hosted builds still guard the helper behind an admin session cookie.
  if (isSelfHostedBuild && pathname.startsWith('/admin')) {
    const isAdmin = request.cookies.get('is_admin')?.value

    if (isAdmin !== 'true') {
      const url = request.nextUrl.clone()
      url.pathname = '/calendar'
      return NextResponse.redirect(url)
    }
  }

  return NextResponse.next()
}

export const config = {
  matcher: ['/admin', '/admin/:path*', '/signup', '/login'],
}
