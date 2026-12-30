// @vitest-environment node
import { NextRequest } from 'next/server'
import { describe, expect, it, vi } from 'vitest'
import { middleware } from './middleware'
import { LOCALE_COOKIE } from './i18n/locale'

function visit(path: string, headers: Record<string, string> = {}) {
  return middleware(new NextRequest('https://app.example.org' + path, {
    headers: { accept: 'text/html,application/xhtml+xml', ...headers },
  }))
}

describe('signup language', () => {
  it.each(['de', 'it', 'ru'])('sets %s for the first visit without redirecting', lang => {
    const response = visit('/signup?via=abcdefgh&lang=' + lang)
    expect(response.cookies.get(LOCALE_COOKIE)).toMatchObject({
      value: lang, path: '/', secure: true, sameSite: 'lax',
    })
    expect(response.headers.has('location')).toBe(false)
  })

  it.each(['en', 'ru'])('respects a saved %s preference', lang => {
    expect(visit('/signup?lang=de', { cookie: LOCALE_COOKIE + '=' + lang }).cookies.getAll()).toEqual([])
  })

  it.each(['/signup', '/signup?lang=fr', '/signup?lang=de&lang=ru', '/signup?lang=en', '/login?lang=de'])(
    'ignores %s', path => expect(visit(path).cookies.getAll()).toEqual([]),
  )

  it('recognizes an HTML navigation fetched by the active service worker', () => {
    const headers = { 'sec-fetch-dest': 'empty', 'sec-fetch-mode': 'same-origin' }
    expect(visit('/signup?lang=de', headers).cookies.get(LOCALE_COOKIE)?.value).toBe('de')
    expect(visit('/signup?lang=de', { ...headers, accept: '*/*' }).cookies.getAll()).toEqual([])
  })

  it('ignores background requests and prefetches', () => {
    expect(visit('/signup?lang=de', { 'sec-fetch-dest': 'image' }).cookies.getAll()).toEqual([])
    expect(visit('/signup?lang=de', { 'sec-purpose': 'prefetch' }).cookies.getAll()).toEqual([])
  })

  it('leaves self-hosted signup alone', () => {
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'true')
    try {
      expect(visit('/signup?lang=it').cookies.getAll()).toEqual([])
    } finally {
      vi.unstubAllEnvs()
    }
  })
})
