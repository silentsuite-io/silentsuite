import appPages from './android-pages.json'
import { currentAndroidServer, isAndroidOwnServer } from './android-server-transport'

// True only in the static copy bundled into the Android app.
export const isAndroidBundle = process.env.NEXT_PUBLIC_ANDROID_BUNDLE === 'true'

export function isAndroidAppPage(path: string): boolean {
  return appPages.includes(path.replace(/\/?$/, '/'))
}

export function appPageHref(path: string): string {
  return isAndroidBundle ? path.replace(/\/?$/, '/') : path
}

export const androidNotesSettingsHref = '/settings/android/#notes'

let loginQueueOwner: { epoch: number; fingerprint: string | undefined } | undefined

/** Record the proof for a fresh login in this document. A restored session proves its own key. */
export function rememberAndroidLoginFingerprint(epoch: number, fingerprint: string | undefined): void {
  loginQueueOwner = { epoch, fingerprint }
}

export function allowsAndroidQueueReplay(epoch: number, fingerprint: string): boolean {
  return loginQueueOwner?.epoch !== epoch || loginQueueOwner.fingerprint === fingerprint
}

const BOUND_ACCOUNT_KEY = 'silentsuite-android-account'
const BOUND_ACCOUNT_HASH = '#android-account='
const CONFIRMED_ACCOUNT_KEY = 'silentsuite-android-account-email'

function normalize(value: string): string {
  return value.trim().toLowerCase()
}

/**
 * The Android account this view was opened for. The app passes it once in the
 * start URL's fragment and erases the view's storage whenever the account
 * changes, so a remembered value always names the current account.
 */
export function androidBoundAccount(): string | null {
  if (!isAndroidBundle || typeof window === 'undefined') return null
  // On the user's own server the name is the session's, exactly as spelled there. The row's name in
  // the address may be an alias.
  if (isAndroidOwnServer()) return currentAndroidServer()?.username ?? null
  try {
    const hash = window.location.hash
    if (hash.startsWith(BOUND_ACCOUNT_HASH)) {
      const fromApp = normalize(decodeURIComponent(hash.slice(BOUND_ACCOUNT_HASH.length)))
      if (fromApp) window.localStorage.setItem(BOUND_ACCOUNT_KEY, fromApp)
    }
    return window.localStorage.getItem(BOUND_ACCOUNT_KEY) || null
  } catch {
    return null
  }
}

/**
 * The Billing id and contact email this view last confirmed, and the login name the sync server gave for
 * it. `row` is the name Android opened the view with then: Android may still use the old login, or learn
 * the new one first.
 */
function confirmedAccount(): { row: string; id: string; email: string; login?: string } | null {
  try {
    const saved = JSON.parse(window.localStorage.getItem(CONFIRMED_ACCOUNT_KEY) ?? 'null')
    return typeof saved?.id === 'string' && typeof saved.email === 'string' ? saved : null
  } catch {
    return null
  }
}

/** The email Billing is expected to name for the Android account `boundAccount`. */
function expectedEmail(boundAccount: string): string {
  const saved = confirmedAccount()
  return saved?.row === boundAccount ? saved.email : boundAccount
}

/** The login name for the Android account `boundAccount`. Never the Billing contact email, which can differ. */
export function androidLoginEmail(boundAccount: string): string {
  if (isAndroidOwnServer()) return boundAccount
  const saved = confirmedAccount()
  return saved?.row === boundAccount && saved.login ? saved.login : boundAccount
}

/** Keep the login name the sync server gave for the session of the Billing account `id`. */
export function rememberAndroidLogin(id: string, login: string): void {
  if (isAndroidOwnServer()) return
  const saved = confirmedAccount()
  if (!saved || saved.id !== id || saved.row !== androidBoundAccount()) return
  try {
    window.localStorage.setItem(CONFIRMED_ACCOUNT_KEY, JSON.stringify({ ...saved, login: normalize(login) }))
  } catch { /* The name Android opened the view with stays. */ }
}

/**
 * Take over a changed login email. Call right before a Billing answer is published, with `earlierId`,
 * the Billing id this view held until then. A new email is accepted only for the same id, or after a
 * sign-in with this account's own login (`signedIn`). Otherwise the known email stays, so
 * `checkAndroidSession` reports a mismatch.
 */
export function confirmAndroidAccount(id: unknown, email: unknown, earlierId: string | null, signedIn = false): void {
  if (isAndroidOwnServer()) return
  const row = androidBoundAccount()
  if (!row || typeof id !== 'string' || !id || typeof email !== 'string' || !normalize(email)) return
  const expected = expectedEmail(row)
  const saved = confirmedAccount()
  const known = saved?.id ?? earlierId
  const same = signedIn || id === known || normalize(email) === expected
  // A refused account leaves a record too: its own id must not count as the earlier one next time.
  const login = saved?.row === row ? saved.login : undefined
  const next = same ? { row, id, email: normalize(email), login } : { row, id: known ?? '', email: expected, login }
  try {
    window.localStorage.setItem(CONFIRMED_ACCOUNT_KEY, JSON.stringify(next))
  } catch { /* Without storage the view has no bound account either. */ }
}

export type AndroidSessionCheck = 'allowed' | 'unknown' | 'mismatch'

/**
 * Whether a signed-in session may be shown inside the Android app.
 * `unknown` means the session's email or the bound account is not known yet
 * (billing can be unreachable on restore): the content stays hidden, but
 * nothing is signed out, so edits waiting to sync are kept. Only a known
 * email that is not the bound account's latest one is a `mismatch`.
 */
export function checkAndroidSession(email: string | null | undefined, boundAccount: string | null): AndroidSessionCheck {
  if (!isAndroidBundle) return 'allowed'
  // Never a mismatch: data that cannot be confirmed stays hidden and is neither ended nor cleared.
  if (isAndroidOwnServer()) return email && email === boundAccount ? 'allowed' : 'unknown'
  const known = email ? normalize(email) : ''
  if (!known || boundAccount === null) return 'unknown'
  return known === expectedEmail(boundAccount) || known === confirmedAccount()?.email ? 'allowed' : 'mismatch'
}

/** Whether a login for `email` may proceed. Always true outside the Android bundle. */
export function isLoginAllowedForAndroidAccount(email: string, boundAccount: string | null): boolean {
  if (!isAndroidBundle) return true
  return boundAccount !== null && normalize(email) === androidLoginEmail(boundAccount)
}
