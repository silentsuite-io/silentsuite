import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RootAuth } from '../root-auth'

const build = vi.hoisted(() => ({ android: true, path: '/setup/' }))
vi.mock('@/app/lib/android-bundle', () => ({ get isAndroidBundle() { return build.android } }))
vi.mock('next/navigation', () => ({ usePathname: () => build.path }))
const auth = vi.hoisted(() => vi.fn())
vi.mock('@/app/providers/auth-provider', () => ({
  AuthProvider: ({ children }: { children: React.ReactNode }) => { auth(); return <div data-testid="auth">{children}</div> },
}))
vi.mock('@/app/components/mfa-sign-in-prompt', () => ({ MfaSignInPrompt: () => <div data-testid="mfa" /> }))

afterEach(() => {
  cleanup()
  auth.mockReset()
  build.android = true
  build.path = '/setup/'
})

describe('RootAuth', () => {
  it('renders the bundled setup page without session restore or the 2FA prompt', () => {
    render(<RootAuth><main>setup</main></RootAuth>)
    expect(screen.getByText('setup')).toBeTruthy()
    expect(auth).not.toHaveBeenCalled()
    expect(screen.queryByTestId('mfa')).toBeNull()
  })

  it.each([
    { android: true, path: '/calendar/' },
    { android: true, path: '/login/' },
    { android: false, path: '/setup' },
  ])('keeps auth startup for $path (bundle $android)', ({ android, path }) => {
    Object.assign(build, { android, path })
    render(<RootAuth><main>page</main></RootAuth>)
    expect(auth).toHaveBeenCalled()
    expect(screen.getByTestId('mfa')).toBeTruthy()
  })
})

it('keeps signup usable when Workbox fails while reading the waiting worker', async () => {
  build.android = false
  build.path = '/signup'
  const register = vi.fn().mockRejectedValue(new TypeError('registration.waiting'))
  vi.stubGlobal('workbox', { register })
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
  try {
    const view = render(<RootAuth><main>signup</main></RootAuth>)
    await vi.waitFor(() => expect(warning).toHaveBeenCalledWith('Service worker registration failed'))
    view.rerender(<RootAuth><main>signup</main></RootAuth>)
    expect(register).toHaveBeenCalledTimes(1)
    expect(screen.getByText('signup')).toBeTruthy()
  } finally {
    warning.mockRestore()
    vi.unstubAllGlobals()
  }
})
