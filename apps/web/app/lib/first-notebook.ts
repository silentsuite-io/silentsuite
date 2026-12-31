import { getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { androidDomainCanWrite, captureAndroidNotesAccess } from '@/app/lib/android-presentation'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useSyncStore } from '@/app/stores/use-sync-store'

// 'list-failed': the fresh notebook listing failed and no create was sent. 'failed': a create was not confirmed.
export type SetupResult = 'ready' | 'read-only' | 'offline' | 'unavailable' | 'list-failed' | 'failed'
const inFlight = new Map<string, { epoch: number, result: Promise<SetupResult> }>()
const needsRefresh = new Set<string>()
// A listing that never answers would hold the browser lock and keep syncing paused.
const LISTING_PAGE_TIMEOUT_MS = 30_000

// Tabs of one browser opening Notes at once take turns, so the tab that waited lists the notebook the other one
// made. The Android app has one page and keeps today's path.
async function inBrowserLock(fingerprint: string, work: () => Promise<SetupResult>): Promise<SetupResult> {
  const locks: LockManager | undefined = isAndroidBundle || typeof navigator === 'undefined' ? undefined : navigator.locks
  return locks?.request ? await locks.request(`silentsuite-first-notebook:${fingerprint}`, work) : work()
}

/**
 * Creates the account's first notebook when it has none. `name` is the
 * notebook name in the user's language; it is stored as the notebook's name
 * and is never changed afterwards. An existing notebook is never renamed.
 */
export function ensureFirstNotebook(fingerprint: string, retry: boolean, name: string): Promise<SetupResult> {
  const epoch = getAccountEpoch()
  const notesAccess = captureAndroidNotesAccess('notes', fingerprint)
  const current = () => {
    const state = useEtebaseStore.getState()
    return isCurrentAccountEpoch(epoch) && !!state.account && state.accountFingerprint === fingerprint && notesAccess()
  }
  const connection = () => navigator.onLine && useSyncStore.getState().isOnline
  const check = (): SetupResult | undefined => {
    const state = useEtebaseStore.getState()
    if (!current() || !state.isInitialized || state.restoreBlocked || state.domainLoadState.notes !== 'loaded') return 'unavailable'
    if (state.collections.notes.length > 0) return 'ready'
    if (!androidDomainCanWrite('notes')) return 'unavailable'
    if (!useAuthStore.getState().canWrite()) return 'read-only'
    if (!connection()) return 'offline'
  }

  const initial = check()
  if (initial) return Promise.resolve(initial)
  const existing = inFlight.get(fingerprint)
  // Signing out and in again keeps this module. Outside Android the new session is not handed the old one's
  // attempt: it starts its own once that one has settled, so a create still out is never sent a second time.
  if (existing && (isAndroidBundle || existing.epoch === epoch)) return existing.result.then(result =>
    result === 'unavailable' && current() && needsRefresh.has(fingerprint) ? 'failed' : result)
  const attempt: Promise<SetupResult> = (async (): Promise<SetupResult> => {
    try {
      if (existing) await existing.result
      return await inBrowserLock(fingerprint, async () => {
        // The tab can switch accounts while it waits for another tab's turn; list nothing for the new account.
        if (!current()) return 'unavailable'
        if (needsRefresh.has(fingerprint) && !retry) return 'failed'
        const unavailable = () => useEtebaseStore.getState().unavailableCollections.length > 0
        if (needsRefresh.has(fingerprint) || !isAndroidBundle || unavailable()) {
          // A missing create response, or another tab of this browser, can hide a notebook that
          // already exists. Only a successful fresh listing can authorize a create.
          try {
            await useEtebaseStore.getState().reconcileCollections('notes',
              ...(isAndroidBundle ? [] : [{ pageTimeoutMs: LISTING_PAGE_TIMEOUT_MS }] as const))
          } catch {
            // After a create that was not confirmed, the notebook may exist: keep saying so.
            if (!current()) return 'unavailable'
            return needsRefresh.has(fingerprint) ? 'failed' : 'list-failed'
          }
          const result = check()
          if (result) {
            if (result === 'ready') needsRefresh.delete(fingerprint)
            return result
          }
        }
        // A collection that cannot be opened may be the notebook that seems to be missing.
        if (unavailable()) return 'list-failed'
        needsRefresh.add(fingerprint)
        // Browsers say what failed themselves; the Android app keeps the store's toast.
        const uid = await useEtebaseStore.getState().createCollection('notes', name, '#f59e0b',
          ...(isAndroidBundle ? [] : [{ suppressErrorToast: true }] as const))
        if (!current()) return 'unavailable'
        if (!uid) return 'failed'
        needsRefresh.delete(fingerprint)
        return 'ready'
      })
    } catch {
      return current() ? 'failed' : 'unavailable'
    }
  })().finally(() => {
    if (inFlight.get(fingerprint)?.result === attempt) inFlight.delete(fingerprint)
  })
  inFlight.set(fingerprint, { epoch, result: attempt })
  return attempt
}
