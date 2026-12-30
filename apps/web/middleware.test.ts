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

it('ignores language hints outside signup and login', () => {
  expect(visit('/calendar?lang=de').cookies.getAll()).toEqual([])
})

describe.each(['/signup', '/login'])('%s language', route => {
  it.each(['de', 'it', 'ru'])('sets %s for the first visit without redirecting', lang => {
    const response = visit(route + '?via=abcdefgh&lang=' + lang)
    expect(response.cookies.get(LOCALE_COOKIE)).toMatchObject({
      value: lang, path: '/', secure: true, sameSite: 'lax',
    })
    expect(response.headers.has('location')).toBe(false)
  })

  it.each(['en', 'ru'])('respects a saved %s preference', lang => {
    expect(visit(route + '?lang=de', { cookie: LOCALE_COOKIE + '=' + lang }).cookies.getAll()).toEqual([])
  })

  it.each(['', '?lang=fr', '?lang=de&lang=ru', '?lang=en'])(
    'ignores %s', query => expect(visit(route + query).cookies.getAll()).toEqual([]),
  )

  it('recognizes an HTML navigation fetched by the active service worker', () => {
    const headers = { 'sec-fetch-dest': 'empty', 'sec-fetch-mode': 'same-origin' }
    expect(visit(route + '?lang=de', headers).cookies.get(LOCALE_COOKIE)?.value).toBe('de')
    expect(visit(route + '?lang=de', { ...headers, accept: '*/*' }).cookies.getAll()).toEqual([])
  })

  it('ignores background requests and prefetches', () => {
    expect(visit(route + '?lang=de', { 'sec-fetch-dest': 'image' }).cookies.getAll()).toEqual([])
    expect(visit(route + '?lang=de', { 'sec-purpose': 'prefetch' }).cookies.getAll()).toEqual([])
  })

  it('leaves self-hosted pages alone', () => {
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'true')
    try {
      expect(visit(route + '?lang=it').cookies.getAll()).toEqual([])
    } finally {
      vi.unstubAllEnvs()
    }
  })
})
