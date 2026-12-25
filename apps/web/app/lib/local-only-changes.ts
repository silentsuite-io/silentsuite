import { getAll as getQueuedMutations } from '@/app/lib/offline-queue'
import { readKeptChangeIds } from '@/app/lib/kept-changes'
import { getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { noteIdsWithTextOnlyInPage } from '@/app/stores/use-note-store'
import { readOtherTabsNoteText } from '@/app/lib/note-text-in-other-tabs'

const COUNT_TIMEOUT_MS = 5000

/** The account a sign-out check was made for: this tab's account epoch and Etebase fingerprint. */
export interface SignOutAccount {
  accountEpoch: number
  accountFingerprint: string | null
}

export function captureSignOutAccount(): SignOutAccount {
  return { accountEpoch: getAccountEpoch(), accountFingerprint: useEtebaseStore.getState().accountFingerprint }
}

/** Whether the tab still has the exact account the check was made for. */
export function isSignOutAccountCurrent(account: SignOutAccount): boolean {
  return isCurrentAccountEpoch(account.accountEpoch) && useEtebaseStore.getState().accountFingerprint === account.accountFingerprint
}

/** Changes only on this device for the account, as a sign-out would delete them (#1113 D1). */
export interface LocalOnlyChanges {
  count: number
  /**
   * One key per change: a queue record, a change kept from an earlier session
   * end that has not returned to the queue (#1267), or a note whose text is only
   * in this page or in another open tab's page and has no record.
   */
  keys: ReadonlySet<string>
}

/**
 * Changes only on this device for the account (#1113 D1), which a sign-out
 * deletes: every offline queue record of the account (pending, failed, held,
 * legacy), each change kept at an earlier session end and not back in the
 * queue (one that did not open, #1267), of any account, as Log out deletes
 * every account's, plus each note with text only in this page or in the page
 * of another tab of this browser, which Log out ends too, and no queue record
 * (a note with both, or in several tabs, counts once). Null when the queue
 * cannot be read for this account, or another tab with such text does not
 * answer (readOtherTabsNoteText), which the caller treats as having changes.
 *
 * The pages, this tab's and the other tabs', are read before the queue and
 * again after it. A save puts note text in the queue before its page lets go
 * of it, and the banner's Discard deletes a held record before its page counts
 * the text again, so note text that moves either way while this counts is in
 * one of the reads. In another tab, text that comes back while that tab is
 * still taking its lock can be missed, as can its typing at that moment.
 */
export async function readLocalOnlyChanges(account: SignOutAccount): Promise<LocalOnlyChanges | null> {
  if (!account.accountFingerprint || !isSignOutAccountCurrent(account)) return null
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    // A queue that does not answer (a blocked database) counts as having changes, so Log out still has a way out.
    const timedOut = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), COUNT_TIMEOUT_MS) })
    const fingerprint = account.accountFingerprint
    const readInOrder = async () => {
      const otherTabsBefore = await readOtherTabsNoteText()
      if (otherTabsBefore === null) return null
      const pageBefore = noteIdsWithTextOnlyInPage()
      const [records, keptIds] = await Promise.all([
        getQueuedMutations({ accountEpoch: account.accountEpoch, accountFingerprint: fingerprint }),
        readKeptChangeIds(),
      ])
      const otherTabsAfter = await readOtherTabsNoteText()
      if (otherTabsAfter === null) return null
      return { records, keptIds, noteIds: [...pageBefore, ...otherTabsBefore, ...noteIdsWithTextOnlyInPage(), ...otherTabsAfter] }
    }
    const read = await Promise.race([readInOrder(), timedOut])
    if (read === null) return null
    if (!isSignOutAccountCurrent(account)) return null
    const { records, keptIds, noteIds } = read
    const keys = new Set<string>()
    const queuedItems = new Set<string>()
    // A return cut short leaves a change both queued and kept: its record counts for both.
    const returned = new Set(records.map((record) => record.keptId))
    for (const record of records) {
      keys.add(`record:${record.id}`)
      if (record.itemUid) queuedItems.add(record.itemUid)
    }
    for (const id of keptIds) {
      if (!returned.has(id)) keys.add(`kept:${id}`)
    }
    for (const id of noteIds) {
      if (!queuedItems.has(id)) keys.add(`note:${id}`)
    }
    return { count: keys.size, keys }
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/** The number of changes only on this device for the account, or null when they cannot be counted. */
export async function countLocalOnlyChanges(account: SignOutAccount): Promise<number | null> {
  return (await readLocalOnlyChanges(account))?.count ?? null
}
