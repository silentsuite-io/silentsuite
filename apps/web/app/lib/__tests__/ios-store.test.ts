import { afterEach, expect, it, vi } from 'vitest'

afterEach(() => {
  vi.unstubAllEnvs()
  vi.resetModules()
})

it('limits iOS returns to packaged pages and disables Electron handoffs', async () => {
  vi.stubEnv('NEXT_PUBLIC_DESKTOP_BUNDLE', 'true')
  vi.stubEnv('NEXT_PUBLIC_IOS_STORE', 'true')
  const { safeReturnTo } = await import('../login-return')
  const { desktopBrowserDestination } = await import('../desktop-bundle')
  for (const target of ['/signup', '/signup/success/', '/settings/subscription', '/checkout', '/settings/account']) {
    expect(safeReturnTo(target)).toBe('/calendar')
    expect(desktopBrowserDestination(target)).toBeNull()
  }
  expect(safeReturnTo('/settings/security')).toBe('/settings/security')
  expect(safeReturnTo('/notes')).toBe('/notes')
})

it('requires secure sync and keeps hosted aliases out of the custom server path', async () => {
  vi.stubEnv('NEXT_PUBLIC_DESKTOP_BUNDLE', 'true')
  vi.stubEnv('NEXT_PUBLIC_IOS_STORE', 'true')
  vi.stubEnv('NEXT_PUBLIC_ETEBASE_SERVER_URL', 'https://server.example.test')
  const { desktopServerBase } = await import('../desktop-auth')
  expect(desktopServerBase('https://custom.example.test:8445/sync/')).toBe('https://custom.example.test:8445/sync')
  expect(desktopServerBase('https://server.example.test/')).toBe('https://server.example.test')
  for (const value of ['http://custom.example.test', 'https://server.example.test./', 'https://server.example.test/alias',
    'https://server.example.test:123', 'https://user@custom.example.test']) {
    expect(() => desktopServerBase(value)).toThrow()
  }
})
