'use client'

import { isAndroidOwnServer } from '@/app/lib/android-server-transport'
import { connectAndroidSettings } from '@/app/lib/android-settings-channel'
import { captureSignOutAccount, isSignOutAccountCurrent, readLocalOnlyChanges, type SignOutAccount } from '@/app/lib/local-only-changes'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'

async function pageCount(account: SignOutAccount) {
  try {
    const changes = await readLocalOnlyChanges(account)
    if (changes && Number.isSafeInteger(changes.count) && changes.count >= 0) return changes.count
  } catch {
    // An unreadable queue is never an empty queue.
  }
  return -1
}

/** Display only. Neither this count nor a successful sync authorizes removal. */
export async function deviceSignOutCount(account: SignOutAccount): Promise<number | null> {
  const client = connectAndroidSettings()
  if (!client) return null
  try {
    const [web, native] = await Promise.all([
      pageCount(account),
      client.request({ operation: 'readSignOutCount', args: {} }),
    ])
    if (!isSignOutAccountCurrent(account) || web < 0 || native.count === null) return null
    const total = web + native.count
    return Number.isSafeInteger(total) ? total : null
  } catch {
    return null
  } finally {
    client.close()
  }
}

/**
 * Android handles sign-out for the current account on this device. The web home opens the native
 * question and sends only what the page alone knows, before the native screen covers (and pauses) it:
 * - how many changes exist only in this page's storage, or -1 when they cannot be counted (never 0 then);
 * - this page's own sync token, so Android can log it out once the account is gone. A page that shares the
 *   Android account's session sends the same token, which Android's own logout ends anyway.
 * Nothing sent here can remove anything: only the tap on the native question can.
 */
export async function reviewDeviceSignOut(account = captureSignOutAccount(), active = () => true): Promise<'opened' | 'failed' | 'unavailable'> {
  const client = connectAndroidSettings()
  // Without the native bridge (not the Android home) the page keeps its own sign-out.
  // On the user's own server only Android can end the session, so nothing is removed here either.
  if (!client) return isAndroidOwnServer() ? 'failed' : 'unavailable'
  try {
    const webCount = await pageCount(account)
    if (!active() || !isSignOutAccountCurrent(account)) return 'failed'
    const token = ownSyncToken()
    await client.request({ operation: 'reviewDeviceSignOut', args: token ? { webCount, webToken: token } : { webCount } })
    return 'opened'
  } catch {
    return 'failed'
  } finally {
    client.close()
  }
}

function ownSyncToken(): string | undefined {
  try {
    // There the page's copy of the session carries no usable token.
    if (isAndroidOwnServer()) return undefined
    const token = (useEtebaseStore.getState().account as { authToken?: unknown } | null)?.authToken
    // The bridge frame is bounded; a token that does not fit is not sent and simply expires on the server.
    return typeof token === 'string' && token.length > 0 && new TextEncoder().encode(token).length <= 512 ? token : undefined
  } catch {
    return undefined
  }
}

/** A native Sync now has already requested Android syncs before resuming the page. */
export async function syncBeforeSignOut(account: SignOutAccount, startNative: boolean) {
  const client = connectAndroidSettings()
  try {
    // A provider failure must not prevent the page from settling a draft, or vice versa.
    const phone = async () => {
      if (!client || !isSignOutAccountCurrent(account)) throw new Error('Android sync unavailable')
      if (startNative) await client.request({ operation: 'syncAll', args: {} })
      if (isSignOutAccountCurrent(account)) await client.request({ operation: 'awaitDeviceSync', args: {} })
    }
    const page = async () => {
      const [{ settleNoteTextForCount }, { useSyncStore }] = await Promise.all([
        import('@/app/stores/use-note-store'), import('@/app/stores/use-sync-store'),
      ])
      if (!isSignOutAccountCurrent(account)) return
      await settleNoteTextForCount()
      if (isSignOutAccountCurrent(account)) await useSyncStore.getState().replayOfflineQueue()
    }
    const results = await Promise.allSettled([phone(), page()])
    if (results.some(result => result.status === 'rejected')) throw new Error('Sync incomplete')
  } finally {
    client?.close()
  }
}

export function watchDeviceSignOutSync(reopen: (account: SignOutAccount) => void): () => void {
  let running = false
  let active = true
  const onSync = async () => {
    if (running) return
    running = true
    const account = captureSignOutAccount()
    try {
      await syncBeforeSignOut(account, false)
    } catch {
      // Recount even after an unsuccessful attempt.
    } finally {
      running = false
    }
    if (active && isSignOutAccountCurrent(account)) reopen(account)
  }
  const listener = () => { void onSync() }
  window.addEventListener('devicesignoutsync', listener)
  return () => {
    active = false
    window.removeEventListener('devicesignoutsync', listener)
  }
}
