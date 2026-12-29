import { isCurrentAccountEpoch, assertCurrentAccountEpoch } from '@/app/lib/account-epoch'
import { logger } from '@/app/lib/logger'
import { getSafeErrorDetails } from '@/app/lib/privacy-safe-errors'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'

// Self-hosted servers can accept purge requests already. Shipping the client must not start irreversible cleanup.
export const AUTOMATIC_CONTACT_CLEANUP = false

const INTERVAL_MS = 24 * 60 * 60 * 1000
const ADMIN = 1

let running = false
let lastRun: { epoch: number; at: number } | null = null
/** Address books whose server has no cleanup, or not for this account. Asked again after a page load. */
const unsupported = new Set<string>()

function canCleanUp() {
  return navigator.onLine && document.visibilityState === 'visible' && useAuthStore.getState().canWrite()
}

/**
 * Permanently removes what the server still keeps of contacts deleted at least 30 days ago, in the
 * address books this account owns. The server measures the 30 days.
 *
 * Called after a successful startup and after every successful poll; runs once per page load and
 * then at most once a day. It lists the address books itself instead of reading the contact store,
 * because it must also run in the Android app when contacts only sync to Android and the web
 * screens neither show nor load them. It stays quiet: a failure waits for the next run.
 */
export async function cleanUpDeletedContacts(epoch: number): Promise<void> {
  if (running || !isCurrentAccountEpoch(epoch)) return
  if (lastRun?.epoch === epoch && Date.now() - lastRun.at < INTERVAL_MS) return
  if (!canCleanUp()) return
  const { account } = useEtebaseStore.getState()
  if (!account) return
  running = true
  lastRun = { epoch, at: Date.now() }
  try {
    const core = await import('@silentsuite/core')
    const beforeDispatch = () => {
      assertCurrentAccountEpoch(epoch)
      // The session can lose write access while the server is listing deletions.
      if (useEtebaseStore.getState().account !== account || !canCleanUp()) throw new Error('Cleanup paused')
    }
    beforeDispatch()
    for (const book of await core.listCollections(account, core.COLLECTION_TYPE_CONTACTS)) {
      // The listing can also return collections without a type, whatever their metadata claims.
      if (book.encryptedCollection.serialize().collectionType == null
        || book.getCollectionType() !== core.COLLECTION_TYPE_CONTACTS
        || book.isDeleted || book.accessLevel !== ADMIN || unsupported.has(book.uid)) continue
      if (await core.purgeDeletedItems(account, book, beforeDispatch) === 'unsupported') unsupported.add(book.uid)
    }
  } catch (err) {
    if (isCurrentAccountEpoch(epoch) && useEtebaseStore.getState().account === account && canCleanUp()) logger.warn('[deleted-contact-cleanup] stopped', getSafeErrorDetails(err))
  } finally {
    running = false
  }
}

export function _resetDeletedContactCleanupForTests() {
  running = false
  lastRun = null
  unsupported.clear()
}
