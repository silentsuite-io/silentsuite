/**
 * Note text that exists only in another tab's page, for the Log out count.
 *
 * While this page has note text only in its page (typing not yet saved, a save
 * still running, text its storage refused), it holds a Web Lock named for a
 * random tab ID made in memory, and answers other tabs' requests for the IDs of
 * those notes over a BroadcastChannel. Log out and Sign out of this device list
 * those locks and ask their holders. The browser releases a closed page's
 * lock, so a tab closed before the count is not asked, and one that closes
 * without answering is not counted once the wait ends; a tab that still holds
 * its lock and does not answer makes the count fail. Without Web Locks nothing
 * is held or asked, and the count stays this page's own.
 *
 * Lock names carry only the random tab ID, and messages only random IDs and
 * note IDs: no text, title or account data. Nothing is stored.
 */

const LOCK_PREFIX = 'silentsuite-note-text-in-page/'
const CHANNEL_NAME = 'silentsuite-note-text-count'

/** How long a count waits for the tabs that hold a lock to answer, as the hosted active-tab ping does. */
export const OTHER_TABS_ANSWER_MS = 1000

type ReadNoteIds = () => ReadonlySet<string>

interface NoteTextRequest {
  type: 'request'
  requestId: string
}

type NoteTextAnswer =
  | { type: 'answer'; requestId: string; tabId: string; noteIds: string[] }
  | { type: 'answer'; requestId: string; tabId: string; unknown: true }

let tabId: string | null = null
let readPageNoteIds: ReadNoteIds | null = null
let presenceQueued = false
// Whether this page has note text only in its page, as last read.
let wanted = false
let lockState: 'none' | 'taking' | 'held' | 'releasing' = 'none'
let releaseLock: (() => void) | null = null
let answering: BroadcastChannel | null = null

function randomId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

function ownTabId(): string {
  if (!tabId) tabId = randomId()
  return tabId
}

function lockManager(): LockManager | null {
  const locks: LockManager | undefined = typeof navigator === 'undefined' ? undefined : navigator.locks
  return locks && typeof locks.request === 'function' ? locks : null
}

/**
 * This page's note text only in its page changed, or may have: in one
 * microtask for any number of calls before it runs, reads it with `read` and
 * takes this tab's lock while there is any, or releases it once there is none.
 * Answers read it again with `read`.
 */
export function noteTextInPageChanged(read: ReadNoteIds): void {
  readPageNoteIds = read
  if (presenceQueued || !lockManager()) return
  presenceQueued = true
  queueMicrotask(updatePresence)
}

function updatePresence(): void {
  let hasText: boolean
  try {
    hasText = (readPageNoteIds?.().size ?? 0) > 0
  } catch {
    // Not known: the lock stays, and an answer says the notes could not be read.
    hasText = true
  } finally {
    // Changes the read itself reports are already in what it read.
    presenceQueued = false
  }
  wanted = hasText
  if (wanted && lockState === 'none') takeLock()
  else if (!wanted && lockState === 'held') {
    lockState = 'releasing'
    releaseLock?.()
  }
}

function takeLock(): void {
  const locks = lockManager()
  if (!locks) return
  // Listening before the lock exists: a tab that finds the lock can always be answered.
  openAnswering()
  lockState = 'taking'
  try {
    locks.request(`${LOCK_PREFIX}${ownTabId()}`, { mode: 'exclusive' }, () => {
      // The text went while the lock was being granted: let go at once.
      if (!wanted) {
        lockState = 'releasing'
        return undefined
      }
      lockState = 'held'
      return new Promise<void>((resolve) => { releaseLock = resolve })
    }).then(lockReleased, lockRefused)
  } catch {
    lockRefused()
  }
}

function lockReleased(): void {
  lockState = 'none'
  releaseLock = null
  // Text came back while the lock was let go.
  if (wanted) takeLock()
}

function lockRefused(): void {
  // Tried again at the next change, never in a loop.
  lockState = 'none'
  releaseLock = null
}

function openAnswering(): void {
  if (answering || typeof BroadcastChannel !== 'function') return
  try {
    const channel = new BroadcastChannel(CHANNEL_NAME)
    channel.onmessage = (event: MessageEvent) => answer(channel, event.data)
    // Kept open for the page's life, so a request is never missed while the lock comes and goes.
    answering = channel
  } catch {
    // The lock alone makes other tabs' counts fail closed.
  }
}

