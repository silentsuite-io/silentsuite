import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

async function load(androidBundle: boolean) {
  vi.resetModules()
  vi.stubEnv('NEXT_PUBLIC_ANDROID_BUNDLE', androidBundle ? 'true' : 'false')
  return import('../android-bundle')
}

describe('android bundle account binding', () => {
  beforeEach(() => {
    window.localStorage.clear()
    window.location.hash = ''
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    window.location.hash = ''
  })

  it('does nothing outside the Android bundle', async () => {
    const bundle = await load(false)
    window.location.hash = '#android-account=ada%40example.org'
    expect(bundle.isAndroidBundle).toBe(false)
    expect(bundle.androidBoundAccount()).toBeNull()
    expect(window.localStorage.length).toBe(0)
    expect(bundle.isLoginAllowedForAndroidAccount('anyone@example.org', null)).toBe(true)
  })

  it('takes the account from the start URL and remembers it', async () => {
    const bundle = await load(true)
    window.location.hash = '#android-account=Ada%40Example.org'
    expect(bundle.androidBoundAccount()).toBe('ada@example.org')
    window.location.hash = ''
    expect(bundle.androidBoundAccount()).toBe('ada@example.org')
  })

  it('lets only the bound account sign in', async () => {
    const bundle = await load(true)
    expect(bundle.isLoginAllowedForAndroidAccount(' Ada@Example.org ', 'ada@example.org')).toBe(true)
    expect(bundle.isLoginAllowedForAndroidAccount('bob@example.org', 'ada@example.org')).toBe(false)
    // Opened without an account: nobody may sign in.
    expect(bundle.isLoginAllowedForAndroidAccount('ada@example.org', null)).toBe(false)
  })

  it('hides a session whose account is unknown and signs out only a confirmed other account', async () => {
    const bundle = await load(true)
    expect(bundle.checkAndroidSession('Ada@Example.org', 'ada@example.org')).toBe('allowed')
    expect(bundle.checkAndroidSession('bob@example.org', 'ada@example.org')).toBe('mismatch')
    // Billing unreachable on restore leaves the email empty: not a reason to sign out.
    expect(bundle.checkAndroidSession('', 'ada@example.org')).toBe('unknown')
    expect(bundle.checkAndroidSession(undefined, 'ada@example.org')).toBe('unknown')
    expect(bundle.checkAndroidSession('ada@example.org', null)).toBe('unknown')
    expect((await load(false)).checkAndroidSession('', null)).toBe('allowed')
  })

  it('keeps the same account signed in under a changed login email', async () => {
    const bundle = await load(true)
    window.location.hash = '#android-account=ada%40example.org'
    const row = bundle.androidBoundAccount()
    bundle.confirmAndroidAccount('user-1', 'Ada@Example.org', null)
    bundle.confirmAndroidAccount('user-1', 'New@Example.org', 'user-1')
    expect(bundle.androidBoundAccount()).toBe(row)
    expect(bundle.checkAndroidSession('new@example.org', row)).toBe('allowed')
    bundle.rememberAndroidLogin('user-1', 'New@Example.org')
    expect(bundle.androidLoginEmail(row!)).toBe('new@example.org')
    expect(bundle.isLoginAllowedForAndroidAccount('new@example.org', row)).toBe(true)
    expect(bundle.isLoginAllowedForAndroidAccount('ada@example.org', row)).toBe(false)
    // Somebody else may use the old address by now.
    bundle.confirmAndroidAccount('user-2', 'ada@example.org', 'user-1')
    expect(bundle.checkAndroidSession('ada@example.org', row)).toBe('mismatch')
    // Android opens the view with the new name once it knows it, and a later change starts from there.
    window.location.hash = '#android-account=new%40example.org'
    const renamed = bundle.androidBoundAccount()
    expect(bundle.checkAndroidSession('new@example.org', renamed)).toBe('allowed')
    bundle.confirmAndroidAccount('user-1', 'third@example.org', 'user-1')
    expect(bundle.checkAndroidSession('third@example.org', renamed)).toBe('allowed')
  })

  it('signs in with the login name when the Billing contact email differs', async () => {
    const bundle = await load(true)
    window.location.hash = '#android-account=ada%40example.org'
    const row = bundle.androidBoundAccount()!
    bundle.confirmAndroidAccount('user-1', 'contact@example.org', 'user-1')
    expect(bundle.checkAndroidSession('contact@example.org', row)).toBe('allowed')
    expect(bundle.androidLoginEmail(row)).toBe('ada@example.org')
    bundle.rememberAndroidLogin('user-2', 'bob@example.org')
    expect(bundle.androidLoginEmail(row)).toBe('ada@example.org')
    // The login changes, the contact email stays.
    bundle.rememberAndroidLogin('user-1', 'new@example.org')
    bundle.confirmAndroidAccount('user-1', 'contact@example.org', 'user-1')
    expect(bundle.isLoginAllowedForAndroidAccount('new@example.org', row)).toBe(true)
    expect(bundle.isLoginAllowedForAndroidAccount('contact@example.org', row)).toBe(false)
    expect(bundle.checkAndroidSession('contact@example.org', row)).toBe('allowed')
  })

  it('keeps the account when Android learns the new login before Billing answers with it', async () => {
    const bundle = await load(true)
    window.location.hash = '#android-account=ada%40example.org'
    bundle.confirmAndroidAccount('user-1', 'ada@example.org', null)
    window.location.hash = '#android-account=new%40example.org'
    const row = bundle.androidBoundAccount()!
    expect(bundle.androidLoginEmail(row)).toBe('new@example.org')
    // A copy made before the change still opens offline.
    expect(bundle.checkAndroidSession('ada@example.org', row)).toBe('allowed')
    bundle.confirmAndroidAccount('user-1', 'ada@example.org', 'user-1')
    expect(bundle.checkAndroidSession('ada@example.org', row)).toBe('allowed')
    bundle.confirmAndroidAccount('user-1', 'new@example.org', 'user-1')
    expect(bundle.checkAndroidSession('new@example.org', row)).toBe('allowed')
    bundle.confirmAndroidAccount('user-2', 'ada@example.org', 'user-1')
    expect(bundle.checkAndroidSession('ada@example.org', row)).toBe('mismatch')
  })

  it('refuses another account every time, also when its own id is the last one seen', async () => {
    const bundle = await load(true)
    window.location.hash = '#android-account=ada%40example.org'
    const row = bundle.androidBoundAccount()
    for (const earlier of ['user-1', 'user-2', null]) {
      bundle.confirmAndroidAccount('user-2', 'bob@example.org', earlier)
      expect(bundle.checkAndroidSession('bob@example.org', row)).toBe('mismatch')
      expect(bundle.checkAndroidSession('ada@example.org', row)).toBe('allowed')
    }
    bundle.confirmAndroidAccount('user-1', 'new@example.org', 'user-2')
    expect(bundle.checkAndroidSession('new@example.org', row)).toBe('allowed')
  })

  it('takes the email of a sign-in with the account\'s own login', async () => {
    const bundle = await load(true)
    window.location.hash = '#android-account=ada%40example.org'
    bundle.confirmAndroidAccount('user-1', 'new@example.org', null, true)
    expect(bundle.checkAndroidSession('new@example.org', 'ada@example.org')).toBe('allowed')
  })

  it('ignores other fragments and an empty account', async () => {
    const bundle = await load(true)
    window.location.hash = '#main-content'
    expect(bundle.androidBoundAccount()).toBeNull()
    window.location.hash = '#android-account='
    expect(bundle.androidBoundAccount()).toBeNull()
  })
})
