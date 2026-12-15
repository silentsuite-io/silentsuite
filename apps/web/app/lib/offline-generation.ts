// A synchronous cross-tab fence for name writes. Possession of this random
// value never grants access. The matching key and session live in IndexedDB.
export const OFFLINE_GENERATION = 'silentsuite-offline-generation'

export function offlineGeneration() {
  return localStorage.getItem(OFFLINE_GENERATION)
}

export function offlineDatabase(generation: string) {
  return 'silentsuite-offline-' + generation
}

export function invalidateOfflineGeneration(generation: string, rebuild = false) {
  const marker = offlineGeneration()
  if (marker === generation || marker === 'rebuild:' + generation) {
    localStorage.setItem(OFFLINE_GENERATION, (rebuild ? 'rebuild:' : 'deleting:') + generation)
  }
}

// Delete only this incarnation. A blocked request can complete long after
// another tab has retried cleanup and enabled a different copy.
export async function wipeOfflineGeneration(generation: string): Promise<boolean> {
  try {
    return await new Promise<boolean>(resolve => {
      const request = indexedDB.deleteDatabase(offlineDatabase(generation))
      request.onblocked = request.onerror = () => resolve(false)
      // A blocked request can still succeed when the last tab closes. Clear
      // its fence then, even if the caller already received false.
      request.onsuccess = () => {
        try {
          if (offlineGeneration() === 'deleting:' + generation) localStorage.removeItem(OFFLINE_GENERATION)
          resolve(true)
        } catch { resolve(false) }
      }
    })
  } catch {
    return false
  }
}

// WKWebView data may be restored from a backup. The native installation
// identifier is excluded from backup and forms part of every record's AAD.
export function iosOfflinePrefix() {
  const id = (window as Window & { silentSuiteInstallationId?: string }).silentSuiteInstallationId
  return id && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id) ? id + '.' : null
}
