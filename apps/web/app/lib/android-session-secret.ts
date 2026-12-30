import { isAndroidBundle } from '@/app/lib/android-bundle'
import type { AndroidSettingsClient } from '@/app/lib/android-settings-channel'

/**
 * The second half of the key that wraps this web home's saved session on Android. The other half, a
 * non-extractable key, lies in the profile's own storage and would travel with a copy of it. This one is
 * kept by Android, sealed by the phone's key store, and is only ever held in memory here.
 *
 * Null: this page has none (any browser, the sign-in screen, a phone that can't protect it) and saves as
 * browsers do. While Android can't answer yet, it is not null but pending: a session that is there but
 * can't be opened for the moment must never look like a missing one.
 */
let secret: Promise<string | null> | null = null
let mayRewrite = true

const FAST_TRIES = 20
const FAST_MS = 100
const SLOW_MS = 1_000

/** For the background refresh document, which has no settings bridge and must not write sign-in storage. */
export function provideAndroidSessionSecret(value: string | null): void {
  secret = Promise.resolve(value)
  mayRewrite = false
}

/** Whether this document may protect a copy saved by an earlier version. */
export function mayProtectSavedSession(): boolean {
  return isAndroidBundle && mayRewrite
}

async function ask(): Promise<string | null> {
  for (let tries = 0; ; tries++) {
    let client: AndroidSettingsClient | null = null
    try {
      client = (await import('@/app/lib/android-settings-channel')).connectAndroidSettings()
      if (!client) return null
      return (await client.request({ operation: 'readSessionSecret', args: {} })).secret
    } catch (error) {
      // Android refuses until it has verified this document, and while its key store does not answer.
      if ((error as { code?: unknown } | null)?.code === 'invalid') return null
    } finally {
      client?.close()
    }
    await new Promise(resolve => setTimeout(resolve, tries < FAST_TRIES ? FAST_MS : SLOW_MS))
  }
}

/** With `limit`, null as well when Android has not answered within that many milliseconds. */
export function androidSessionSecret(limit?: number): Promise<string | null> {
  if (!isAndroidBundle) return Promise.resolve(null)
  secret ??= ask()
  if (limit === undefined) return secret
  let timer: ReturnType<typeof setTimeout>
  return Promise.race([
    secret, new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), limit) }),
  ]).finally(() => clearTimeout(timer))
}