function isRequest(data: unknown): data is NoteTextRequest {
  if (typeof data !== 'object' || data === null) return false
  const request = data as Partial<NoteTextRequest>
  return request.type === 'request' && typeof request.requestId === 'string'
}

function answer(channel: BroadcastChannel, data: unknown): void {
  // A tab that never named a lock is not listed, and has nothing to answer.
  const answeringTab = tabId
  if (!isRequest(data) || answeringTab === null) return
  let reply: NoteTextAnswer
  try {
    // Read now: a tab whose account ended has none left.
    reply = { type: 'answer', requestId: data.requestId, tabId: answeringTab, noteIds: [...(readPageNoteIds?.() ?? [])] }
  } catch {
    reply = { type: 'answer', requestId: data.requestId, tabId: answeringTab, unknown: true }
  }
  try {
    channel.postMessage(reply)
  } catch {
    // Not answered: the asking tab fails closed while this tab holds its lock.
  }
}

/** An answer to `requestId`; one from a tab that cannot be read counts as not known. */
function readAnswer(data: unknown, requestId: string): { tabId: string; noteIds: string[] | null } | null {
  if (typeof data !== 'object' || data === null) return null
  const reply = data as Record<string, unknown>
  if (reply.type !== 'answer' || reply.requestId !== requestId || typeof reply.tabId !== 'string') return null
  const noteIds = reply.noteIds
  if (reply.unknown === true || !Array.isArray(noteIds) || !noteIds.every((id) => typeof id === 'string')) {
    return { tabId: reply.tabId, noteIds: null }
  }
  return { tabId: reply.tabId, noteIds }
}

/** The other tabs that hold or wait for a note-text lock, by tab ID; null when the locks cannot be listed. */
async function otherTabsWithNoteText(locks: LockManager): Promise<Set<string> | null> {
  try {
    const snapshot = await locks.query()
    const own = `${LOCK_PREFIX}${ownTabId()}`
    const tabs = new Set<string>()
    for (const lock of [...(snapshot.held ?? []), ...(snapshot.pending ?? [])]) {
      const name = lock.name
      if (typeof name === 'string' && name.startsWith(LOCK_PREFIX) && name !== own) tabs.add(name.slice(LOCK_PREFIX.length))
    }
    return tabs
  } catch {
    return null
  }
}

/**
 * The notes that other tabs of this browser have text for only in their pages.
 * Asks each tab that holds a note-text lock and waits until all of them answer,
 * at most OTHER_TABS_ANSWER_MS, then lists the locks again. Null when a tab
 * that still holds its lock has not answered, a tab could not read its notes,
 * the locks cannot be listed, or there is no BroadcastChannel to ask with.
 * Empty at once without Web Locks, or when no other tab holds a lock.
 */
export async function readOtherTabsNoteText(): Promise<ReadonlySet<string> | null> {
  const locks = lockManager()
  if (!locks || typeof locks.query !== 'function') return new Set()
  const holders = await otherTabsWithNoteText(locks)
  if (holders === null) return null
  if (holders.size === 0) return new Set()
  if (typeof BroadcastChannel !== 'function') return null
  const requestId = randomId()
  const own = ownTabId()
  const noteIds = new Set<string>()
  const answered = new Set<string>()
  let channel: BroadcastChannel | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const asking = new BroadcastChannel(CHANNEL_NAME)
    channel = asking
    const outcome = await new Promise<'answered' | 'unknown' | 'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), OTHER_TABS_ANSWER_MS)
      asking.onmessage = (event: MessageEvent) => {
        const reply = readAnswer(event.data, requestId)
        if (!reply || reply.tabId === own) return
        if (reply.noteIds === null) {
          resolve('unknown')
          return
        }
        for (const id of reply.noteIds) noteIds.add(id)
        answered.add(reply.tabId)
        if ([...holders].every((tab) => answered.has(tab))) resolve('answered')
      }
      const request: NoteTextRequest = { type: 'request', requestId }
      asking.postMessage(request)
    })
    if (outcome === 'unknown') return null
    if (outcome === 'timeout') {
      // A tab that let go of its lock without answering was closed, or has no such text any more.
      const still = await otherTabsWithNoteText(locks)
      if (still === null) return null
      for (const tab of holders) {
        if (!answered.has(tab) && still.has(tab)) return null
      }
    }
    return noteIds
  } catch {
    return null
  } finally {
    clearTimeout(timer)
    channel?.close()
  }
}
