// A synchronous cross-tab fence for name writes. Possession of this random
// value never grants access. The matching key and session live in IndexedDB.
export const OFFLINE_GENERATION = 'silentsuite-offline-generation'

export function offlineGeneration() {
  return localStorage.getItem(OFFLINE_GENERATION)
}

export function offlineDatabase(generation: string) {
  return 'silentsuite-offline-' + generation
}

export function invalidateOfflineGeneration(generation: string) {
  if (offlineGeneration() === generation) localStorage.setItem(OFFLINE_GENERATION, 'deleting:' + generation)
}

// Delete only this incarnation. A blocked request can complete long after
// another tab has retried cleanup and enabled a different copy.
export async function wipeOfflineGeneration(generation: string): Promise<boolean> {
  try {
    const deleted = await new Promise<boolean>(resolve => {
      const request = indexedDB.deleteDatabase(offlineDatabase(generation))
      request.onblocked = request.onerror = () => resolve(false)
      request.onsuccess = () => resolve(true)
    })
    if (deleted && offlineGeneration() === 'deleting:' + generation) localStorage.removeItem(OFFLINE_GENERATION)
    return deleted
  } catch {
    return false
  }
}
